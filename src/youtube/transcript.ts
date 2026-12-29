import type { YoutubeRawJson3Event } from '@shared/types';
import { sanitizeSubtitleMarkup, TRANSCRIPT_SCHEMA_VERSION } from './shared';

export const MODERN_TRANSCRIPT_PANEL = 'PAmodern_transcript_view';
const LEGACY_PANEL = 'engagement-panel-searchable-transcript';
const MAX_RAW_TRANSCRIPT_SEGMENTS = 10_000;
const MAX_GENERATED_TRANSCRIPT_CUES = 40_000;
type Data = Record<string, unknown>;
type PolymerElement = Element & { data?: unknown; __data?: { data?: unknown } };

export interface ParsedYoutubeTranscript {
  videoId: string;
  langCode: string;
  events: YoutubeRawJson3Event[];
  sourceKind: 'modern-transcript' | 'legacy-transcript';
  timingMode: 'estimated' | 'explicit';
  provisional: true;
  transcriptSchemaVersion: typeof TRANSCRIPT_SCHEMA_VERSION;
}

interface ParseOptions {
  expectedVideoId?: string;
  videoDurationMs?: number;
  fallbackLangCode?: string;
}

function object(value: unknown): Data | undefined {
  return value && typeof value === 'object' ? value as Data : undefined;
}

// Polymer data can be cyclic. Budget property visits (including array slots), not just depth.
function walk(root: unknown, visit: (node: Data) => 'stop' | 'skip' | void): void {
  const seen = new WeakSet<object>();
  let budget = 100_000;
  function descend(value: unknown, depth: number): void {
    const node = object(value);
    if (!node || depth > 32 || seen.has(node)) return;
    seen.add(node);
    const action = visit(node);
    if (action === 'stop') budget = 0;
    if (action) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && --budget > 0; i++) descend(node[i], depth + 1);
      return;
    }
    for (const key in node) {
      if (--budget <= 0) return;
      if (Object.hasOwn(node, key)) descend(node[key], depth + 1);
    }
  }
  descend(root, 0);
}

function decodeTranscriptParams(params: unknown): string {
  if (typeof params !== 'string' || params.length > 16_384) return '';
  try {
    return atob(decodeURIComponent(params).replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return '';
  }
}

export function transcriptParamsMatchVideo(params: unknown, videoId: string): params is string {
  return Boolean(videoId && decodeTranscriptParams(params).includes(videoId));
}

// A recycled legacy panel can outlive its video. Require evidence in the same
// data root as the segments, never just the surrounding watch element.
function ownsLegacyPanel(root: unknown, expected: string): boolean {
  if (!expected) return false;
  let verified = false;
  let conflict = false;
  let remainingTokens = 64;
  try {
    walk(root, (node) => {
      if (node.videoId !== undefined) {
        if (node.videoId !== expected) {
          conflict = true;
          return 'stop';
        }
        verified = true;
      }
      if (verified || remainingTokens <= 0) return;
      for (const token of [node.params, node.continuation]) {
        if (typeof token !== 'string' || --remainingTokens < 0) continue;
        const bytes = decodeTranscriptParams(token);
        // Continuations can wrap an inner base64 getTranscriptEndpoint.params
        // among binary protobuf fields. Inspect at most one nested layer.
        if (bytes.includes(expected) || bytes.match(/[A-Za-z0-9+/_%-]{12,}={0,2}/g)?.slice(0, 16)
          .some((inner) => transcriptParamsMatchVideo(inner, expected))) {
          verified = true;
          break;
        }
      }
    });
  } catch { return false; }
  return verified && !conflict;
}

function dataRoots(el: PolymerElement | null): unknown[] {
  const roots: unknown[] = [];
  try { roots.push(el?.data); } catch { /* Detached Polymer element. */ }
  try { roots.push(el?.__data?.data); } catch { /* Missing backing store. */ }
  return roots;
}

export function extractVerifiedModernTranscriptParams(
  win: Window, doc: Document, expectedVideoId: string,
): string {
  const watch = doc.querySelector('ytd-watch-flexy');
  const roots = watch?.getAttribute('video-id') === expectedVideoId
    ? dataRoots(doc.querySelector('ytd-video-description-transcript-section-renderer')) : [];
  roots.push(...dataRoots(watch));
  try { roots.push((win as Window & { ytInitialData?: unknown }).ytInitialData); }
  catch { /* The watch data may already be available independently. */ }
  for (const root of new Set(roots)) {
    let verified = '';
    try {
      walk(root, (node) => {
        const endpoint = object(node.showEngagementPanelEndpoint);
        if (!endpoint || (object(endpoint.identifier)?.tag !== MODERN_TRANSCRIPT_PANEL &&
          endpoint.panelIdentifier !== MODERN_TRANSCRIPT_PANEL)) return;
        const params = object(endpoint.globalConfiguration)?.params;
        if (transcriptParamsMatchVideo(params, expectedVideoId)) {
          verified = params;
          return 'stop';
        }
      });
    } catch { /* Detached Polymer getter; try the other independent roots. */ }
    if (verified) return verified;
  }
  return '';
}

export function parseTranscriptDisplayTimestamp(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const match = /^(?:(\d+):([0-5]\d)|(\d+)):([0-5]\d(?:\.\d+)?)$/.exec(raw.trim());
  if (!match) return null;
  const seconds = Number(match[1] || 0) * 3600 + Number(match[2] || match[3]) * 60 + Number(match[4]);
  const ms = Math.round(seconds * 1000);
  return Number.isSafeInteger(ms) ? ms : null;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]/u;
const SENTENCE = /[。！？!?.\n]/u;
const CLAUSE = /[、，,；;：:…—]/u;
const CLOSER = /[」』”’）)\]】》〉"']/u;
const MIN_SUB_CUE_MS = 800;
const MAX_WIDTH = 38 * 5;

