import { BRAND } from './brand';
import type {
  AnyTabMessage,
  FetchImageDataUrlRequest,
  FetchImageDataUrlResponse,
  RequestPriority,
  RuntimeRpcRequest,
  TabCommandDispatchResult,
  TabPageState,
  TranslateBatchRequest,
  TranslateBatchResponse,
  TranslateImageRequest,
  TranslateImageResponse,
  TranslateStreamPortMessage,
  TranslationCacheStatsResponse,
  TranslationScene,
} from './types';

export type { RequestPriority };

export function isExtensionContextValid(hadRuntimeIdAtMount = false): boolean {
  try {
    if (typeof globalThis.chrome === 'undefined' || !globalThis.chrome?.runtime) {
      return !hadRuntimeIdAtMount;
    }
    return Boolean(globalThis.chrome.runtime.id);
  } catch {
    return false;
  }
}

export async function sendRuntimeMessage<TResponse>(
  request: RuntimeRpcRequest,
): Promise<TResponse> {
  if (typeof globalThis.chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    throw new Error('Extension runtime messaging is unavailable in this context.');
  }
  return (await chrome.runtime.sendMessage(request)) as TResponse;
}

export function requestBatchTranslation(
  payload: TranslateBatchRequest,
  signal?: AbortSignal,
): Promise<TranslateBatchResponse> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  if (signal && typeof globalThis.chrome?.runtime?.connect === 'function') {
    // A port carries cancellation even when the upstream protocol is non-streaming.
    return streamBatchTranslation(payload, {}, signal, false);
  }
  return sendRuntimeMessage<TranslateBatchResponse>({
    type: 'margin:translate-batch',
    payload,
  });
}

export function requestImageTranslation(
  payload: TranslateImageRequest,
  signal?: AbortSignal,
): Promise<TranslateImageResponse> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  if (signal && typeof globalThis.chrome?.runtime?.connect === 'function') {
    return runTranslationPort({ type: 'start-image', payload }, {}, signal);
  }
  return sendRuntimeMessage<TranslateImageResponse>({
    type: 'margin:translate-image',
    payload,
  });
}

export function requestImageDataUrlFetch(
  payload: FetchImageDataUrlRequest,
): Promise<FetchImageDataUrlResponse> {
  return sendRuntimeMessage<FetchImageDataUrlResponse>({
    type: 'margin:fetch-image-data-url',
    payload,
  });
}

export function requestProviderTest(
  providerId: string,
): Promise<TranslateBatchResponse> {
  return sendRuntimeMessage<TranslateBatchResponse>({
    type: 'margin:test-provider',
    payload: { providerId },
  });
}

export function requestTranslationCacheStats(): Promise<TranslationCacheStatsResponse> {
  return sendRuntimeMessage<TranslationCacheStatsResponse>({
    type: 'margin:get-translation-cache-stats',
  });
}

export function requestClearTranslationCache(): Promise<{ ok: boolean; error?: string }> {
  return sendRuntimeMessage<{ ok: boolean; error?: string }>({
    type: 'margin:clear-translation-cache',
  });
}

export async function requestRuntimeWarmup(payload?: {
  providerId?: string;
  scene?: TranslationScene;
}): Promise<{ ok: boolean }> {
  try {
    if (typeof globalThis.chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      return { ok: false };
    }
    return await sendRuntimeMessage<{ ok: boolean }>({
      type: 'margin:warmup',
      ...(payload ? { payload } : {}),
    });
  } catch {
    return { ok: false };
  }
}

export interface StreamBatchCallbacks {
  onItemReady?: (item: TranslateBatchResponse['items'][number]) => void;
  onDelta?: (delta: string) => void;
}

export function streamBatchTranslation(
  payload: TranslateBatchRequest,
  callbacks: StreamBatchCallbacks = {},
  signal?: AbortSignal,
  stream = true,
): Promise<TranslateBatchResponse> {
  if (typeof globalThis.chrome === 'undefined' || !chrome.runtime?.connect) {
    return requestBatchTranslation(payload);
  }

  return runTranslationPort({ type: 'start', payload, ...(!stream ? { stream } : {}) }, callbacks, signal);
}

