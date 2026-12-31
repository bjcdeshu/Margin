import { afterEach, expect, it, vi } from 'vitest';
import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import { requestBatchTranslation, streamBatchTranslation } from '@shared/messaging';
import { backfillStoredConfig, getMarginConfig, resetMemoryStorageForTests } from '@shared/storage';
import { matchesUrlGlob } from '@shared/url-match';
import { parseSafeEndpointParts, sanitizeErrorText } from '@core/diagnostics';
import { createYoutubeMainController } from '../../src/youtube/main-entry';
import { createSubtitleIsolatedController } from '../../src/youtube/isolated-entry';
import { validYoutubeMessage } from '../../src/youtube/bridge';
import { SubtitleBatchScheduler } from '../../src/youtube/batching';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetMemoryStorageForTests();
  document.body.replaceChildren();
});

it('migrates missing policy and removes invalid and self fallback links', () => {
  const cfg = createDefaultMarginConfig();
  const provider = cfg.providers['google-free'];
  expect(provider.fallbackProviderId).toBeUndefined();
  provider.fallbackProviderId = provider.id;
  Reflect.deleteProperty(provider, 'thinkingPolicy');
  expect(backfillStoredConfig(cfg).mutated).toBe(true);
  expect(provider.thinkingPolicy).toEqual({ mode: 'provider-default' });
  expect(provider.fallbackProviderId).toBeUndefined();
  provider.fallbackProviderId = 'deleted';
  backfillStoredConfig(cfg);
  expect(provider.fallbackProviderId).toBeUndefined();
});

it('redacts embedded URL credentials, short and encoded path tokens, standalone query, JSON and bearer secrets', () => {
  const raw = [
    'POST https://user:HIDDEN@host.test/a/HIDDEN/v2/translate?token=HIDDEN&key=HIDDEN',
    '/HIDDEN/translate auth=HIDDEN api_key=HIDDEN ?key=HIDDEN&token=HIDDEN&secret=HIDDEN',
    'Authorization: Bearer HIDDEN_123/45== sk-HIDDEN mgp_HIDDEN mgp-HIDDEN',
    '{"api_key":"HIDDEN","auth":"HIDDEN","token":"HIDDEN"}',
  ].join(' ');
  expect(sanitizeErrorText(raw)).not.toContain('HIDDEN');
  expect(parseSafeEndpointParts('https://host.test/t%2F/translate?token=HIDDEN', 'deeplx'))
    .toEqual({ endpointOrigin: 'https://host.test', endpointPath: '/[REDACTED]/translate' });
});

it('matches hostile wildcard and long repeated-prefix patterns without regex backtracking', () => {
  const host = 'https://example.com/';
  const value = host + 'a'.repeat(100_000) + 'c';
  expect(matchesUrlGlob(value, host + 'a*'.repeat(2000) + 'b*c')).toBe(false);
  expect(matchesUrlGlob(value, host + '*' + 'a'.repeat(40000) + 'b*')).toBe(false);
  expect(matchesUrlGlob(value, host + 'a*'.repeat(2000) + '*C')).toBe(true);
  expect(matchesUrlGlob(host + 'abc', host + 'ab*bc')).toBe(false);
  expect(matchesUrlGlob('https://[::1]:8123/path?a#b', '*://[::1]:8*/p*?a#b')).toBe(true);
  expect(matchesUrlGlob('https://foo.com@evil.com/', '*://*.foo.com/*')).toBe(false);
});

function mockPort() {
  let receive!: (msg: unknown) => void;
  const port = {
    postMessage: vi.fn(), disconnect: vi.fn(),
    onMessage: { addListener: (fn: typeof receive) => { receive = fn; } },
    onDisconnect: { addListener: vi.fn() },
  };
  vi.stubGlobal('chrome', { runtime: { connect: () => port } });
  return { port, send: (data: unknown) => receive(data) };
}
const req = {
  requestId: 'sub', scene: 'subtitle' as const, items: [{ id: 1, text: 'First cue' }],
  fromLang: 'en', toLang: 'zh-CN',
};