function displayWidth(c: string): number {
  return CJK.test(c) || /[、。，；：！？…—「」『』（）【】]/u.test(c) ? 5 : 2;
}

// Use the same speech model for the whole row and its pieces. Only the whole
// row gets a display tail, otherwise every split would lengthen the speech.
function readingWeightMs(text: string): number {
  let ms = 0;
  for (const [part] of text.matchAll(/\p{Script=Latin}+|[。！？!?.\n]+|[、，,；;：:…—]+|./gu)) {
    if (CJK.test(part)) ms += 1000 / 5.5;
    else if (SENTENCE.test(part)) ms += 300;
    else if (CLAUSE.test(part)) ms += 150;
    else if (/\s/u.test(part)) ms += 40;
    else if (/\p{N}/u.test(part)) ms += 160;
    else if (/\p{Script=Latin}/u.test(part)) ms += Math.max(160, part.length * 1000 / 15);
    else if (!CLOSER.test(part)) ms += 70;
  }
  return Math.max(1, ms);
}

function availableSpanMs(startMs: number, nextStartMs?: number, videoDurationMs?: number): number {
  const next = nextStartMs !== undefined && nextStartMs > startMs ? nextStartMs : Infinity;
  const end = videoDurationMs !== undefined && Number.isFinite(videoDurationMs) ? videoDurationMs : Infinity;
  return Math.max(0, Math.floor(Math.min(next, end) - startMs));
}

export function estimateTranscriptDurationMs(
  text: string, startMs: number, nextStartMs?: number, videoDurationMs?: number,
): number {
  const tail = /[。！？!?.]$/u.test(text) ? 1200 : 650;
  const reading = Math.max(1400, Math.round(readingWeightMs(text) + tail));
  const available = availableSpanMs(startMs, nextStartMs, videoDurationMs);
  // Absorb rounding gaps near the next speech boundary, never a B-roll pause.
  return available <= reading + Math.min(500, reading * 0.1) ? available : reading;
}

