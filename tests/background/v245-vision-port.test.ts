import { afterEach, expect, it, vi } from 'vitest';
import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import { requestImageTranslation } from '@shared/messaging';
import { resetMemoryStorageForTests, saveMarginConfig } from '@shared/storage';
import { attachStreamTranslationPort } from '../../src/background/router';
import { ProviderExecutionPool } from '@core/providers';

afterEach(() => { vi.unstubAllGlobals(); resetMemoryStorageForTests(); });

it.each([false, true])('routes PDF vision over a cancellable port (cancel=%s)', async cancel => {
  const config = createDefaultMarginConfig();
  config.providers.vision = { ...config.providers['google-free'], id: 'vision',
    apiKeys: ['sk-FAKE_ONLY'], preset: 'openai', protocol: 'openai-chat',
    baseUrl: 'https://example.invalid/v1', model: 'gpt-4.1-mini', stream: 'off' };
  config.routing.image = 'vision';
  await saveMarginConfig(config);
  let request!: (message: unknown) => void;
  let response!: (message: unknown) => void;
  let close!: () => void;
  let upstream: AbortSignal | undefined;
  const fetchImpl: typeof fetch = async (_, init) => {
    upstream = init!.signal!;
    if (cancel) return new Promise((_, reject) => upstream!.addEventListener('abort', () => reject(upstream!.reason)));
    return Response.json({ choices: [{ message: { content: '[{"box":[100,200,300,600],"trans":"译文"}]' } }] });
  };
  attachStreamTranslationPort({
    name: BRAND.streamPortName,
    onMessage: { addListener: (fn: typeof request) => { request = fn; } },
    onDisconnect: { addListener: (fn: typeof close) => { close = fn; } },
    postMessage: (msg: unknown) => response(msg),
  } as unknown as chrome.runtime.Port, { fetchImpl, pool: new ProviderExecutionPool() });
  const disconnect = vi.fn(() => close());
  vi.stubGlobal('chrome', { runtime: { connect: () => ({
    postMessage: request, disconnect,
    onMessage: { addListener: (fn: typeof response) => { response = fn; } },
    onDisconnect: { addListener: vi.fn() },
  }) } });
  const controller = new AbortController();
  const result = requestImageTranslation({ requestId: 'pdf-vision', imageDataUrl: 'data:image/webp;base64,UklGRg==',
    fromLang: 'en', toLang: 'zh-CN' }, controller.signal);
  if (cancel) {
    await vi.waitFor(() => expect(upstream).toBeDefined());
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(upstream!.aborted).toBe(true);
  } else {
    await expect(result).resolves.toMatchObject({ ok: true, regions: [{ trans: '译文' }] });
  }
  expect(disconnect).toHaveBeenCalledOnce();
});
