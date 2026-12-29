import type { YoutubeRawJson3Event } from '@shared/types';
import { sanitizeSubtitleMarkup } from './shared';

export const MODERN_TRANSCRIPT_PANEL = 'PAmodern_transcript_view';
const LEGACY_PANEL = 'engagement-panel-searchable-transcript';
const MAX_SEGMENTS = 10_000;
type Data = Record<string, unknown>;
type PolymerElement = Element & { data?: unknown; __data?: { data?: unknown } };

export interface ParsedYoutubeTranscript {
  videoId: string;
  langCode: string;
  events: YoutubeRawJson3Event[];
  sourceKind: 'modern-transcript' | 'legacy-transcript';
  timingMode: 'estimated' | 'explicit';
  provisional: true;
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

export function estimateTranscriptDurationMs(
  text: string, startMs: number, nextStartMs?: number, videoDurationMs?: number,
): number {
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    if (/\s/u.test(char)) continue;
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(char)) cjk++;
    else other++;
  }
  const estimate = Math.round(650 + (cjk / 5.5 + other / 15) * 1000);
  const reading = Math.min(6500, Math.max(1400, estimate));
  const gap = nextStartMs !== undefined && nextStartMs > startMs ? nextStartMs - startMs : Infinity;
  const remaining = videoDurationMs !== undefined && videoDurationMs > startMs ? videoDurationMs - startMs : Infinity;
  return Math.max(100, Math.min(reading, gap, remaining));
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
  return sanitizeSubtitleMarkup(text.slice(0, 8192));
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
      if (invalid || examined >= MAX_SEGMENTS) return 'stop';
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
        if (++examined > MAX_SEGMENTS) return 'stop';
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
  const events = starts.map((tStartMs, i) => {
    const { texts, end } = rows.get(tStartMs)!;
    const utf8 = [...texts].join(' ');
    if (end <= tStartMs) estimated = true;
    const dDurationMs = end > tStartMs ? end - tStartMs
      : estimateTranscriptDurationMs(utf8, tStartMs, starts[i + 1], options.videoDurationMs);
    return { tStartMs, dDurationMs, segs: [{ utf8 }] };
  });
  return {
    videoId, events, langCode: langCode || options.fallbackLangCode || 'auto', provisional: true,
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
