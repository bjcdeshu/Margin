import { resolveProviderIdForScene } from '@shared/constants';
import type {
  AssistantConfig,
  BatchItemInput,
  BatchItemOutput,
  MarginConfig,
  PageContextPayload,
  ProviderConfig,
  SubtitleCue,
  TranslateBatchRequest,
  TranslateBatchResponse,
} from '@shared/types';
import {
  extractPrimaryYoutubeLang, HAS_KANA, isUsableSubtitleTranslation, normalizeSubtitleTargetLang, sanitizeSubtitleMarkup,
} from './shared';

export const DEFAULT_SUBTITLE_BATCH_COUNT = 17;
export const DEFAULT_SUBTITLE_MAX_CHARS = 4_096;
export const SUBTITLE_IMMEDIATE_LOOKBEHIND_MS = 2_000;
export const SUBTITLE_IMMEDIATE_LOOKAHEAD_MS = 35_000;
export const SUBTITLE_SEEK_JUMP_THRESHOLD_MS = 1_500;
export const MAX_SUBTITLE_CUE_RETRIES = 3;

export const SUBTITLE_ANTI_SPILLOVER_STYLE_GUIDE =
  'Video subtitle translation mode: Keep each translation strictly inside its matching cue `id`. Never merge adjacent cues, never split a single cue, and never let trailing or leading clause words spill into neighboring cue IDs.';

export interface SubtitleBatchLimits {
  maxBatchCount: number;
  maxCharsPerBatch: number;
}

export interface IndexedSubtitleCue {
  cueIndex: number;
  cue: SubtitleCue;
}

export interface BuiltSubtitleBatchRequest {
  request: TranslateBatchRequest;
  idToCueIndex: ReadonlyMap<number, number>;
  cueIndices: number[];
}

export interface BuildSubtitleBatchParams {
  entries: readonly IndexedSubtitleCue[];
  fromLang: string;
  toLang: string;
  providerId?: string;
  pageUrl?: string;
  videoTitle?: string;
  requestId?: string;
}

export interface PlannedSubtitleBatches {
  immediateBatches: IndexedSubtitleCue[][];
  lookaheadBatches: IndexedSubtitleCue[][];
}

export interface SubtitleSchedulerConfig {
  fromLang: string;
  toLang: string;
  providerId?: string;
  preTranslate: boolean;
  maxBatchCount: number;
  maxCharsPerBatch: number;
  immediateLookaheadMs?: number;
  refillTriggerMs?: number;
  pageUrl?: string;
  videoTitle?: string;
}

export interface SubtitleBatchSchedulerOptions {
  translateBatch: (
    request: TranslateBatchRequest,
    signal: AbortSignal,
  ) => Promise<TranslateBatchResponse>;
  onCuesUpdated?: (updatedIndices: number[], cues: readonly SubtitleCue[]) => void;
  onBatchError?: (error: unknown, cueIndices: number[]) => void;
  maxImmediateConcurrency?: number;
  maxCueRetries?: number;
}

function toPositiveInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const floored = Math.floor(numeric);
  return floored >= 1 ? floored : null;
}

/**
 * P0-2 Independent Subtitle Batch Size Resolver:
 * Resolves `assistant.maxSubtitleBatchCount ?? provider.maxSubtitleBatchCount ?? 17`
 * safely as a positive integer (`>= 1`), completely decoupled from webpage `maxBatchCount`.
 */
export function resolveSubtitleBatchLimits(params: {
  assistant?: Partial<Pick<AssistantConfig, 'maxSubtitleBatchCount' | 'maxCharsPerBatch'>> | null;
  provider?: Partial<Pick<ProviderConfig, 'maxSubtitleBatchCount' | 'maxCharsPerBatch'>> | null;
  fallbackBatchCount?: number;
  fallbackMaxChars?: number;
} = {}): SubtitleBatchLimits {
  const safeFallbackBatch =
    toPositiveInt(params.fallbackBatchCount) ?? DEFAULT_SUBTITLE_BATCH_COUNT;
  const safeFallbackChars =
    toPositiveInt(params.fallbackMaxChars) ?? DEFAULT_SUBTITLE_MAX_CHARS;

  const maxBatchCount =
    toPositiveInt(params.assistant?.maxSubtitleBatchCount) ??
    toPositiveInt(params.provider?.maxSubtitleBatchCount) ??
    safeFallbackBatch;

  const maxCharsPerBatch =
    toPositiveInt(params.assistant?.maxCharsPerBatch) ??
    toPositiveInt(params.provider?.maxCharsPerBatch) ??
    safeFallbackChars;

  return {
    maxBatchCount,
    maxCharsPerBatch,
  };
}

