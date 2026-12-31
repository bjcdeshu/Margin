import { ProviderHttpError } from './types';
import { resolveDeepLXEndpoints } from './endpoint';
import type {
  ProviderConfig,
  RequestPriority,
  TranslationScene,
} from '@shared/types';

export const VIEWPORT_QUEUE_TTL_MS = 20_000;

export class ProviderGateError extends Error {
  constructor(
    readonly status?: number,
    readonly cooldownUntil?: number,
    readonly retryAfterMs?: number,
  ) {
    super(status ? 'Provider cooling down.' : 'Viewport queue expired.');
    this.name = 'ProviderGateError';
  }
}

const AUTH_DENIAL = /api[\s_-]*key|invalid.{0,80}key|unauthori[sz]ed|authentication|invalid[\s_-]*(?:token|credentials)|密钥无效|鉴权失败/i;
const CHALLENGE = /captcha|turnstile|challenge|cloudflare|cool[\s_-]*down|risk[\s_-]*control|verify (?:that )?you(?:'re| are) (?:a )?human|human verification|风控|人工验证|人机验证|验证码/i;

function retryAfterMs(value: string | null | undefined, now: number): number | undefined {
  const header = value?.trim();
  if (!header) return;
  // Date.parse also accepts bare integers and negative numbers as calendar dates.
  const delay = /^\d+(?:\.\d+)?$/.test(header)
    ? Number(header) * 1000
    : /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/i.test(header)
      ? Date.parse(header) - now : NaN;
  return Number.isFinite(delay) && delay > 0 ? delay : undefined;
}

export function cooldownDurationMs(error: ProviderHttpError, now: number): number {
  const hint = /(\d{1,9}(?:\.\d{1,3})?)\s*(分钟|分|秒|minutes?|mins?|m\b|seconds?|secs?|s\b)/i.exec(error.bodyText.slice(0, 4096));
  const duration = retryAfterMs(error.retryAfter, now);
  const ms = duration !== undefined ? duration
    : hint ? Number(hint[1]) * (/^分|^m/i.test(hint[2]) ? 60_000 : 1000) : 90_000;
  return Math.min(300_000, Math.max(30_000, Math.ceil(ms)));
}

interface Circuit {
  status: number;
  until: number;
}

export interface RequestTiming {
  queueWaitMs: number;
  upstreamMs: number;
  firstDeltaMs?: number;
  itemCount: number;
  attempts: number;
}

type ScheduledProvider = Pick<ProviderConfig, 'id' | 'maxConcurrency' | 'rateLimitRps'> &
  Partial<Pick<ProviderConfig, 'apiKeys' | 'protocol' | 'baseUrl' | 'endpoints'>>;

export const DEFAULT_KEY_COOLDOWN_MS = 30_000;

export function resolveRequestPriority(
  scene: TranslationScene | 'service-test',
  explicitPriority?: RequestPriority,
): RequestPriority {
  if (
    explicitPriority === -1 ||
    explicitPriority === 0 ||
    explicitPriority === 1 ||
    explicitPriority === 2
  ) {
    return explicitPriority;
  }
  switch (scene) {
    case 'selection':
    case 'input':
    case 'hover':
      return -1;
    case 'pdf':
      return 1;
    case 'subtitle':
    case 'webpage':
    case 'image':
    case 'service-test':
    default:
      return 0;
  }
}

export function normalizeApiKeys(rawKeys: readonly string[] | undefined): string[] {
  if (!Array.isArray(rawKeys)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawKeys) {
    for (const part of String(raw ?? '').split(/[,\r\n]+/)) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        result.push(trimmed);
      }
    }
  }
  return result;
}

function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface QueuedSlotWaiter {
  priority: number;
  seq: number;
  grant: () => void;
  reject: (error: Error) => void;
}

interface ProviderBucketState {
  circuit?: Circuit;
  gate: AbortController;
  keyCursor: number;
  endpointCursor: number;
  keyCooldownUntil: Map<string, number>;
  endpointCooldownUntil: Map<string, number>;
  activeCount: number;
  waitSeq: number;
  waitQueue: QueuedSlotWaiter[];
  requestTimestamps: number[];
}