it('preserves structured cooldown and diagnostic metadata on a rejected stream', async () => {
  const { send } = mockPort();
  const pending = streamBatchTranslation(req);
  const error = { code: 'PROVIDER_COOLDOWN', message: 'cooling', retryAfterMs: 70000, retryable: false };
  const diagnostic = { httpStatus: 403 };
  send({ type: 'error', requestId: 'sub', error, diagnostic });
  await expect(pending).rejects.toMatchObject({ ...error, diagnostic });
});

it('cancels non-stream subtitle ports and never wakes a cancelled scheduler', async () => {
  vi.useFakeTimers();
  const { port } = mockPort();
  const scheduler = new SubtitleBatchScheduler({ translateBatch: requestBatchTranslation });
  scheduler.loadCues('video', [{ text: 'First cue', tStartMs: 0, dDurationMs: 5000 }]);
  const start = port.postMessage.mock.calls[0][0];
  expect(start.stream).toBe(false);
  scheduler.cancelAll();
  expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'cancel', requestId: start.payload.requestId });
  expect(port.disconnect).toHaveBeenCalledOnce();
  const translateBatch = vi.fn().mockRejectedValue({ code: 'PROVIDER_COOLDOWN', retryAfterMs: 60000 });
  const paused = new SubtitleBatchScheduler({ translateBatch });
  paused.loadCues('video', [{ text: 'First cue', tStartMs: 0, dDurationMs: 5000 }]);
  await paused.waitForIdle();
  paused.updatePlayhead(2000, { seek: true });
  paused.cancelAll();
  await vi.advanceTimersByTimeAsync(61000);
  expect(translateBatch).toHaveBeenCalledOnce();
});

function navigate(url: string) {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);
}

it('validates both bridge directions and denies storage authority even to a replayed valid nonce', async () => {
  navigate('https://www.youtube.com/watch?v=abcdefghijk');
  const origin = window.location.origin;
  const post = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  const cfg = await getMarginConfig();
  const controller = createSubtitleIsolatedController({ loadConfig: async () => cfg });
  try {
    await controller.start();
    const config = post.mock.calls.find(([m]) => m.type === 'subtitle-config-update')!;
    expect(config[1]).toBe(origin);
    const nonce = config[0].nonce;
    const source = BRAND.ytBridgeSourceMain;
    const toggle = { type: 'subtitle-toggle-request', enabled: !cfg.subtitles.youtubeAutoEnable, source, nonce };
    const message = (data: object, overrides = {}) => new MessageEvent('message', {
      source: window, origin, data, ...overrides,
    });
    for (const bad of [
      message(toggle, { source: null }), message(toggle, { origin: 'https://www.youtube.com.evil.com' }),
      message({ ...toggle, nonce: crypto.randomUUID() }), message({ ...toggle, enabled: 'yes' }),
      message({ ...toggle, settings: {} }), message({ ...toggle, type: 'unknown' }),
      message({ source, nonce, type: 'caption-track-captured', trackUrl: '', videoId: 'abc', events: [{ segs: [{} , 5] }] }),
    ]) expect(validYoutubeMessage(bad, window, source, nonce)).toBe(false);
    const command = { source: BRAND.ytBridgeSourceIsolated, type: 'request-active-captions', nonce };
    expect(validYoutubeMessage(message(command), window, command.source, nonce)).toBe(true);
    expect(validYoutubeMessage(message(command), window, command.source, crypto.randomUUID())).toBe(false);
    expect(validYoutubeMessage(message(toggle), window, source, nonce)).toBe(true);
    window.dispatchEvent(message(toggle));
    expect((await getMarginConfig()).subtitles.youtubeAutoEnable).toBe(cfg.subtitles.youtubeAutoEnable);
  } finally { controller.destroy(); }
});

