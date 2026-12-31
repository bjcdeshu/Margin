import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import { saveMarginConfig, resetMemoryStorageForTests, getCapabilityCache, getDiagnosticsLog } from '@shared/storage';
import { shouldStripReasoningEffortAndRetry } from '@shared/temperature';
import type { ProviderConfig, TranslateBatchRequest } from '@shared/types';
import {
  ProviderExecutionPool, ProviderHttpError, executeBatchWithProvider, cooldownDurationMs,
  VIEWPORT_QUEUE_TTL_MS, buildOpenAiChatRequestBody,
} from '@core/providers';
import { attachStreamTranslationPort, handleTranslateBatch, resetRouterTransientStateForTests } from '../../src/background/router';
import { TranslationLruCache } from '../../src/background/cache';

function gateway(id = 'primary'): ProviderConfig {
  return {
    ...createDefaultMarginConfig().providers['google-free'], id, protocol: 'openai-chat',
    preset: 'custom', baseUrl: 'https://' + id + '.invalid/v1', apiKeys: ['dummy-' + id],
    maxConcurrency: 1, rateLimitRps: 100, model: 'deepseek-v4.1-flash',
  };
}

const request: TranslateBatchRequest = {
  scene: 'webpage', requestId: 'r1', providerId: 'primary', fromLang: 'en', toLang: 'zh-CN',
  items: [{ id: 7, text: 'private article text' }],
};
function success() {
  return Response.json({ choices: [{ message: { content: '[{"id":7,"trans":"译文"}]' } }] });
}
function setup() {
  const config = createDefaultMarginConfig();
  const provider = gateway();
  config.providers.primary = provider;
  config.providers.backup = gateway('backup');
  const env = {
    pool: new ProviderExecutionPool(), translationCache: new TranslationLruCache(),
    fetchImpl: vi.fn<typeof fetch>(async () => success()), retryBaseDelayMs: 0,
  };
  return { config, provider, env, run: (patch: Partial<TranslateBatchRequest> = {}) =>
    handleTranslateBatch({ ...request, ...patch }, config, env) };
}

beforeEach(() => {
  resetMemoryStorageForTests();
  resetRouterTransientStateForTests();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});