/**
 * Resolves effective subtitle provider ID and independent subtitle batch limits from `MarginConfig`.
 */
export function resolveSubtitleLimitsFromConfig(
  config: MarginConfig,
  explicitProviderId?: string,
): SubtitleBatchLimits & { providerId: string } {
  const providerId = resolveProviderIdForScene(
    'subtitle',
    config.routing,
    config.providers,
    explicitProviderId,
  );
  const provider = config.providers[providerId];
  const assistant = provider?.assistantId
    ? config.assistants[provider.assistantId]
    : undefined;

  const limits = resolveSubtitleBatchLimits({ assistant, provider });
  return {
    providerId,
    ...limits,
  };
}

/**
 * Partitions indexed cues into batches bounded by `maxBatchCount` and `maxCharsPerBatch`.
 */
export function partitionCuesIntoBatches(
  entries: readonly IndexedSubtitleCue[],
  limits: SubtitleBatchLimits,
): IndexedSubtitleCue[][] {
  const maxCount = toPositiveInt(limits.maxBatchCount) ?? DEFAULT_SUBTITLE_BATCH_COUNT;
  const maxChars = toPositiveInt(limits.maxCharsPerBatch) ?? DEFAULT_SUBTITLE_MAX_CHARS;

  const batches: IndexedSubtitleCue[][] = [];
  let currentBatch: IndexedSubtitleCue[] = [];
  let currentChars = 0;

  for (const entry of entries) {
    const text = entry.cue.text?.trim() ?? '';
    if (!text) continue;

    const itemChars = text.length;
    const exceedsCount = currentBatch.length >= maxCount;
    const exceedsChars = currentBatch.length > 0 && currentChars + itemChars > maxChars;

    if (exceedsCount || exceedsChars) {
      batches.push(currentBatch);
      currentBatch = [];
      currentChars = 0;
    }

    currentBatch.push(entry);
    currentChars += itemChars;
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  return batches;
}

let subtitleReqSeq = 0;

function nextSubtitleRequestId(): string {
  subtitleReqSeq += 1;
  return `margin-sub-${Date.now()}-${subtitleReqSeq}`;
}

function safeDomainFromUrl(rawUrl?: string): string {
  if (!rawUrl) return 'youtube.com';
  try {
    return new URL(rawUrl).hostname || 'youtube.com';
  } catch {
    return 'youtube.com';
  }
}

/**
 * Builds an `id`-locked `TranslateBatchRequest` (`scene: 'subtitle'`) with anti-spillover context.
 */
export function buildSubtitleBatchRequest(
  params: BuildSubtitleBatchParams,
): BuiltSubtitleBatchRequest {
  const idToCueIndex = new Map<number, number>();
  const cueIndices: number[] = [];
  const items: BatchItemInput[] = [];

  for (let i = 0; i < params.entries.length; i += 1) {
    const entry = params.entries[i];
    const cleanText = sanitizeSubtitleMarkup(entry.cue.text);
    if (!cleanText || /^(?:&nbsp;\s*)+$/i.test(cleanText)) continue;
    const id = items.length + 1;
    idToCueIndex.set(id, entry.cueIndex);
    cueIndices.push(entry.cueIndex);
    items.push({
      id,
      text: cleanText,
      hasRichTags: false,
    });
  }

  const pageUrl = params.pageUrl || 'https://www.youtube.com/';
  const japaneseToChinese = params.fromLang === 'ja' &&
    normalizeSubtitleTargetLang(params.toLang).startsWith('zh');
  const context: PageContextPayload = {
    url: pageUrl,
    domain: safeDomainFromUrl(pageUrl),
    title: params.videoTitle,
    styleGuide: japaneseToChinese
      ? SUBTITLE_ANTI_SPILLOVER_STYLE_GUIDE +
        ' The source is Japanese, including Kanji-only cues. Translate every cue into Chinese. Never return corrected Japanese. Preserve Japanese brand names only within translated Chinese prose.'
      : SUBTITLE_ANTI_SPILLOVER_STYLE_GUIDE,
  };

  const request: TranslateBatchRequest = {
    requestId: params.requestId ?? nextSubtitleRequestId(),
    scene: 'subtitle',
    providerId: params.providerId,
    fromLang: params.fromLang,
    toLang: params.toLang,
    items,
    context,
  };

  return {
    request,
    idToCueIndex,
    cueIndices,
  };
}

export function cleanTranslatedCueText(raw: string): string {
  return sanitizeSubtitleMarkup(raw);
}

/**
 * Maps `TranslateBatchResponse.items` back to `cues` **strictly by numeric `id`**.
 * Out-of-order items map to their exact `cueIndex`; missing or unknown IDs never shift neighbors.
 */
export function applySubtitleBatchResponse(
  cues: SubtitleCue[],
  response: Pick<TranslateBatchResponse, 'ok' | 'items'> | { ok?: boolean; items: readonly BatchItemOutput[] },
  idToCueIndex: ReadonlyMap<number, number>,
  targetLang = 'zh-CN',
): number[] {
  // Even failed provider batches may include finalized cache hits.
  if (!Array.isArray(response.items)) {
    return [];
  }

  const updatedIndices: number[] = [];
  const seenIds = new Set<number>();

  for (const item of response.items) {
    if (!item || typeof item.id !== 'number' || !Number.isInteger(item.id)) continue;
    if (seenIds.has(item.id)) continue;

    const targetCueIndex = idToCueIndex.get(item.id);
    if (targetCueIndex === undefined) continue;
    if (targetCueIndex < 0 || targetCueIndex >= cues.length) continue;
    // An official result may already have filled this slot while AI was in flight.
    if (cues[targetCueIndex].trans) continue;

    const cleaned = cleanTranslatedCueText(item.trans);
    if (item.partial || !isUsableSubtitleTranslation(cues[targetCueIndex].text, cleaned, targetLang)) continue;

    seenIds.add(item.id);
    cues[targetCueIndex] = {
      ...cues[targetCueIndex],
      trans: cleaned,
    };
    updatedIndices.push(targetCueIndex);
  }

  return updatedIndices;
}

/**
 * Checks whether a cue overlaps the high-priority playhead window
 * `[currentTimeMs - 2000, currentTimeMs + 35000]`.
 */
export function isCueInImmediateWindow(
  cue: Pick<SubtitleCue, 'tStartMs' | 'dDurationMs'>,
  currentTimeMs: number,
  lookbehindMs: number = SUBTITLE_IMMEDIATE_LOOKBEHIND_MS,
  lookaheadMs: number = SUBTITLE_IMMEDIATE_LOOKAHEAD_MS,
): boolean {
  const safeNow = Math.max(0, Number.isFinite(currentTimeMs) ? currentTimeMs : 0);
  const windowStart = Math.max(0, safeNow - lookbehindMs);
  const windowEnd = safeNow + lookaheadMs;
  const cueEnd = cue.tStartMs + Math.max(0, cue.dDurationMs);
  return cueEnd >= windowStart && cue.tStartMs <= windowEnd;
}

function resolveLookaheadWindowMs(raw?: number): number {
  if (raw !== undefined && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  return SUBTITLE_IMMEDIATE_LOOKAHEAD_MS;
}

function resolveRefillTriggerMs(
  rawTrigger: number | undefined,
  lookaheadMs: number,
): number {
  if (rawTrigger !== undefined && Number.isFinite(rawTrigger) && rawTrigger >= 0) {
    return Math.min(lookaheadMs, Math.round(rawTrigger));
  }
  return lookaheadMs;
}

/**
 * Plans immediate window batches `[currentTimeMs - 2s, currentTimeMs + immediateLookaheadMs]` first,
 * followed (when `preTranslate: true`) by chronological lookahead batches ahead of playhead.
 * When `refillTriggerMs < immediateLookaheadMs`, immediate batches only fire if at least one pending
 * cue starts within `currentTimeMs + refillTriggerMs` (or is already active/in lookbehind).
 */
export function planSubtitleBatches(params: {
  cues: readonly SubtitleCue[];
  currentTimeMs: number;
  preTranslate: boolean;
  limits: SubtitleBatchLimits;
  excludeCueIndices?: ReadonlySet<number>;
  immediateLookaheadMs?: number;
  refillTriggerMs?: number;
}): PlannedSubtitleBatches {
  const { cues, currentTimeMs, preTranslate, limits, excludeCueIndices } = params;
  const safeNow = Math.max(0, Number.isFinite(currentTimeMs) ? currentTimeMs : 0);
  const lookaheadMs = resolveLookaheadWindowMs(params.immediateLookaheadMs);
  const refillTriggerMs = resolveRefillTriggerMs(
    params.refillTriggerMs,
    lookaheadMs,
  );

  const immediateEntries: IndexedSubtitleCue[] = [];
  const aheadEntries: IndexedSubtitleCue[] = [];
  const behindEntries: IndexedSubtitleCue[] = [];

  for (let cueIndex = 0; cueIndex < cues.length; cueIndex += 1) {
    if (excludeCueIndices?.has(cueIndex)) continue;
    const cue = cues[cueIndex];
    if (!cue?.text?.trim() || cue.trans) continue;

    if (
      isCueInImmediateWindow(
        cue,
        safeNow,
        SUBTITLE_IMMEDIATE_LOOKBEHIND_MS,
        lookaheadMs,
      )
    ) {
      immediateEntries.push({ cueIndex, cue });
    } else if (cue.tStartMs > safeNow + lookaheadMs) {
      aheadEntries.push({ cueIndex, cue });
    } else {
      behindEntries.push({ cueIndex, cue });
    }
  }

  const hasRefillTrigger =
    immediateEntries.length > 0 &&
    (refillTriggerMs >= lookaheadMs ||
      immediateEntries.some(
        (entry) => entry.cue.tStartMs <= safeNow + refillTriggerMs,
      ));

  const immediateBatches = hasRefillTrigger
    ? partitionCuesIntoBatches(immediateEntries, limits)
    : [];
  const deferredImmediate = hasRefillTrigger ? [] : immediateEntries;
  const lookaheadBatches = preTranslate
    ? [
        ...partitionCuesIntoBatches([...deferredImmediate, ...aheadEntries], limits),
        ...partitionCuesIntoBatches(behindEntries, limits),
      ]
    : [];

  return {
    immediateBatches,
    lookaheadBatches,
  };
}

type CueDispatchStatus = 'deferred' | 'pending' | 'repair' | 'inflight' | 'done' | 'failed';

function inferJapaneseTrack(cues: readonly SubtitleCue[]): string {
  let total = 0;
  let kana = 0;
  let hiragana = false;
  for (const { text } of cues) {
    if (!text.trim()) continue;
    total++;
    if (!HAS_KANA.test(text)) continue;
    kana++;
    hiragana ||= /\p{Script=Hiragana}/u.test(text);
  }
  return hiragana && (kana >= total * 0.2 || (kana >= 3 && kana >= total * 0.15)) ? 'ja' : '';
}

/**
 * Stateful playhead-priority subtitle translation scheduler:
 * - Dispatches `[currentTimeMs - 2000, currentTimeMs + 35000]` immediately on video load or seek.
 * - Pre-translates upcoming batches sequentially (`1` in-flight lookahead at a time) when `preTranslate: true`.
 * - Immediately cancels stale in-flight requests on navigation or `cancelAll()`.
 */
export class SubtitleBatchScheduler {
  private readonly translateBatch: SubtitleBatchSchedulerOptions['translateBatch'];
  private readonly onCuesUpdated?: SubtitleBatchSchedulerOptions['onCuesUpdated'];
  private readonly onBatchError?: SubtitleBatchSchedulerOptions['onBatchError'];
  private readonly maxImmediateConcurrency: number;
  private readonly maxCueRetries: number;

  private config: SubtitleSchedulerConfig = {
    fromLang: 'auto',
    toLang: 'zh-CN',
    preTranslate: true,
    maxBatchCount: DEFAULT_SUBTITLE_BATCH_COUNT,
    maxCharsPerBatch: DEFAULT_SUBTITLE_MAX_CHARS,
  };

  private cooldownUntil = 0;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private sessionId = 0;
  private videoKey = '';
  private sourceLangHint = '';
  private cues: SubtitleCue[] = [];
  private statuses: CueDispatchStatus[] = [];
  private failureCounts: number[] = [];
  private readonly rescheduled = new Set<number>();
  private playheadMs = 0;
  private dispatchGateOpen = true;
  private abortController: AbortController = new AbortController();
  private inflightImmediate = 0;
  private inflightLookahead = 0;
  private idleResolvers: Array<() => void> = [];

  constructor(options: SubtitleBatchSchedulerOptions) {
    this.translateBatch = options.translateBatch;
    this.onCuesUpdated = options.onCuesUpdated;
    this.onBatchError = options.onBatchError;
    this.maxImmediateConcurrency = Math.max(1, options.maxImmediateConcurrency ?? 2);
    this.maxCueRetries =
      options.maxCueRetries !== undefined &&
      Number.isFinite(options.maxCueRetries) &&
      options.maxCueRetries >= 0
        ? Math.floor(options.maxCueRetries)
        : MAX_SUBTITLE_CUE_RETRIES;
  }

  public setDispatchGate(open: boolean): void {
    const nextOpen = Boolean(open);
    if (this.dispatchGateOpen === nextOpen) return;
    this.dispatchGateOpen = nextOpen;
    this.pump();
  }

  public isDispatchGateOpen(): boolean {
    return this.dispatchGateOpen;
  }

  public configure(next: Partial<SubtitleSchedulerConfig>): void {
    const prevFromLang = this.config.fromLang;
    const prevToLang = this.config.toLang;
    const prevProviderId = this.config.providerId;
    this.config = {
      ...this.config,
      ...next,
      maxBatchCount:
        toPositiveInt(next.maxBatchCount ?? this.config.maxBatchCount) ??
        DEFAULT_SUBTITLE_BATCH_COUNT,
      maxCharsPerBatch:
        toPositiveInt(next.maxCharsPerBatch ?? this.config.maxCharsPerBatch) ??
        DEFAULT_SUBTITLE_MAX_CHARS,
    };

    if (this.config.providerId !== prevProviderId) {
      this.cooldownUntil = 0;
      clearTimeout(this.wakeTimer);
      this.wakeTimer = undefined;
    }
    // A translation is only reusable for the same source, target and provider.
    if (
      this.cues.length > 0 &&
      (this.config.fromLang !== prevFromLang || this.config.toLang !== prevToLang ||
        this.config.providerId !== prevProviderId)
    ) {
      const stripped = this.cues.map(({ trans: _ignored, ...rest }) => ({ ...rest }));
      this.loadCues(this.videoKey, stripped, this.playheadMs, this.sourceLangHint);
      return;
    }

    this.pump();
  }

  public loadCues(
    videoKey: string,
    cues: readonly SubtitleCue[],
    initialTimeMs = 0,
    sourceLangHint = '',
  ): void {
    this.cancelAll();
    this.videoKey = videoKey;
    this.sourceLangHint = extractPrimaryYoutubeLang(sourceLangHint) || inferJapaneseTrack(cues);
    this.cues = cues.map((c) => this.copyCue(c));
    this.statuses = this.cues.map((c) => (c.trans ? 'done' : 'pending'));
    this.failureCounts = this.cues.map(() => 0);
    this.rescheduled.clear();
    this.playheadMs = Math.max(0, Number.isFinite(initialTimeMs) ? initialTimeMs : 0);
    this.pump();
  }

  private copyCue(cue: SubtitleCue): SubtitleCue {
    const copy = { ...cue };
    if (copy.trans && !isUsableSubtitleTranslation(copy.text, copy.trans, this.config.toLang)) {
      delete copy.trans;
    }
    return copy;
  }

  // A late official track can arrive while a batch is translating several gaps.
  // Keep that batch alive for the remaining slots and never replace completed AI.
  public fillMissingTranslations(aligned: readonly SubtitleCue[]): number {
    if (aligned.length !== this.cues.length) return 0;
    let filled = 0;
    for (let i = 0; i < aligned.length; i++) {
      const cue = this.cues[i];
      const match = aligned[i];
      if (cue.trans || !match.trans || cue.tStartMs !== match.tStartMs || cue.text !== match.text) continue;
      const trans = cleanTranslatedCueText(match.trans);
      if (!isUsableSubtitleTranslation(cue.text, trans, this.config.toLang)) continue;
      this.cues[i] = { ...cue, trans };
      this.statuses[i] = 'done';
      filled++;
    }
    return filled;
  }

  /**
   * Appends chronologically advancing HLS cues without cancelling in-flight LLM batches
   * or shifting existing cue indices (`idToCueIndex` stays valid).
   */
  public appendCues(newCues: readonly SubtitleCue[]): number {
    if (!newCues || newCues.length === 0) return 0;
    let lastStartMs =
      this.cues.length > 0 ? this.cues[this.cues.length - 1].tStartMs : 0;

    // Trim overlap on the previous tail cue if the first appended cue starts before its end
    if (this.cues.length > 0) {
      const prevIdx = this.cues.length - 1;
      const prev = this.cues[prevIdx];
      const firstNewStart = Math.max(lastStartMs, newCues[0].tStartMs);
      if (
        firstNewStart > prev.tStartMs &&
        prev.tStartMs + prev.dDurationMs > firstNewStart
      ) {
        this.cues[prevIdx] = {
          ...prev,
          dDurationMs: Math.max(100, firstNewStart - prev.tStartMs),
        };
      }
    }

    let appendedCount = 0;
    for (const raw of newCues) {
      if (!raw) continue;
      const safeStart = Math.max(lastStartMs, raw.tStartMs);
      lastStartMs = safeStart;
      const copy: SubtitleCue = {
        ...this.copyCue(raw),
        tStartMs: safeStart,
      };
      this.cues.push(copy);
      this.statuses.push(copy.trans ? 'done' : 'pending');
      this.failureCounts.push(0);
      appendedCount += 1;
    }

    if (appendedCount > 0) {
      this.pump();
    }
    return appendedCount;
  }

  /**
   * Updates an existing cue's duration in-place (e.g. when an HLS segment-boundary split cue coalesces)
   * without touching its index, translation, or in-flight status.
   */
  public updateCueDuration(cueIndex: number, dDurationMs: number): void {
    if (
      cueIndex < 0 ||
      cueIndex >= this.cues.length ||
      !Number.isFinite(dDurationMs) ||
      dDurationMs <= 0
    ) {
      return;
    }
    this.cues[cueIndex] = {
      ...this.cues[cueIndex],
      dDurationMs: Math.round(dDurationMs),
    };
  }

  public updatePlayhead(
    currentTimeMs: number,
    options?: { seek?: boolean },
  ): void {
    if (!Number.isFinite(currentTimeMs) || currentTimeMs < 0) return;
    const delta = currentTimeMs - this.playheadMs;
    const isExplicitSeek =
      Boolean(options?.seek) ||
      delta <= 0 ||
      delta >= SUBTITLE_SEEK_JUMP_THRESHOLD_MS;
    this.playheadMs = currentTimeMs;

    if (isExplicitSeek) {
      const lookaheadMs = resolveLookaheadWindowMs(
        this.config.immediateLookaheadMs,
      );
      for (let i = 0; i < this.statuses.length; i += 1) {
        const cue = this.cues[i];
        if (
          (this.statuses[i] === 'failed' || this.statuses[i] === 'deferred') &&
          cue &&
          !cue.trans &&
          (this.failureCounts[i] ?? 0) <= this.maxCueRetries &&
          isCueInImmediateWindow(
            cue,
            currentTimeMs,
            SUBTITLE_IMMEDIATE_LOOKBEHIND_MS,
            lookaheadMs,
          )
        ) {
          this.rescheduled.delete(i);
          this.statuses[i] = 'pending';
        }
      }
    }
    this.pump();
  }

  public cancelAll(): void {
    clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
    this.sessionId += 1;
    this.abortController.abort();
    this.abortController = new AbortController();
    this.inflightImmediate = 0;
    this.inflightLookahead = 0;
    for (let i = 0; i < this.statuses.length; i += 1) {
      if (this.statuses[i] === 'inflight') {
        this.statuses[i] = this.cues[i]?.trans ? 'done' : 'pending';
      } else if (
        this.statuses[i] === 'failed' &&
        !this.cues[i]?.trans &&
        (this.failureCounts[i] ?? 0) <= this.maxCueRetries
      ) {
        this.statuses[i] = 'pending';
      }
    }
    this.checkIdle();
  }

  public getCues(): readonly SubtitleCue[] {
    return this.cues;
  }

  public getVideoKey(): string {
    return this.videoKey;
  }

  public isIdle(): boolean {
    return this.inflightImmediate === 0 && this.inflightLookahead === 0;
  }

  public waitForIdle(): Promise<void> {
    this.pump();
    if (this.isIdle()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  private checkIdle(): void {
    if (!this.isIdle()) return;
    const resolvers = this.idleResolvers.splice(0);
    for (const resolve of resolvers) {
      resolve();
    }
  }

  private buildExcludedSet(): Set<number> {
    const excluded = new Set<number>();
    for (let i = 0; i < this.statuses.length; i += 1) {
      const st = this.statuses[i];
      if (st !== 'pending' && st !== 'repair') {
        excluded.add(i);
      }
    }
    return excluded;
  }

  private handleQueueExpiry(error: unknown, indices: readonly number[]): boolean {
    if ((error as TranslateBatchResponse['error'])?.code !== 'QUEUE_EXPIRED') return false;
    // No upstream failure occurred. Replan once at the current playhead, then
    // defer to a seek so a saturated provider can't cause a retry loop.
    for (const idx of indices) {
      const cue = this.cues[idx];
      if (cue.trans) {
        this.statuses[idx] = 'done';
      } else if (cue.tStartMs + cue.dDurationMs < this.playheadMs - SUBTITLE_IMMEDIATE_LOOKBEHIND_MS ||
                 this.rescheduled.has(idx)) {
        this.statuses[idx] = 'deferred';
      } else {
        this.rescheduled.add(idx);
        this.statuses[idx] = 'pending';
      }
    }
    return true;
  }

  private pauseForCooldown(error: unknown): boolean {
    const info = error as TranslateBatchResponse['error'];
    if (info?.code !== 'PROVIDER_COOLDOWN') return false;
    const now = Date.now();
    const delay = info.cooldownUntil ? info.cooldownUntil - now : info.retryAfterMs;
    this.cooldownUntil = now + Math.max(1, Math.min(300_000, delay || 90_000));
    // Restore outstanding slots without spending a repair attempt. Persist the
    // deadline across track replacement, but never wake a cancelled session.
    this.cancelAll();
    this.pump();
    return true;
  }

  private pump(): void {
    if (!this.dispatchGateOpen || this.cues.length === 0) {
      this.checkIdle();
      return;
    }

    const wait = this.cooldownUntil - Date.now();
    if (wait > 0) {
      this.wakeTimer ??= setTimeout(() => {
        this.wakeTimer = undefined;
        this.pump();
      }, wait);
      this.checkIdle();
      return;
    }

    const limits: SubtitleBatchLimits = {
      maxBatchCount: this.config.maxBatchCount,
      maxCharsPerBatch: this.config.maxCharsPerBatch,
    };

    // 1. Dispatch immediate playhead window batches at highest priority
    while (this.inflightImmediate < this.maxImmediateConcurrency) {
      const excluded = this.buildExcludedSet();
      const plan = planSubtitleBatches({
        cues: this.cues,
        currentTimeMs: this.playheadMs,
        preTranslate: false,
        limits,
        excludeCueIndices: excluded,
        immediateLookaheadMs: this.config.immediateLookaheadMs,
        refillTriggerMs: this.config.refillTriggerMs,
      });
      const nextImmediate = plan.immediateBatches[0];
      if (!nextImmediate || nextImmediate.length === 0) break;
      this.dispatchBatch(nextImmediate, 'immediate');
    }

    // 2. Only when immediate batches are clear, sequentially pre-translate 1 lookahead batch at a time
    while (
      this.config.preTranslate &&
      this.inflightImmediate === 0 &&
      this.inflightLookahead === 0
    ) {
      const excluded = this.buildExcludedSet();
      const plan = planSubtitleBatches({
        cues: this.cues,
        currentTimeMs: this.playheadMs,
        preTranslate: true,
        limits,
        excludeCueIndices: excluded,
        immediateLookaheadMs: this.config.immediateLookaheadMs,
        refillTriggerMs: this.config.refillTriggerMs,
      });
      const nextLookahead =
        plan.immediateBatches[0] ?? plan.lookaheadBatches[0];
      if (!nextLookahead?.length) break;
      this.dispatchBatch(nextLookahead, 'lookahead');
    }

    this.checkIdle();
  }

  private dispatchBatch(
    entries: IndexedSubtitleCue[],
    priority: 'immediate' | 'lookahead',
  ): void {
    const activeSession = this.sessionId;
    const signal = this.abortController.signal;

    // Retry rejected/omitted slots independently, through the normal priority
    // and concurrency gates. Never replay successful neighbors.
    const firstRetry = entries.findIndex((e) => this.statuses[e.cueIndex] === 'repair');
    if (firstRetry >= 0) entries = entries.slice(0, firstRetry || 1);
    const built = buildSubtitleBatchRequest({
      entries,
      fromLang: this.config.fromLang === 'auto' && this.sourceLangHint === 'ja'
        ? 'ja' : this.config.fromLang,
      toLang: this.config.toLang,
      providerId: this.config.providerId,
      pageUrl: this.config.pageUrl,
      videoTitle: this.config.videoTitle,
    });

    // Sanitizing may have removed some or all planned cues. Advance past them
    // before the pump replans, including when there is nothing to dispatch.
    const dispatched = new Set(built.cueIndices);
    for (const { cueIndex } of entries) {
      this.statuses[cueIndex] = dispatched.has(cueIndex) ? 'inflight' : 'done';
    }
    if (dispatched.size === 0) return;

    if (priority === 'immediate') {
      this.inflightImmediate += 1;
    } else {
      this.inflightLookahead += 1;
    }

    built.request.priority = priority === 'immediate' ? 0 : 1;
    void this.translateBatch(built.request, signal)
      .then((response) => {
        if (activeSession !== this.sessionId || signal.aborted) return;

        const updated = applySubtitleBatchResponse(
          this.cues,
          response,
          built.idToCueIndex,
          built.request.toLang,
        );
        if (!response.ok && this.handleQueueExpiry(response.error, built.cueIndices)) {
          if (updated.length) this.onCuesUpdated?.(updated, this.cues);
          return;
        }
        if (!response.ok && this.pauseForCooldown(response.error)) {
          this.onBatchError?.(response.error, built.cueIndices.filter(idx => !this.cues[idx]?.trans));
          if (updated.length) this.onCuesUpdated?.(updated, this.cues);
          return;
        }
        const updatedSet = new Set(updated);

        for (const idx of built.cueIndices) {
          if (updatedSet.has(idx) || this.cues[idx]?.trans) {
            this.failureCounts[idx] = 0;
            this.statuses[idx] = 'done';
          } else {
            this.failureCounts[idx] = (this.failureCounts[idx] ?? 0) + 1;
            // One automatic repair for invalid output. Network/provider errors
            // and further failures keep the existing bounded seek retry policy.
            const repair = response.ok || response.error?.code === 'INVALID_CODEC_OUTPUT';
            this.statuses[idx] = repair && this.maxCueRetries > 0 && this.failureCounts[idx] === 1
              ? 'repair' : 'failed';
          }
        }

        if (!response.ok) {
          this.onBatchError?.(
            response.error ?? new Error('Subtitle batch failed'),
            built.cueIndices.filter(idx => !updatedSet.has(idx)),
          );
        }
        if (updated.length > 0) {
          this.onCuesUpdated?.(updated, this.cues);
        }
      })
      .catch((err: unknown) => {
        if (activeSession !== this.sessionId || signal.aborted) return;
        if (this.handleQueueExpiry(err, built.cueIndices) || this.pauseForCooldown(err)) return;
        for (const idx of built.cueIndices) {
          if (this.cues[idx]?.trans) continue;
          this.failureCounts[idx] = (this.failureCounts[idx] ?? 0) + 1;
          this.statuses[idx] = 'failed';
        }
        this.onBatchError?.(err, built.cueIndices);
      })
      .finally(() => {
        if (activeSession !== this.sessionId) return;
        if (priority === 'immediate') {
          this.inflightImmediate = Math.max(0, this.inflightImmediate - 1);
        } else {
          this.inflightLookahead = Math.max(0, this.inflightLookahead - 1);
        }
        this.pump();
      });
  }
}