it('observing the nonce does not let the page activate disabled YouTube translation', async () => {
  navigate('https://www.youtube.com/watch?v=abcdefghijk');
  const cfg = createDefaultMarginConfig();
  cfg.subtitles.youtubeAutoEnable = false;
  const post = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  const translateBatch = vi.fn(async () => ({
    ok: true, requestId: 'a', providerId: 'mock', model: '', items: [{ id: 1, trans: '大家好' }], diagnostic: {} as never,
  }));
  let change!: (config: typeof cfg) => void;
  const controller = createSubtitleIsolatedController({
    loadConfig: async () => cfg, subscribeConfig: fn => { change = fn; return () => {}; }, translateBatch,
  });
  try {
    await controller.start();
    const nonce = post.mock.calls.find(([m]) => m.type === 'subtitle-config-update')![0].nonce;
    const send = (data: object) => window.dispatchEvent(new MessageEvent('message', {
      source: window, origin: window.location.origin, data: { nonce, source: BRAND.ytBridgeSourceMain, ...data },
    }));
    send({ type: 'subtitle-toggle-request', enabled: true });
    send({ type: 'caption-track-captured', videoId: 'abcdefghijk', langCode: 'en',
      trackUrl: 'https://www.youtube.com/api/timedtext?v=abcdefghijk&lang=en',
      events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Hello everyone' }] }] });
    send({ type: 'playhead-tick', videoId: 'abcdefghijk', paused: false, currentTimeMs: 100 });
    expect(translateBatch).not.toHaveBeenCalled();
    change({ ...cfg, subtitles: { ...cfg.subtitles, youtubeAutoEnable: true } });
    expect(translateBatch).toHaveBeenCalledOnce();
  } finally { controller.destroy(); }
});

it('starts no HTML5 polling until a nested video mounts and sleeps again after removal', async () => {
  navigate('https://x.com/home');
  const start = vi.spyOn(globalThis, 'setInterval');
  const stop = vi.spyOn(globalThis, 'clearInterval');
  const controller = createSubtitleIsolatedController({ loadConfig: async () => createDefaultMarginConfig() });
  try {
    await controller.start();
    const section = document.createElement('section');
    document.body.appendChild(section);
    expect(start).not.toHaveBeenCalled();
    const wrapper = document.createElement('div');
    wrapper.appendChild(document.createElement('video'));
    section.appendChild(wrapper);
    await vi.waitFor(() => expect(start.mock.calls.some(([, delay]) => delay === 100)).toBe(true));
    const index = start.mock.calls.findIndex(([, delay]) => delay === 100);
    wrapper.remove();
    await vi.waitFor(() => expect(stop).toHaveBeenCalledWith(start.mock.results[index].value));
  } finally { controller.destroy(); }
});

it.each([true, false])('pairs independently generated bridge sessions, main first = %s', async mainFirst => {
  vi.useFakeTimers();
  navigate('https://www.youtube.com/watch?v=abcdefghijk');
  const origin = window.location.origin;
  const post = vi.spyOn(window, 'postMessage').mockImplementation((data, target) => {
    expect(target).toBe(origin);
    setTimeout(() => window.dispatchEvent(new MessageEvent('message', { origin, data, source: window })), 0);
  });
  const player = document.createElement('div');
  player.id = 'movie_player';
  player.className = 'html5-video-player';
  const video = document.createElement('video');
  video.className = 'html5-main-video';
  player.appendChild(video);
  document.body.appendChild(player);
  const originalFetch = window.fetch;
  window.fetch = vi.fn(async () => new Response(JSON.stringify({
    events: [{ tStartMs: 0, dDurationMs: 2500, segs: [{ utf8: 'Hello everyone' }] }],
  })));
  const main = createYoutubeMainController();
  const isolated = createSubtitleIsolatedController({
    loadConfig: async () => createDefaultMarginConfig(),
    translateBatch: async () => ({ ok: true, requestId: 'a', providerId: 'mock', model: '',
      items: [{ id: 1, trans: '大家好' }], diagnostic: {} as never }),
  });
  try {
    if (mainFirst) main.start();
    await isolated.start();
    await vi.advanceTimersByTimeAsync(5);
    if (!mainFirst) main.start();
    await vi.advanceTimersByTimeAsync(10);
    await window.fetch(origin + '/api/timedtext?v=abcdefghijk&lang=en&fmt=json3');
    await vi.advanceTimersByTimeAsync(50);
    const nonceOf = (type: string) => post.mock.calls.find(([msg]) => msg.type === type)?.[0].nonce;
    expect(nonceOf('main-controller-ready')).not.toEqual(nonceOf('subtitle-config-update'));
    expect(main.getCapturedTracksSnapshot()).toHaveLength(1);
    expect(nonceOf('caption-track-captured')).toBe(nonceOf('subtitle-config-update'));
    expect(isolated.getCues()[0]?.text).toBe('Hello everyone');
  } finally {
    isolated.destroy();
    main.destroy();
    window.fetch = originalFetch;
  }
});