afterEach(() => {
  resetMemoryStorageForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('provider-wide cooldown and scheduling', () => {
  it.each([
    ['风控冷却，约 3 分钟', undefined, 180000],
    ['captcha_required', '2', 30000],
    ['verify', 'Thu, 01 Jan 2026 00:02:00 GMT', 120000],
    ['cooldown 42 minutes', undefined, 300000],
    ['cooldown', undefined, 90000],
  ] as const)('bounds cooldown from %s', (bodyText, retryAfter, expected) => {
    const error = new ProviderHttpError({ bodyText, retryAfter, status: 403, endpoint: '' });
    expect(cooldownDurationMs(error, Date.now())).toBe(expected);
  });

  it('rejects the queued burst before granting another slot, persists only the deadline/status and recovers', async () => {
    const session: Record<string, unknown> = {};
    vi.stubGlobal('chrome', { storage: { session: {
      get: async () => session, set: async (data: object) => { Object.assign(session, data); },
    } } });
    const pool = new ProviderExecutionPool({ persistSession: true });
    let release!: (value: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>(async () => success())
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const execute = () => executeBatchWithProvider({
      ...request, provider: gateway(), pool, fetchImpl,
    });
    const burst = Array.from({ length: 59 }, execute);
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.getPendingCount('primary')).toBe(58);
    release(new Response('captcha_required 约 5 分钟', { status: 403 }));
    const results = await Promise.all(burst);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(pool.getPendingCount('primary')).toBe(0);
    for (const result of results) {
      expect(result.error).toMatchObject({
        code: 'PROVIDER_COOLDOWN', retryable: false, retryAfterMs: 300000, cooldownUntil: Date.now() + 300000,
      });
    }
    expect(session).toEqual({ 'margin:cooldown:primary': { status: 403, until: Date.now() + 300000 } });
    const restarted = new ProviderExecutionPool({ persistSession: true });
    await restarted.ready();
    expect(restarted.checkCircuit('primary')?.status).toBe(403);
    await vi.advanceTimersByTimeAsync(299999);
    expect((await execute()).diagnostic).toMatchObject({ attempts: 0, queueWaitMs: 0, upstreamMs: 0, latencyMs: 0 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect((await execute()).ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rotates keys once and opens until the earliest key deadline, respecting Retry-After', async () => {
    const { env, provider, run } = setup();
    provider.apiKeys = ['first', 'second'];
    env.fetchImpl.mockImplementationOnce(async () => new Response('', { status: 429, headers: { 'Retry-After': '62' } }))
      .mockImplementationOnce(async () => new Response('', { status: 429, headers: { 'Retry-After': '150' } }));
    expect((await run()).error?.retryAfterMs).toBe(62000);
    expect((await run({ scene: 'subtitle' })).error?.code).toBe('PROVIDER_COOLDOWN');
    expect(env.fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(62000);
    expect((await run()).ok).toBe(true);
    expect(env.fetchImpl.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization')))
      .toEqual(['Bearer first', 'Bearer second', 'Bearer first']);
  });

  it.each([401, 403, 422])('does not rescue a terminal HTTP %i or trip on ordinary permission errors', async status => {
    const { env, run } = setup();
    env.fetchImpl.mockImplementation(async () => new Response('denied private article text', { status }));
    const results = await Promise.all([run(), run({ requestId: 'subscriber' })]);
    expect(results.map(r => r.error?.code)).toEqual(['HTTP_' + status, 'HTTP_' + status]);
    expect(JSON.stringify(results)).not.toContain('private article text');
    expect(env.fetchImpl).toHaveBeenCalledOnce();
    expect(env.pool.checkCircuit('primary')).toBeUndefined();
  });

  it.each([
    ['Please verify your API key', ''],
    ['invalid_api_key', '120'],
    ['Unauthorized: cloudflare authentication failed', '60'],
    ['invalid access key challenge', '60'],
    ['verify', 'malformed'],
    ['permission denied', '0'],
    ['permission denied', '-45'],
    ['permission denied', 'Wed, 31 Dec 2025 23:59:59 GMT'],
  ])('keeps a 403 local to the chosen provider for %s with Retry-After %s', async (body, header) => {
    const { env, provider, run } = setup();
    provider.fallbackProviderId = 'backup';
    env.fetchImpl.mockResolvedValueOnce(new Response(body, { status: 403, headers: { 'Retry-After': header } }));
    const response = await run();
    expect(response.error).toMatchObject({ code: 'HTTP_403', retryable: false });
    expect(response.diagnostic.kind).toBe('auth-error');
    expect(env.pool.checkCircuit(provider.id)).toBeUndefined();
    expect(env.fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    ['captcha_required', 'invalid', 90000], ['豆包风控冷却中，约 5 分钟', '', 300000],
    ['人工验证', '', 90000], ['verify you are human', '', 90000],
    ['busy', '72', 72000], ['busy', 'Thu, 01 Jan 2026 00:02:00 GMT', 120000],
  ] as const)('opens a circuit for %s with Retry-After %s and uses the backup', async (body, header, delay) => {
    const { env, provider, run } = setup();
    provider.fallbackProviderId = 'backup';
    env.fetchImpl.mockResolvedValueOnce(new Response(body, { status: 403, headers: { 'Retry-After': header } }));
    expect(await run()).toMatchObject({ ok: true, providerId: 'backup' });
    expect(env.pool.checkCircuit(provider.id)?.retryAfterMs).toBe(delay);
    expect(env.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('isolates backup caches, honors service tests and disabled providers, and stops cycles', async () => {
    const { env, config, provider, run } = setup();
    provider.fallbackProviderId = 'backup';
    config.providers.backup.fallbackProviderId = provider.id;
    env.fetchImpl.mockImplementationOnce(async () => new Response('captcha_required', { status: 403 }));
    const results = await Promise.all([run(), run({ requestId: 'peer', items: [{ id: 9, text: request.items[0].text }] })]);
    expect(results.map(r => [r.providerId, r.items[0]?.id])).toEqual([['backup', 7], ['backup', 9]]);
    expect(env.fetchImpl).toHaveBeenCalledTimes(2);
    expect((await run()).providerId).toBe('backup');
    expect((await run({ scene: 'service-test' })).error?.code).toBe('PROVIDER_COOLDOWN');
    config.providers.backup.enabled = false;
    expect((await run()).ok).toBe(false);
    config.providers.backup.enabled = true;
    env.fetchImpl.mockImplementationOnce(async () => new Response('cooldown', { status: 403 }));
    expect((await run({ scene: 'input' })).error?.code).toBe('PROVIDER_COOLDOWN');
    expect(env.fetchImpl).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(90000);
    expect((await run()).providerId).toBe('primary');
    expect(env.fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('falls back after exhausted 503 retries using the backup key and endpoint', async () => {
    const { env, provider, run } = setup();
    provider.fallbackProviderId = 'backup';
    env.fetchImpl.mockImplementation(async url => String(url).includes('primary')
      ? new Response('busy', { status: 503 }) : success());
    expect((await run()).providerId).toBe('backup');
    expect(env.fetchImpl).toHaveBeenCalledTimes(4);
    expect(new Headers(env.fetchImpl.mock.calls[3][1]?.headers).get('authorization')).toBe('Bearer dummy-backup');
  });

  it('expires queued viewport work without an upstream retry and preserves explicit whole-page P2', async () => {
    const { provider, env, run } = setup();
    let release!: () => void;
    const busy = env.pool.schedule(provider, undefined, () => new Promise<void>(r => { release = r; }));
    const expired = run();
    const wholePage = run({ priority: 2, items: [{ id: 7, text: 'another paragraph' }] });
    await vi.advanceTimersByTimeAsync(VIEWPORT_QUEUE_TTL_MS);
    expect((await expired).error?.code).toBe('QUEUE_EXPIRED');
    expect(env.fetchImpl).not.toHaveBeenCalled();
    expect(env.pool.getPendingCount(provider.id)).toBe(1);
    release();
    await busy;
    expect((await wholePage).ok).toBe(true);
  });

  it('separates queue, first delta and upstream times and keeps diagnostic snapshots text-free', async () => {
    const { provider, env } = setup();
    provider.stream = 'on';
    const busy = env.pool.schedule(provider, undefined, () => new Promise(r => setTimeout(r, 1300)));
    env.fetchImpl.mockImplementation(async () => {
      await new Promise(r => setTimeout(r, 250));
      const data = { choices: [{ delta: { content: '[{"id":7,"trans":"译文"}]' }, finish_reason: 'stop' }] };
      return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const result = executeBatchWithProvider({ ...request, ...env, provider, stream: true });
    await vi.advanceTimersByTimeAsync(1550);
    await busy;
    const out = await result;
    expect(out.ok).toBe(true);
    expect(out.diagnostic).toMatchObject({ itemCount: 1, queueWaitMs: 1300, upstreamMs: 250, firstDeltaMs: 1550 });
    expect(JSON.stringify(out.diagnostic)).not.toMatch(/private article|译文|dummy-primary/);
  });
});

describe('reasoning and nonblocking persistence', () => {
  it.each(['deepseek-v4.1-flash', 'kimi-k3.2-flash', 'mimo-v2.6-pro', 'minimax-m4'])('opts into low on %s', model => {
    const provider = { ...gateway(), model };
    const args = { provider, systemPrompt: '', userPrompt: '', stream: false };
    expect(buildOpenAiChatRequestBody(args)).not.toHaveProperty('reasoning_effort');
    provider.thinkingPolicy = { mode: 'low' };
    expect(buildOpenAiChatRequestBody(args)).toMatchObject({ reasoning_effort: 'low' });
    expect(buildOpenAiChatRequestBody(args)).not.toHaveProperty('thinking');
  });

  it.each(['invalid_reasoning_effort', '不支持推理强度', 'reasoning_effort'])('strips only on 400/422 for %s', message => {
    for (const status of [400, 422]) {
      expect(shouldStripReasoningEffortAndRetry(status, message, true)).toBe(true);
      expect(shouldStripReasoningEffortAndRetry(status, message, false)).toBe(false);
    }
    expect(shouldStripReasoningEffortAndRetry(503, message, true)).toBe(false);
  });

  it('coalesces cold reads and returns recovered translations while both storage writes are blocked', async () => {
    const { env, provider, run } = setup();
    provider.thinkingPolicy = { mode: 'low' };
    let release!: () => void;
    const blocked = new Promise<void>(r => { release = r; });
    const get = vi.fn(async () => ({}));
    const set = vi.fn(() => blocked);
    vi.stubGlobal('chrome', { storage: { local: { get, set } } });
    await Promise.all(Array.from({ length: 10 }, getCapabilityCache));
    expect(get).toHaveBeenCalledOnce();
    env.fetchImpl.mockImplementationOnce(async () => new Response('invalid_reasoning_effort', { status: 422 }));
    expect((await run({ scene: 'input' })).ok).toBe(true);
    expect((await run({ scene: 'input' })).ok).toBe(true);
    expect(env.fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).reasoning_effort))
      .toEqual(['low', undefined, undefined]);
    expect(set).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(set).toHaveBeenCalledTimes(2);
    release();
    await getDiagnosticsLog();
  });
});

it('removes cancelled non-stream subtitle RPCs from a saturated provider without starting fetch', async () => {
  const { config, env, provider } = setup();
  await saveMarginConfig(config);
  let release!: () => void;
  const busy = env.pool.schedule(provider, undefined, () => new Promise<void>(r => { release = r; }));
  let send!: (msg: unknown) => void;
  const postMessage = vi.fn();
  attachStreamTranslationPort({
    name: BRAND.streamPortName, postMessage,
    onMessage: { addListener: (listener: typeof send) => { send = listener; } },
    onDisconnect: { addListener: vi.fn() }, disconnect: vi.fn(),
  } as unknown as chrome.runtime.Port, env);
  send({ type: 'start', stream: false, payload: { ...request, scene: 'subtitle' } });
  await vi.advanceTimersByTimeAsync(0);
  expect(env.pool.getPendingCount(provider.id)).toBe(1);
  send({ type: 'cancel', requestId: request.requestId });
  expect(env.pool.getPendingCount(provider.id)).toBe(0);
  release();
  await busy;
  await vi.advanceTimersByTimeAsync(0);
  expect(postMessage).not.toHaveBeenCalled();
  expect(env.fetchImpl).not.toHaveBeenCalled();
});

it('interrupts both retry backoff and RPS waits when a parallel challenge trips the provider', async () => {
  const pool = new ProviderExecutionPool();
  const provider = { ...gateway(), maxConcurrency: 2, rateLimitRps: 1 };
  let fail!: (err: unknown) => void;
  const active = pool.schedule(provider, undefined, () => new Promise((_, reject) => { fail = reject; }));
  const waiting = vi.fn(async () => {});
  const future = pool.schedule(provider, undefined, waiting);
  const delayed = pool.waitForRetry(provider.id, 10000);
  const all = Promise.allSettled([active, future, delayed]);
  await vi.advanceTimersByTimeAsync(0);
  fail(new ProviderHttpError({ status: 403, bodyText: 'captcha_required', endpoint: '' }));
  await vi.advanceTimersByTimeAsync(0);
  for (const result of await all) {
    expect(result).toMatchObject({ status: 'rejected', reason: { status: 403, retryAfterMs: 90000 } });
  }
  expect(waiting).not.toHaveBeenCalled();
});