type StartMessage = Extract<TranslateStreamPortMessage, { type: 'start' | 'start-image' }>;
function runTranslationPort(
  startMsg: Extract<StartMessage, { type: 'start' }>, callbacks: StreamBatchCallbacks, signal?: AbortSignal,
): Promise<TranslateBatchResponse>;
function runTranslationPort(
  startMsg: Extract<StartMessage, { type: 'start-image' }>, callbacks: StreamBatchCallbacks, signal?: AbortSignal,
): Promise<TranslateImageResponse>;
function runTranslationPort(startMsg: StartMessage, callbacks: StreamBatchCallbacks, signal?: AbortSignal) {
  const { payload } = startMsg;
  return new Promise<TranslateBatchResponse | TranslateImageResponse>((resolve, reject) => {
    const port = chrome.runtime.connect({ name: BRAND.streamPortName });
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      try {
        const msg: TranslateStreamPortMessage = {
          type: 'cancel',
          requestId: payload.requestId,
        };
        port.postMessage(msg);
      } catch {
        // Ignore post after disconnect
      }
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      try {
        port.disconnect();
      } catch {
        // Ignore already-disconnected port
      }
    };

    if (signal) {
      if (signal.aborted) {
        cleanup();
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    port.onMessage.addListener((raw: unknown) => {
      const msg = raw as TranslateStreamPortMessage;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'item-ready' && msg.requestId === payload.requestId) {
        callbacks.onItemReady?.(msg.item);
      } else if (msg.type === 'delta' && msg.requestId === payload.requestId) {
        callbacks.onDelta?.(msg.rawDelta);
      } else if (((msg.type === 'done' && startMsg.type === 'start') ||
                  (msg.type === 'done-image' && startMsg.type === 'start-image')) &&
                 msg.response.requestId === payload.requestId) {
        settled = true;
        cleanup();
        resolve(msg.response);
      } else if (msg.type === 'error' && msg.requestId === payload.requestId) {
        settled = true;
        cleanup();
        reject(Object.assign(new Error(msg.error.message), msg.error, { diagnostic: msg.diagnostic }));
      }
    });

    port.onDisconnect.addListener(() => {
      if (!settled) {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        const lastErr = chrome.runtime.lastError?.message;
        reject(new Error(lastErr || 'Translation stream port closed unexpectedly.'));
      }
    });

    try {
      port.postMessage(startMsg);
    } catch (error) {
      settled = true;
      cleanup();
      reject(error);
    }
  });
}

function isMissingReceiverError(message: string): boolean {
  return /Receiving end does not exist|Could not establish connection|message port closed/i.test(
    message,
  );
}

function isRestrictedBrowserPageError(message: string): boolean {
  return /Cannot access|chrome:\/\/|edge:\/\/|about:|chrome-extension:\/\/|extensions gallery|webstore/i.test(
    message,
  );
}

export function isYoutubeTabUrl(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === 'youtube.com' || host.endsWith('.youtube.com');
  } catch {
    return false;
  }
}

export async function sendTabCommand(
  tabId: number,
  command: AnyTabMessage,
): Promise<TabCommandDispatchResult> {
  if (typeof globalThis.chrome === 'undefined' || !chrome.tabs?.sendMessage) {
    return {
      ok: false,
      error: 'Browser tab messaging is unavailable in this context.',
    };
  }

  try {
    const result = await chrome.tabs.sendMessage(tabId, command);
    return { ok: true, result };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);

    if (isRestrictedBrowserPageError(errMsg)) {
      return {
        ok: false,
        unsupportedPage: true,
        error: errMsg,
      };
    }

    if (isMissingReceiverError(errMsg)) {
      // Passive state read or cache flush on an uninjected tab needs no script injection
      if (command.type === 'margin:cmd:get-page-state') {
        const idleState: TabPageState = {
          active: false,
          inFlightBlocks: 0,
          translatedBlocks: 0,
          maskRevealed: false,
        };
        return { ok: true, result: idleState };
      }
      if (command.type === 'margin:cmd:clear-page-cache') {
        return { ok: true };
      }

      // Actionable user command on a pre-existing tab: dynamically inject content scripts and retry with backoff!
      if (typeof chrome.scripting?.executeScript === 'function') {
        try {
          await chrome.scripting.executeScript({
            target: { tabId },
            files: ['content.js', 'subtitles.js', 'image-translate.js'],
          });
          let tabUrl = '';
          if (typeof chrome.tabs?.get === 'function') {
            try {
              const tabInfo = await chrome.tabs.get(tabId);
              tabUrl = tabInfo?.url ?? '';
            } catch {
              tabUrl = '';
            }
          }
          if (isYoutubeTabUrl(tabUrl)) {
            try {
              await chrome.scripting.executeScript({
                target: { tabId },
                world: 'MAIN',
                files: ['youtube-main.js'],
              });
            } catch {
              // Best-effort MAIN world injection; do not block tab command retry
            }
          }
          const retryDelaysMs = [50, 120, 250];
          let lastRetryErr: unknown;
          for (const delayMs of retryDelaysMs) {
            await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
            try {
              const retryResult = await chrome.tabs.sendMessage(tabId, command);
              return { ok: true, autoInjected: true, result: retryResult };
            } catch (retryErr) {
              lastRetryErr = retryErr;
              const retryMsg =
                retryErr instanceof Error ? retryErr.message : String(retryErr);
              if (!isMissingReceiverError(retryMsg)) {
                throw retryErr;
              }
            }
          }
          throw (
            lastRetryErr ??
            new Error('Content script receiver did not respond after injection.')
          );
        } catch (injectErr) {
          const injectMsg =
            injectErr instanceof Error ? injectErr.message : String(injectErr);
          return {
            ok: false,
            unsupportedPage: true,
            error: injectMsg,
          };
        }
      }

      return {
        ok: false,
        unsupportedPage: true,
        error: errMsg,
      };
    }

    return {
      ok: false,
      unsupportedPage: isRestrictedBrowserPageError(errMsg),
      error: errMsg,
    };
  }
}