// Plan breaks over a bounded window of at most 95 graphemes (38 full-width
// units). Looking ahead avoids stranding a short last word or interjection.
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function splitTranscriptSegmentIntoSubCues(text: string, startMs: number, spanMs: number): YoutubeRawJson3Event[] {
  if (spanMs <= 0) return [];
  const chars = Array.from(graphemes.segment(text), (s) => s.segment);
  const n = chars.length;
  const width = chars.map(displayWidth);
  const cost = new Float64Array(n + 1);
  const next = new Uint32Array(n);
  let last = '';
  const penalty = chars.map((c, i) => {
    if (!CLOSER.test(c) && c !== ' ') last = c;
    const after = chars[i + 1];
    if (!after) return 0;
    if (CLOSER.test(after) || SENTENCE.test(after) || CLAUSE.test(after) || /\s/u.test(after)) return 2000;
    if (SENTENCE.test(last) && !(c === '.' && /\d/u.test(after))) return 0;
    if (CLAUSE.test(last)) return 70;
    if (c === ' ') return 140;
    return 240;
  });
  // Minimize raggedness around 22 CJK / 55 Latin characters, preferring
  // complete sentences, then clauses, then words, then a safe hard break.
  for (let i = n - 1; i >= 0; i--) {
    cost[i] = Infinity;
    let units = 0;
    let crossed = 0;
    for (let j = i; j < n; j++) {
      units += width[j];
      if (units > MAX_WIDTH) break;
      const length = units / 5;
      const sizePenalty = length < 6 ? 3000 : length > 34 ? 150 : 0;
      const score = cost[j + 1] + penalty[j] + crossed + (length - 22) ** 2 + sizePenalty;
      if (score < cost[i]) {
        cost[i] = score;
        next[i] = j + 1;
      }
      if (penalty[j] === 0) crossed += 240;
    }
  }

  const parts: string[] = [];
  for (let i = 0; i < n; i = next[i]) {
    const part = chars.slice(i, next[i]).join('');
    if (part.trim()) parts.push(part);
  }
  // With very close timestamps, merge adjacent fragments while they still fit.
  // A malformed row with fewer milliseconds than fragments has no finer timebase.
  if (parts.length > spanMs) return [{ tStartMs: startMs, dDurationMs: spanMs, segs: [{ utf8: text }] }];
  for (let i = parts.length - 1; i > 0 && spanMs < parts.length * MIN_SUB_CUE_MS; i--) {
    const joined = parts[i - 1] + parts[i];
    if (Array.from(joined).reduce((sum, c) => sum + displayWidth(c), 0) <= MAX_WIDTH) {
      parts.splice(i - 1, 2, joined);
    }
  }
  const weights = parts.map(readingWeightMs);
  const total = weights.reduce((sum, w) => sum + w, 0);
  const minimum = Math.min(MIN_SUB_CUE_MS, Math.floor(spanMs / parts.length));
  const events: YoutubeRawJson3Event[] = [];
  let elapsed = 0;
  let cumulative = 0;
  for (let i = 0; i < parts.length; i++) {
    cumulative += weights[i];
    const remaining = parts.length - i - 1;
    const end = Math.min(spanMs - remaining * minimum,
      Math.max(elapsed + minimum, Math.round(spanMs * cumulative / total)));
    const utf8 = parts[i].trim().replace(/\n/g, ' ');
    events.push({ tStartMs: startMs + elapsed, dDurationMs: end - elapsed, segs: [{ utf8 }] });
    elapsed = end;
  }
  return events;
}

function segmentText(value: unknown): string {
  const data = object(value);
  let text = typeof data?.simpleText === 'string' ? data.simpleText : '';
  if (!text && Array.isArray(data?.runs)) {
    for (const run of data.runs.slice(0, 256)) {
      const part = object(run)?.text;
      if (typeof part === 'string') text += part;
      if (text.length >= 8192) break;
    }
  }
  return sanitizeSubtitleMarkup(text.slice(0, 8192), { preserveLineBreaks: true });
}

function watchEndpoint(source?: Data): Data | undefined {
  const command = object(object(source?.onTap)?.innertubeCommand);
  return object(command?.watchEndpoint);
}