export interface PoolClockOptions {
  now?: () => number;
  persistSession?: boolean;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Manages per-provider:
 * 1. Round-robin multi-key rotation with bounded per-key and provider cooldown.
 * 2. Round-robin multi-URL rotation (e.g. DeepLX endpoints) with per-URL cooldown.
 * 3. Max concurrency semaphore (`maxConcurrency`).
 * 4. Sliding-window 1000ms requests-per-second rate limiter (`rateLimitRps`).
 */
export class ProviderExecutionPool {
  private readonly buckets = new Map<string, ProviderBucketState>();
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  private readonly session?: chrome.storage.StorageArea;
  private readonly restored?: Promise<void>;

  constructor(options: PoolClockOptions = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    this.sleepFn = options.sleep ?? abortableSleep;
    // MV3 workers can be suspended well before the gateway's cooldown expires.
    if (options.persistSession && globalThis.chrome?.storage?.session) {
      this.session = chrome.storage.session;
      this.restored = this.session.get(null).then((data) => {
        for (const [key, value] of Object.entries(data)) {
          if (!key.startsWith('margin:cooldown:')) continue;
          const circuit = value as Circuit;
          if (circuit?.until > this.nowFn() && [403, 429].includes(circuit.status)) {
            this.getBucket(key.slice('margin:cooldown:'.length)).circuit = circuit;
          }
        }
      }).catch(() => {});
    }
  }

  private getBucket(providerId: string): ProviderBucketState {
    let bucket = this.buckets.get(providerId);
    if (!bucket) {
      bucket = {
        gate: new AbortController(),
        keyCursor: 0,
        endpointCursor: 0,
        keyCooldownUntil: new Map(),
        endpointCooldownUntil: new Map(),
        activeCount: 0,
        waitSeq: 0,
        waitQueue: [],
        requestTimestamps: [],
      };
      this.buckets.set(providerId, bucket);
    }
    return bucket;
  }

  acquireApiKey(
    providerId: string,
    rawKeys: readonly string[] | undefined,
  ): string | undefined {
    const keys = normalizeApiKeys(rawKeys);
    if (keys.length === 0) return undefined;

    const bucket = this.getBucket(providerId);
    const now = this.nowFn();

    // Scan starting at round-robin cursor for the first uncooled key
    for (let offset = 0; offset < keys.length; offset++) {
      const idx = (bucket.keyCursor + offset) % keys.length;
      const candidate = keys[idx];
      const cooldownUntil = bucket.keyCooldownUntil.get(candidate) ?? 0;
      if (cooldownUntil <= now) {
        if (cooldownUntil > 0) {
          bucket.keyCooldownUntil.delete(candidate);
        }
        bucket.keyCursor = (idx + 1) % keys.length;
        return candidate;
      }
    }

    // Never reuse a key before its own deadline.
    throw this.trip(providerId, 429, Math.min(...keys.map(k => bucket.keyCooldownUntil.get(k)!)));
  }

  markKeyRateLimited(
    providerId: string,
    apiKey: string | undefined,
    cooldownMs = DEFAULT_KEY_COOLDOWN_MS,
  ): void {
    if (!apiKey) return;
    const bucket = this.getBucket(providerId);
    bucket.keyCooldownUntil.set(apiKey, Math.max(
      bucket.keyCooldownUntil.get(apiKey) ?? 0,
      this.nowFn() + Math.max(0, cooldownMs),
    ));
  }

  isKeyCoolingDown(providerId: string, apiKey: string): boolean {
    const bucket = this.buckets.get(providerId);
    if (!bucket) return false;
    return (bucket.keyCooldownUntil.get(apiKey) ?? 0) > this.nowFn();
  }

  acquireEndpoint(providerId: string, endpoints: readonly string[]): string {
    if (endpoints.length === 0) {
      throw new Error(`Provider "${providerId}" has no configured endpoints.`);
    }
    if (endpoints.length === 1) {
      return endpoints[0];
    }

    const bucket = this.getBucket(providerId);
    const now = this.nowFn();

    for (let offset = 0; offset < endpoints.length; offset++) {
      const idx = (bucket.endpointCursor + offset) % endpoints.length;
      const candidate = endpoints[idx];
      const cooldownUntil = bucket.endpointCooldownUntil.get(candidate) ?? 0;
      if (cooldownUntil <= now) {
        if (cooldownUntil > 0) {
          bucket.endpointCooldownUntil.delete(candidate);
        }
        bucket.endpointCursor = (idx + 1) % endpoints.length;
        return candidate;
      }
    }

    let bestIdx = bucket.endpointCursor % endpoints.length;
    let earliestUntil = Infinity;
    for (let i = 0; i < endpoints.length; i++) {
      const until = bucket.endpointCooldownUntil.get(endpoints[i]) ?? 0;
      if (until < earliestUntil) {
        earliestUntil = until;
        bestIdx = i;
      }
    }
    bucket.endpointCursor = (bestIdx + 1) % endpoints.length;
    return endpoints[bestIdx];
  }

  markEndpointUnhealthy(
    providerId: string,
    endpoint: string,
    cooldownMs = DEFAULT_KEY_COOLDOWN_MS,
  ): void {
    const bucket = this.getBucket(providerId);
    bucket.endpointCooldownUntil.set(
      endpoint,
      this.nowFn() + Math.max(0, cooldownMs),
    );
  }

  private trip(id: string, status: number, until: number): ProviderGateError {
    const bucket = this.getBucket(id);
    if (!bucket.circuit || until > bucket.circuit.until) {
      bucket.circuit = { status, until };
      void this.session?.set({ ['margin:cooldown:' + id]: bucket.circuit }).catch(() => {});
    }
    const error = this.checkCircuit(id)!;
    for (const waiter of bucket.waitQueue.splice(0)) waiter.reject(error);
    bucket.gate.abort(error);
    bucket.gate = new AbortController();
    return error;
  }

  checkCircuit(id: string): ProviderGateError | undefined {
    const bucket = this.buckets.get(id);
    if (!bucket?.circuit) return;
    const { status, until } = bucket.circuit;
    const remaining = until - this.nowFn();
    if (remaining > 0) return new ProviderGateError(status, until, remaining);
    bucket.circuit = undefined;
  }

  async ready(): Promise<void> {
    await this.restored;
  }

  async waitForRetry(id: string, ms: number, signal?: AbortSignal): Promise<void> {
    const open = this.checkCircuit(id);
    if (open) throw open;
    const gate = this.getBucket(id).gate.signal;
    try {
      await abortableSleep(ms, signal ? AbortSignal.any([signal, gate]) : gate);
    } catch (error) {
      if (gate.aborted && !signal?.aborted) throw gate.reason;
      throw error;
    }
  }

  private observeFailure(provider: ScheduledProvider, error: ProviderHttpError): void {
    const { id } = provider;
    const now = this.nowFn();
    if (error.status === 403) {
      // Credential failures must stay terminal on the selected provider.
      if (AUTH_DENIAL.test(error.bodyText)) return;
      if (CHALLENGE.test(error.bodyText) || retryAfterMs(error.retryAfter, now) !== undefined) {
        throw this.trip(id, 403, now + cooldownDurationMs(error, now));
      }
      return;
    }
    if (error.status !== 429) return;
    const duration = cooldownDurationMs(error, now);
    const bucket = this.getBucket(id);
    const keys = normalizeApiKeys(provider.apiKeys);
    if (keys.length && error.usedApiKey) {
      this.markKeyRateLimited(id, error.usedApiKey, duration);
      if (keys.some(k => !this.isKeyCoolingDown(id, k))) return;
      throw this.trip(id, 429, Math.min(...keys.map(k => bucket.keyCooldownUntil.get(k)!)));
    }
    if (provider.protocol === 'deeplx') {
      const urls = resolveDeepLXEndpoints({ baseUrl: provider.baseUrl ?? '', endpoints: provider.endpoints });
      this.markEndpointUnhealthy(id, error.endpoint, duration);
      const earliest = Math.min(...urls.map(u => bucket.endpointCooldownUntil.get(u) ?? 0));
      if (earliest <= now) return;
      throw this.trip(id, 429, earliest);
    }
    throw this.trip(id, 429, now + duration);
  }