function legacyTime(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

function parseTranscript(payload: unknown, options: ParseOptions, modern: boolean): ParsedYoutubeTranscript | null {
  let videoId = options.expectedVideoId || '';
  let langCode = '';
  let invalid = false;
  let examined = 0;
  const rows = new Map<number, { texts: Set<string>; end: number }>();
  function checkOwner(id: unknown): void {
    if (id === undefined) return;
    if (typeof id !== 'string' || !id || (videoId && id !== videoId)) invalid = true;
    else videoId = id;
  }
  function readLanguage(node?: Data): void {
    const lang = node?.languageCode ?? node?.langCode;
    if (!langCode && typeof lang === 'string' && /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i.test(lang)) langCode = lang;
  }
  function add(start: number | null, text: string, end = 0): void {
    if (start === null || !Number.isSafeInteger(start) || !text) return;
    const row = rows.get(start) ?? { texts: new Set<string>(), end: 0 };
    row.texts.add(text);
    row.end = Math.max(row.end, end);
    rows.set(start, row);
  }
  try {
    checkOwner(object(payload)?.videoId);
    walk(payload, (node) => {
      if (invalid || examined >= MAX_RAW_TRANSCRIPT_SEGMENTS) return 'stop';
      if (modern && node.panelId !== undefined && node.panelId !== MODERN_TRANSCRIPT_PANEL) return 'skip';
      readLanguage(node);
      if (!modern) {
        const segment = object(node.transcriptSegmentRenderer);
        if (!segment) return;
        examined++;
        checkOwner(segment.videoId);
        checkOwner(watchEndpoint(segment)?.videoId);
        checkOwner(object(object(segment.navigationEndpoint)?.watchEndpoint)?.videoId);
        readLanguage(segment);
        add(legacyTime(segment.startMs), segmentText(segment.snippet), legacyTime(segment.endMs) ?? 0);
        return 'skip';
      }
      const marker = object(node.macroMarkersPanelItemViewModel);
      if (!marker) return;
      if (marker.panelId !== undefined && marker.panelId !== MODERN_TRANSCRIPT_PANEL) return 'skip';
      const item = object(marker.item);
      const timeline = object(item?.timelineItemViewModel);
      const contents = timeline?.contentItems;
      if (!Array.isArray(contents)) return 'skip';
      readLanguage(marker);
      for (const content of contents) {
        if (++examined > MAX_RAW_TRANSCRIPT_SEGMENTS) return 'stop';
        const segment = object(object(content)?.transcriptSegmentViewModel);
        if (!segment) continue;
        readLanguage(segment);
        let start: number | null = null;
        for (const source of [segment, object(content), timeline, item, marker, node]) {
          const watch = watchEndpoint(source);
          checkOwner(watch?.videoId);
          const seconds = watch?.startTimeSeconds;
          if (start === null && typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
            start = Math.round(seconds * 1000);
          }
        }
        start ??= parseTranscriptDisplayTimestamp(segment.timestamp) ?? parseTranscriptDisplayTimestamp(timeline?.timestamp);
        add(start, segmentText(segment));
      }
      return 'skip';
    });
  } catch { return null; }
  if (invalid || !rows.size) return null;
  const starts = [...rows.keys()].sort((a, b) => a - b);
  let estimated = false;
  const events: YoutubeRawJson3Event[] = [];
  for (const [i, tStartMs] of starts.entries()) {
    const { texts, end } = rows.get(tStartMs)!;
    const utf8 = [...texts].join(' ');
    if (end <= tStartMs) estimated = true;
    const segmentSpeechSpanMs = end > tStartMs
      ? Math.min(end - tStartMs, availableSpanMs(tStartMs, starts[i + 1], options.videoDurationMs))
      : estimateTranscriptDurationMs(utf8, tStartMs, starts[i + 1], options.videoDurationMs);
    events.push(...splitTranscriptSegmentIntoSubCues(utf8, tStartMs, segmentSpeechSpanMs));
    if (events.length > MAX_GENERATED_TRANSCRIPT_CUES) return null;
  }
  if (!events.length) return null;
  return {
    videoId, events, langCode: langCode || options.fallbackLangCode || 'auto', provisional: true,
    transcriptSchemaVersion: TRANSCRIPT_SCHEMA_VERSION,
    sourceKind: modern ? 'modern-transcript' : 'legacy-transcript',
    timingMode: estimated ? 'estimated' : 'explicit',
  };
}

export function parseModernTranscriptPayload(payload: unknown, options: ParseOptions = {}): ParsedYoutubeTranscript | null {
  return parseTranscript(payload, options, true);
}

export function parseLegacyTranscriptPayload(payload: unknown, options: ParseOptions = {}): ParsedYoutubeTranscript | null {
  return parseTranscript(payload, options, false);
}

export function readHydratedTranscriptFromDom(
  doc: Document, expectedVideoId: string, videoDurationMs?: number,
): ParsedYoutubeTranscript | null {
  const watchId = doc.querySelector('ytd-watch-flexy')?.getAttribute('video-id');
  for (const id of [MODERN_TRANSCRIPT_PANEL, LEGACY_PANEL]) {
    const panel = doc.querySelector(`ytd-engagement-panel-section-list-renderer[target-id="${id}"]`);
    if (!panel) continue;
    const panelOwner = panel.getAttribute('video-id') || panel.closest('ytd-watch-flexy')?.getAttribute('video-id') || watchId;
    if (panelOwner && panelOwner !== expectedVideoId) continue;
    const parse = id === MODERN_TRANSCRIPT_PANEL ? parseModernTranscriptPayload : parseLegacyTranscriptPayload;
    for (const root of new Set(dataRoots(panel))) {
      if (id === LEGACY_PANEL && !ownsLegacyPanel(root, expectedVideoId)) continue;
      const result = parse(root, { videoDurationMs, expectedVideoId: id === LEGACY_PANEL ? expectedVideoId : undefined });
      if (result && (result.videoId || panelOwner) === expectedVideoId) return { ...result, videoId: expectedVideoId };
    }
  }
  return null;
}