  private async acquireConcurrencySlot(
    bucket: ProviderBucketState,
    maxConcurrency: number,
    signal?: AbortSignal,
    priority = 0,
    ttlMs?: number,
  ): Promise<void> {
    if (signal?.aborted) {
      throw createAbortError();
    }
    const limit =
      Number.isFinite(maxConcurrency) && maxConcurrency >= 1
        ? Math.floor(maxConcurrency)
        : 4;

    if (bucket.activeCount < limit) {
      bucket.activeCount++;
      return;
    }

    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const waiter: QueuedSlotWaiter = {
        priority,
        seq: bucket.waitSeq++,
        grant: () => {
          cleanup();
          bucket.activeCount++;
          resolve();
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      const remove = (error: Error) => {
        const idx = bucket.waitQueue.indexOf(waiter);
        if (idx === -1) return;
        bucket.waitQueue.splice(idx, 1);
        waiter.reject(error);
      };
      const onAbort = () => remove(createAbortError());
      if (ttlMs) timer = setTimeout(() => remove(new ProviderGateError()), ttlMs);

      // Insert in ascending priority order (`-1` VIP > `0` P0 > `1` P1 > `2` P2; strict FIFO tie-breaker)
      let insertIdx = bucket.waitQueue.length;
      for (let i = 0; i < bucket.waitQueue.length; i++) {
        if (bucket.waitQueue[i].priority > priority) {
          insertIdx = i;
          break;
        }
      }
      if (insertIdx === bucket.waitQueue.length) {
        bucket.waitQueue.push(waiter);
      } else {
        bucket.waitQueue.splice(insertIdx, 0, waiter);
      }

      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private releaseConcurrencySlot(bucket: ProviderBucketState): void {
    bucket.activeCount = Math.max(0, bucket.activeCount - 1);
    const next = bucket.waitQueue.shift();
    if (next) {
      next.grant();
    }
  }

  private async enforceSlidingWindowRps(
    bucket: ProviderBucketState,
    rateLimitRps: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!Number.isFinite(rateLimitRps) || rateLimitRps <= 0) {
      return;
    }
    const maxPerSecond = Math.max(1, Math.floor(rateLimitRps));

    while (true) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      const now = this.nowFn();
      const windowStart = now - 1000;
      while (
        bucket.requestTimestamps.length > 0 &&
        bucket.requestTimestamps[0] <= windowStart
      ) {
        bucket.requestTimestamps.shift();
      }

      if (bucket.requestTimestamps.length < maxPerSecond) {
        bucket.requestTimestamps.push(now);
        return;
      }

      const oldest = bucket.requestTimestamps[0];
      const waitMs = Math.max(1, 1000 - (now - oldest) + 1);
      await this.sleepFn(waitMs, signal);
    }
  }

  async schedule<T>(
    provider: ScheduledProvider,
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
    priority: RequestPriority | number = 0,
    timing?: RequestTiming,
    ttlMs?: number,
  ): Promise<T> {
    if (this.restored) await this.restored;
    const bucket = this.getBucket(provider.id);
    const open = this.checkCircuit(provider.id);
    if (open) throw open;
    const queued = this.nowFn();
    let acquired = false;
    let started: number | undefined;
    const gate = bucket.gate.signal;
    try {
      await this.acquireConcurrencySlot(bucket, provider.maxConcurrency, signal, priority, ttlMs);
      acquired = true;
      const waitSignal = signal ? AbortSignal.any([signal, gate]) : gate;
      await this.enforceSlidingWindowRps(bucket, provider.rateLimitRps, waitSignal);
      if (signal?.aborted) throw createAbortError();
      if (gate.aborted) throw gate.reason;
      if (ttlMs && this.nowFn() - queued >= ttlMs) throw new ProviderGateError();
      started = this.nowFn();
      if (timing) timing.attempts++;
      return await task();
    } catch (error) {
      // Observe failures before releasing a slot, including on a saturated pool.
      if (error instanceof ProviderHttpError) this.observeFailure(provider, error);
      if (gate.aborted && !signal?.aborted) throw gate.reason;
      throw error;
    } finally {
      if (timing) {
        const now = this.nowFn();
        timing.queueWaitMs += Math.max(0, (started ?? now) - queued);
        if (started !== undefined) timing.upstreamMs += Math.max(0, now - started);
      }
      if (acquired) this.releaseConcurrencySlot(bucket);
    }
  }

  getPendingCount(providerId: string): number {
    return this.buckets.get(providerId)?.waitQueue.length ?? 0;
  }

  reset(): void {
    this.buckets.clear();
  }
}

export const defaultProviderPool = new ProviderExecutionPool({ persistSession: true });
