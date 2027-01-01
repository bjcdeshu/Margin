import { createBridgeNonce, validYoutubeMessage } from './bridge';
import { resolveLearningPlan } from './learning-plan';
import { selectOfficialTrack } from './official-track';
import { BRAND } from '@shared/brand';
import type {
  SubtitleSettings,
  YoutubeCaptionTrackRecord,
  YoutubeMainBridgeMessage,
  YoutubeNativeCaptionTheme,
  YoutubeRawJson3Event,
} from '@shared/types';
import { YoutubePipPlayer, type PipCapableVideoElement } from './pip-player';
import {
  areYoutubeNativeThemesEqual,
  extractPrimaryYoutubeLang,
  extractTimedTextTrackIdentity,
  normalizeYoutubeLangTag,
  extractYoutubeVideoId,
  hasDetachedYoutubePlayback,
  isYoutubePlaybackPath,
  isTimedTextUrl,
  isProvisionalYoutubeTrack,
  isStaleYoutubeTranscript,
  PIP_BUTTON_ID,
  readLocalYoutubeCaptionTheme,
  SUBTITLE_TOGGLE_BUTTON_ID,
  YOUTUBE_CAPTION_STORAGE_KEY,
  YOUTUBE_CONTROLS_STYLE_ID,
  type YoutubeExtendedBridgeMessage,
  type YoutubeIsolatedToMainMessage,
} from './shared';
import { normalizeYoutubeEvents, parseYoutubeTimedTextPayload } from './timeline';
import {
  extractVerifiedModernTranscriptParams,
  MODERN_TRANSCRIPT_PANEL,
  parseLegacyTranscriptPayload,
  parseModernTranscriptPayload,
  readHydratedTranscriptFromDom,
  transcriptParamsMatchVideo,
  type ParsedYoutubeTranscript,
} from './transcript';

export {
  extractPrimaryYoutubeLang,
  normalizeYoutubeLangTag,
  extractYoutubeVideoId,
  isTimedTextUrl,
  SUBTITLE_TOGGLE_BUTTON_ID,
  YOUTUBE_CONTROLS_STYLE_ID,
  type YoutubeExtendedBridgeMessage,
  type YoutubeIsolatedToMainMessage,
};

export const MAIN_CONTROLLER_KEY = '__marginYoutubeMainControllerV2__';
const MAX_STASHED_VIDEOS = 6;
const MAX_STASHED_TRACKS_PER_VIDEO = 8;
const MANUAL_CAPTION_INTERACTION_WINDOW_MS = 4_000;
const FALLBACK_RETRY_COOLDOWN_MS = 1_200;
const TIMEDTEXT_TIMEOUT_MS = 5_000;
const MAX_SIGNED_ATTEMPTS_PER_VIDEO = 3;

export type CapturedTrackRecord = YoutubeCaptionTrackRecord;
type CaptureResult = 'committed' | 'ignored-selection' | 'stashed' | 'pending' | 'invalid';
type AcquisitionStatus = 'idle' | 'loading' | 'timedtext' | 'transcript-fallback' | 'unavailable';
const PANEL_PATH = '/youtubei/v1/get_panel';
const LEGACY_PATH = '/youtubei/v1/get_transcript';

// Comparison only. Never put this serialized key on the wire.
export function buildCanonicalTimedTextKey(raw: string, origin = 'https://www.youtube.com'): string {
  try {
    const url = new URL(raw, origin);
    url.hash = '';
    url.searchParams.sort();
    return url.href;
  } catch { return ''; }
}

interface TimedTextResult {
  status: number;
  events: YoutubeRawJson3Event[];
  retryAfter?: string | null;
}

interface OfficialAttempt {
  sourceTrackUrl: string;
  targetLang: string;
  key: string;
  flight: Promise<YoutubeRawJson3Event[]>;
  revision: number;
  events?: YoutubeRawJson3Event[];
}

interface TimedTextLedger {
  attempted: Map<string, 'failed' | 'empty-signed' | 'usable' | '429' | 'timed-out'>;
  signedAttempts: Set<string>;
  reusableBase: Map<string, YoutubeRawJson3Event[]>;
  flights: Map<string, Promise<YoutubeRawJson3Event[]>>;
  cooldownUntil: number;
  needsTranscript: boolean;
  official?: OfficialAttempt;
}

function timedTextRetryDelay(header: string | null | undefined, now: number): number {
  const raw = header?.trim() ?? '';
  const delay = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now;
  if (!Number.isFinite(delay) || delay <= 0) return 20_000;
  return Math.min(300_000, Math.max(15_000, delay));
}

const MAX_CANDIDATE_URLS_PER_TRACK = 4;

const ALLOWED_YOUTUBE_TIMEDTEXT_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

export function isAllowedYoutubeTimedTextUrl(
  rawUrl: string,
  expectedVideoId?: string,
  baseOrigin = 'https://www.youtube.com',
): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl, baseOrigin);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_YOUTUBE_TIMEDTEXT_HOSTS.has(host)) {
      return false;
    }
    if (parsed.pathname !== '/api/timedtext') return false;
    if (expectedVideoId) {
      const urlVid = extractYoutubeVideoId(parsed.href);
      if (urlVid !== expectedVideoId) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function deriveBaseTimedTextUrlFromTlang(
  tlangUrl: string,
  baseOrigin = 'https://www.youtube.com',
  expectedVideoId?: string,
): string {
  try {
    const parsed = new URL(tlangUrl, baseOrigin);
    if (!parsed.searchParams.get('tlang')) return '';
    parsed.searchParams.delete('tlang');
    if (!parsed.searchParams.get('fmt')) {
      parsed.searchParams.set('fmt', 'json3');
    }
    const derived = parsed.toString();
    if (!isAllowedYoutubeTimedTextUrl(derived, expectedVideoId, baseOrigin)) {
      return '';
    }
    return derived;
  } catch {
    return '';
  }
}

function parseUsableYoutubeTimedTextEvents(
  rawBody: string,
): YoutubeRawJson3Event[] {
  if (!rawBody) return [];
  const events = parseYoutubeTimedTextPayload(rawBody);
  if (events.length === 0) return [];
  if (normalizeYoutubeEvents(events).length === 0) return [];
  return events;
}

interface YoutubePotParams {
  pot: string;
  potc?: string;
  hasFormat: boolean;
}

function extractPotParamsFromUrl(urlLike: string): YoutubePotParams | null {
  try {
    const parsed = new URL(urlLike, 'https://www.youtube.com');
    const pot = (parsed.searchParams.get('pot') ?? '').trim();
    if (!pot) return null;
    const potc = (parsed.searchParams.get('potc') ?? '').trim() || undefined;
    return { pot, hasFormat: parsed.searchParams.has('fmt'), ...(potc ? { potc } : {}) };
  } catch {
    return null;
  }
}

function extractLangFromTimedTextUrl(trackUrl: string): string {
  try {
    const parsed = new URL(trackUrl, 'https://www.youtube.com');
    return (
      parsed.searchParams.get('tlang') ||
      parsed.searchParams.get('lang') ||
      normalizeYoutubeLangTag(parsed.searchParams.get('vss_id') || parsed.searchParams.get('vssId')) ||
      'auto'
    );
  } catch {
    return 'auto';
  }
}

function extractBaseLangFromTimedTextUrl(trackUrl: string): string {
  try {
    const parsed = new URL(trackUrl, 'https://www.youtube.com');
    return parsed.searchParams.get('lang') || '';
  } catch {
    return '';
  }
}

export interface YoutubeMainController {
  start(): void;
  refresh(): void;
  destroy(): void;
  getPipPlayer(): YoutubePipPlayer;
  getCapturedTracksSnapshot(): CapturedTrackRecord[];
}

export interface YoutubeMainControllerOptions {
  hostWindow?: Window;
  hostDocument?: Document;
  initialCapturedTracks?: readonly CapturedTrackRecord[];
}

export interface YoutubeCaptionTrackMeta {
  baseUrl?: string;
  url?: string;
  candidateUrls?: string[];
  languageCode?: string;
  vssId?: string;
  vss_id?: string;
  kind?: string;
  name?: string;
  isDefault?: boolean;
  is_default?: boolean;
}

interface YoutubePlayerAudioTrackMeta {
  audioTrackId?: string;
  defaultCaptionTrackIndex?: number;
  captionTrackIndices?: number[];
  hasDefaultTrack?: boolean;
}

interface YoutubeStreamingAdaptiveFormatMeta {
  mimeType?: string;
  url?: string;
  xtags?: string;
  audioTrack?: {
    id?: string;
    displayName?: string;
    audioIsDefault?: boolean;
  };
}

interface YoutubeActiveCaptionOption {
  is_servable?: boolean;
  vss_id?: string;
  vssId?: string;
  languageCode?: string;
  language_code?: string;
  kind?: string;
}

interface YoutubeOriginalAudioContext {
  originalLang: string;
  originalPrimaryLang: string;
  defaultCaptionTrackIndex: number | null;
  serverDefaultVssId: string;
  serverDefaultLang: string;
  signedTracks: YoutubeCaptionTrackMeta[];
}

type YtPlayerElement = HTMLElement & {
  getOption?: (moduleName: string, optionName: string) => unknown;
  getAudioTrack?: () => unknown;
  getAvailableAudioTracks?: () => unknown;
  setAudioTrack?: (track: unknown) => boolean;
  getSubtitlesUserSettings?: () => unknown;
  getVideoData?: () => { video_id?: string };
  getPlayerResponse?: () => YoutubePlayerResponseShape;
};

interface YoutubePlayerResponseShape {
  videoDetails?: { videoId?: string };
  streamingData?: {
    adaptiveFormats?: YoutubeStreamingAdaptiveFormatMeta[];
  };
  captions?: {
    playerCaptionsTracklistRenderer?: {
      defaultAudioTrackIndex?: number;
      audioTracks?: YoutubePlayerAudioTrackMeta[];
      captionTracks?: YoutubeCaptionTrackMeta[];
    };
  };
}

function extractAudioTrackDescriptor(
  trackObj: unknown,
  videoId: string,
): {
  rawId: string;
  id: string;
  name: string;
  isDefault: boolean;
  isAutoDubbed: boolean;
  isOriginalHint: boolean;
  captionTracks: YoutubeCaptionTrackMeta[];
} | null {
  if (!trackObj || typeof trackObj !== 'object') return null;
  const rec = trackObj as Record<string, unknown>;
  let id = '';
  let name = '';
  let isDefault = false;
  let isAutoDubbed = false;
  let isOriginalHint = false;

  const candidates: Array<Record<string, unknown>> = [rec];
  for (const val of Object.values(rec)) {
    if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      ('isAutoDubbed' in val ||
        'isDefault' in val ||
        ('name' in val && 'id' in val))
    ) {
      candidates.push(val as Record<string, unknown>);
    }
  }

  for (const obj of candidates) {
    if (typeof obj.isAutoDubbed === 'boolean') {
      isAutoDubbed = obj.isAutoDubbed;
    }
    if (typeof obj.isDefault === 'boolean' && obj.isDefault) {
      isDefault = true;
    }
    if (typeof obj.name === 'string' && obj.name.trim() && !name) {
      name = obj.name.trim();
    }
    if (typeof obj.displayName === 'string' && obj.displayName.trim() && !name) {
      name = obj.displayName.trim();
    }
    if (typeof obj.id === 'string' && obj.id.trim()) {
      const rawId = obj.id.trim();
      if (
        !rawId.includes(';') &&
        /^[a-z]{2,3}(?:[-_][a-z0-9]+)*(?:\.\d+)?$/i.test(rawId)
      ) {
        id = rawId;
      }
    }
  }

  if (typeof rec.id === 'string' && rec.id.includes(';')) {
    const b64 = rec.id
      .slice(rec.id.indexOf(';') + 1)
      .replace(/-/g, '+')
      .replace(/_/g, '/');
    try {
      const decoded = typeof atob === 'function' ? atob(b64) : '';
      if (decoded.includes('dubbed-auto')) {
        isAutoDubbed = true;
      }
      if (decoded.includes('original') && !decoded.includes('dubbed-auto')) {
        isOriginalHint = true;
      }
      if (!id) {
        const langMatch = /lang[^a-zA-Z]*([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)/.exec(
          decoded,
        );
        if (langMatch?.[1]) {
          id = langMatch[1];
        }
      }
    } catch {
      // Ignore malformed base64 in audioTrack id
    }
  }

  if (!isAutoDubbed && /\boriginal\b|原声|原音|オリジナル|원본/i.test(name)) {
    isOriginalHint = true;
  }

  const rawCaptionTracks = Array.isArray(rec.captionTracks)
    ? rec.captionTracks
    : [];
  const captionTracks: YoutubeCaptionTrackMeta[] = [];
  for (const ct of rawCaptionTracks) {
    if (!ct || typeof ct !== 'object') continue;
    const ctRec = ct as Record<string, unknown>;
    const rawUrl =
      (typeof ctRec.url === 'string' && ctRec.url) ||
      (typeof ctRec.baseUrl === 'string' && ctRec.baseUrl) ||
      '';
    if (!rawUrl || !isAllowedYoutubeTimedTextUrl(rawUrl, videoId || undefined)) {
      continue;
    }
    captionTracks.push({
      baseUrl: rawUrl,
      url: rawUrl,
      candidateUrls: [rawUrl],
      languageCode:
        typeof ctRec.languageCode === 'string' ? ctRec.languageCode : undefined,
      vssId:
        (typeof ctRec.vssId === 'string' && ctRec.vssId) ||
        (typeof ctRec.vss_id === 'string' && ctRec.vss_id) ||
        undefined,
      kind: typeof ctRec.kind === 'string' ? ctRec.kind : undefined,
      name: typeof ctRec.name === 'string' ? ctRec.name : undefined,
      isDefault:
        typeof ctRec.isDefault === 'boolean' ? ctRec.isDefault : undefined,
    });
  }

  const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
  return { rawId, id, name, isDefault, isAutoDubbed, isOriginalHint, captionTracks };
}

function getCaptionTrackIdentityKey(t: YoutubeCaptionTrackMeta): string {
  const url = t.baseUrl ?? t.url ?? '';
  let urlVss = '';
  let urlLang = '';
  let urlKind = '';
  try {
    const parsed = new URL(url, 'https://www.youtube.com');
    urlVss =
      parsed.searchParams.get('vss_id') ??
      parsed.searchParams.get('vssId') ??
      '';
    urlLang = parsed.searchParams.get('lang') ?? '';
    urlKind = parsed.searchParams.get('kind') ?? '';
  } catch {
    // Ignore URL parse errors
  }
  const vss = String(t.vssId ?? t.vss_id ?? urlVss).trim().toLowerCase();
  if (vss) return `vss:${vss}`;
  const lang = normalizeYoutubeLangTag(t.languageCode ?? urlLang);
  const kind = String(t.kind ?? urlKind).trim().toLowerCase();
  return `lk:${lang}|${kind}`;
}

function collectDistinctTrackUrls(
  urls: readonly (string | undefined)[],
): string[] {
  const out: string[] = [];
  for (const raw of urls) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || out.includes(trimmed)) continue;
    out.push(trimmed);
    if (out.length >= MAX_CANDIDATE_URLS_PER_TRACK) break;
  }
  return out;
}

function getCaptionTrackFallbackMatchKey(t: YoutubeCaptionTrackMeta): string {
  const url = t.baseUrl ?? t.url ?? '';
  let urlVss = '';
  let urlLang = '';
  let urlKind = '';
  let urlName = '';
  try {
    const parsed = new URL(url, 'https://www.youtube.com');
    urlVss =
      parsed.searchParams.get('vss_id') ??
      parsed.searchParams.get('vssId') ??
      '';
    urlLang = parsed.searchParams.get('lang') ?? '';
    urlKind = parsed.searchParams.get('kind') ?? '';
    urlName = parsed.searchParams.get('name') ?? '';
  } catch {
    // Ignore URL parse errors
  }
  const vss = String(t.vssId ?? t.vss_id ?? urlVss).trim().toLowerCase();
  const lang = normalizeYoutubeLangTag(t.languageCode ?? urlLang ?? vss);
  const rawKind = String(t.kind ?? urlKind).trim().toLowerCase();
  const isAsr = rawKind === 'asr' || vss.startsWith('a.');
  const name = String(t.name ?? urlName).trim();
  if (!lang) return '';
  return `${lang}|${isAsr ? 'asr' : 'manual'}|${name}`;
}

function mergePlayerCaptionTracks(
  playerRespTracks: readonly YoutubeCaptionTrackMeta[],
  signedTracks: readonly YoutubeCaptionTrackMeta[],
): YoutubeCaptionTrackMeta[] {
  const signedEntries: Array<{
    track: YoutubeCaptionTrackMeta;
    key: string;
    fallbackKey: string;
    hasVss: boolean;
  }> = [];
  const signedByKey = new Map<string, YoutubeCaptionTrackMeta>();
  for (const st of signedTracks) {
    const rawUrl = st.baseUrl ?? st.url ?? '';
    if (!rawUrl) continue;
    const key = getCaptionTrackIdentityKey(st);
    const existing = signedByKey.get(key);
    if (!existing) {
      signedByKey.set(key, {
        ...st,
        candidateUrls: collectDistinctTrackUrls([rawUrl, ...(st.candidateUrls ?? [])]),
      });
    } else {
      const existingUrl = existing.baseUrl ?? existing.url ?? '';
      const preferIncoming = Boolean(
        extractPotParamsFromUrl(rawUrl) && !extractPotParamsFromUrl(existingUrl),
      );
      const nextPrimary = preferIncoming ? rawUrl : existingUrl;
      const mergedUrls = collectDistinctTrackUrls(
        preferIncoming
          ? [rawUrl, ...(st.candidateUrls ?? []), existingUrl, ...(existing.candidateUrls ?? [])]
          : [existingUrl, ...(existing.candidateUrls ?? []), rawUrl, ...(st.candidateUrls ?? [])],
      );
      signedByKey.set(key, {
        ...existing,
        baseUrl: nextPrimary,
        url: nextPrimary,
        candidateUrls: mergedUrls,
      });
    }
  }

  for (const [key, track] of signedByKey.entries()) {
    signedEntries.push({
      track,
      key,
      fallbackKey: getCaptionTrackFallbackMatchKey(track),
      hasVss: key.startsWith('vss:'),
    });
  }

  // Count fallback-key occurrences on playerRespTracks so fallback matching only runs when unambiguous
  const respFallbackCounts = new Map<string, number>();
  for (const t of playerRespTracks) {
    const fk = getCaptionTrackFallbackMatchKey(t);
    if (fk) {
      respFallbackCounts.set(fk, (respFallbackCounts.get(fk) ?? 0) + 1);
    }
  }

  const usedSignedKeys = new Set<string>();
  const merged: YoutubeCaptionTrackMeta[] = playerRespTracks.map((t) => {
    const key = getCaptionTrackIdentityKey(t);
    const respHasVss = key.startsWith('vss:');
    const respFk = getCaptionTrackFallbackMatchKey(t);

    let matchedSigned: YoutubeCaptionTrackMeta | undefined = signedByKey.get(key);
    let matchedSignedKey = matchedSigned ? key : '';

    // When one side omits VSS ID, match unambiguously on `lang|kind|name`
    if (!matchedSigned && respFk && respFallbackCounts.get(respFk) === 1) {
      const candidates = signedEntries.filter(
        (entry) =>
          !usedSignedKeys.has(entry.key) &&
          entry.fallbackKey === respFk &&
          (!respHasVss || !entry.hasVss),
      );
      if (candidates.length === 1) {
        matchedSigned = candidates[0].track;
        matchedSignedKey = candidates[0].key;
      }
    }

    const existingUrl = t.baseUrl ?? t.url ?? '';
    if (!matchedSigned) {
      return {
        ...t,
        candidateUrls: collectDistinctTrackUrls([existingUrl, ...(t.candidateUrls ?? [])]),
      };
    }
    usedSignedKeys.add(matchedSignedKey);
    const signedUrl = matchedSigned.baseUrl ?? matchedSigned.url ?? '';
    // Prefer live `getAudioTrack()` signed URLs first (freshest runtime `pot=`), while keeping
    // distinct `playerResponse` URLs as bounded fallback candidates in case one fails.
    const signedHasPot = Boolean(extractPotParamsFromUrl(signedUrl));
    const existingHasPot = Boolean(extractPotParamsFromUrl(existingUrl));
    const preferSigned = Boolean(
      signedUrl && (!existingUrl || signedHasPot || !existingHasPot),
    );
    const orderedCandidates = collectDistinctTrackUrls(
      preferSigned
        ? [
            signedUrl,
            ...(matchedSigned.candidateUrls ?? []),
            existingUrl,
            ...(t.candidateUrls ?? []),
          ]
        : [
            existingUrl,
            ...(t.candidateUrls ?? []),
            signedUrl,
            ...(matchedSigned.candidateUrls ?? []),
          ],
    );
    const primaryUrl = orderedCandidates[0] ?? (preferSigned ? signedUrl : existingUrl);
    return {
      ...t,
      baseUrl: primaryUrl,
      url: primaryUrl,
      candidateUrls: orderedCandidates,
    };
  });

  for (const [key, signed] of signedByKey.entries()) {
    if (!usedSignedKeys.has(key)) {
      merged.push(signed);
    }
  }
  return merged;
}

export function createYoutubeMainController(
  options: YoutubeMainControllerOptions = {},
): YoutubeMainController {
  const win = options.hostWindow ?? window;
  let bridgeNonce = createBridgeNonce();
  const doc = options.hostDocument ?? document;
  const rawOriginalFetch = win.fetch;
  const originalFetchRef: typeof fetch | undefined =
    typeof rawOriginalFetch === 'function'
      ? (input: RequestInfo | URL, init?: RequestInit) =>
          rawOriginalFetch.call(win, input, init)
      : undefined;

  let subtitlesEnabled = true;
  let subtitleSettings: (SubtitleSettings & { targetLang?: string }) | undefined;
  let audioProbesStarted = false;
  let audioHandedOff = false;
  let observedAudioId = '';
  let retainedSignedTracks: YoutubeCaptionTrackMeta[] = [];
  let activeIsolatedInstanceId = '';
  let isolatedInvalidated = false;
  let currentVideoId = '';
  let scanPending = false;
  let destroyed = false;
  let autoFetchAttemptedForVideo = '';
  let unsignedHydrationRetryScheduledForVideo = '';
  let fallbackInFlightForVideo = '';
  let fallbackInFlightToken = 0;
  let fallbackCooldownUntil = 0;
  let deferredRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let deferredRetryGeneration = -1;
  let deferredRetryAllowsUnsigned = false;
  let latestSourceTrackUrl = '';
  let playbackGeneration = 0;
  let selectionRevision = 0;
  let manualOverrideForVideo = '';
  let manualSelectedCaptionOpt: YoutubeActiveCaptionOption | null = null;
  let lockedOriginalPrimaryLangForVideo = '';
  let lastCaptionMenuInteractionAt = 0;
  let captionSigBeforeMenuClick = '';
  let lastKnownActiveCaptionSig = '';
  let originalTrackCorrectionTriedForVideo = '';

  let acquisitionStatus: AcquisitionStatus = 'idle';
  let transcriptAttemptedForVideo = '';
  let transcriptRecheckScheduled = false;
  let transcriptRecheck: ReturnType<typeof setTimeout> | null = null;
  let transcriptController: AbortController | null = null;
  const ledgers = new Map<string, TimedTextLedger>();
  const canonicalKey = (url: string) => buildCanonicalTimedTextKey(url, win.location.origin);
  const latestPotByVideoId = new Map<string, YoutubePotParams>();
  const capturedTracksByUrl = new Map<string, CapturedTrackRecord>();
  const stashedTracksByVideoId = new Map<
    string,
    Map<string, CapturedTrackRecord>
  >();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const cleanupFns: Array<() => void> = [];
  let boundVideo: HTMLVideoElement | null = null;
  let detachVideoListeners: (() => void) | null = null;
  let playerObserver: MutationObserver | null = null;
  let lastBroadcastedTheme: YoutubeNativeCaptionTheme | null = null;
  let pendingThemeTimer: ReturnType<typeof setTimeout> | null = null;

  const pipPlayer = new YoutubePipPlayer({
    hostWindow: win,
    hostDocument: doc,
    onActiveChange: () => {
      syncPlayerButtons();
    },
  });

  function postBridgeMessage(msg: YoutubeExtendedBridgeMessage): void {
    try {
      win.postMessage({ ...msg, nonce: bridgeNonce }, win.location.origin);
    } catch {
      // Ignore detached window postMessage errors
    }
  }

  function isPlaybackPage(): boolean {
    return isYoutubePlaybackPath(win.location?.pathname ?? '');
  }

  function pageVideoId(): string {
    if (isPlaybackPage()) return resolveActiveYoutubeVideoId();
    if (!currentVideoId) return '';
    // A pending open is still cancellable. Only retain an established PiP.
    return (pipPlayer.getVideoMode() && pipPlayer.isActive()) || hasDetachedYoutubePlayback(win, doc)
      ? currentVideoId : '';
  }

  function hasTranslatedTrackParam(trackUrl: string): boolean {
    try {
      const parsed = new URL(trackUrl, 'https://www.youtube.com');
      return Boolean(parsed.searchParams.get('tlang'));
    } catch {
      return false;
    }
  }

  function resolveActiveYoutubeVideoId(): string {
    const urlVid = extractYoutubeVideoId(win.location?.href ?? '');
    if (urlVid) return urlVid;
    const moviePlayer = doc.getElementById('movie_player') as
      | (HTMLElement & {
          getVideoData?: () => { video_id?: string };
          getPlayerResponse?: () => { videoDetails?: { videoId?: string } };
        })
      | null;
    try {
      const dataVid = moviePlayer?.getVideoData?.()?.video_id;
      if (typeof dataVid === 'string' && dataVid) return dataVid;
      const respVid = moviePlayer?.getPlayerResponse?.()?.videoDetails?.videoId;
      if (typeof respVid === 'string' && respVid) return respVid;
    } catch {
      // Ignore player API inspection errors
    }
    return currentVideoId;
  }

  function scheduleTrackedTimeout(fn: () => void, delayMs: number): void {
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      if (!destroyed) {
        fn();
      }
    }, delayMs);
    pendingTimers.add(timer);
  }

  function stashCapturedTrack(record: CapturedTrackRecord): void {
    let perVideo = stashedTracksByVideoId.get(record.videoId);
    if (perVideo) {
      stashedTracksByVideoId.delete(record.videoId);
    } else {
      if (stashedTracksByVideoId.size >= MAX_STASHED_VIDEOS) {
        const oldestVid = stashedTracksByVideoId.keys().next().value;
        if (oldestVid !== undefined) {
          stashedTracksByVideoId.delete(oldestVid);
        }
      }
      perVideo = new Map<string, CapturedTrackRecord>();
    }
    if (perVideo.has(record.trackUrl)) {
      perVideo.delete(record.trackUrl);
    } else if (perVideo.size >= MAX_STASHED_TRACKS_PER_VIDEO) {
      const oldestUrl = perVideo.keys().next().value;
      if (oldestUrl !== undefined) {
        perVideo.delete(oldestUrl);
      }
    }
    perVideo.set(record.trackUrl, record);
    stashedTracksByVideoId.set(record.videoId, perVideo);
  }

  function replayCapturedTracksForVideo(videoId: string): void {
    const videoRecords = Array.from(capturedTracksByUrl.values()).filter(
      (record) => !videoId || record.videoId === videoId,
    );
    if (videoRecords.length === 0) return;

    const baseRecords = videoRecords.filter(
      (record) => !hasTranslatedTrackParam(record.trackUrl),
    );
    const translatedRecords = videoRecords.filter((record) =>
      hasTranslatedTrackParam(record.trackUrl),
    );
    const activeBaseRecord =
      (latestSourceTrackUrl
        ? baseRecords.find((record) => record.trackUrl === latestSourceTrackUrl)
        : undefined) ?? baseRecords[baseRecords.length - 1];
    const matchingRecords = [
      ...(activeBaseRecord ? [activeBaseRecord] : []),
      ...translatedRecords,
    ];
    for (const record of matchingRecords) {
      broadcastCapture(record);
    }
  }

  function clearDeferredRetryTimer(): void {
    if (deferredRetryTimer !== null) {
      clearTimeout(deferredRetryTimer);
      deferredRetryTimer = null;
    }
    deferredRetryGeneration = -1;
    deferredRetryAllowsUnsigned = false;
  }

  function scheduleDeferredInitialRetry(
    videoId: string,
    delayMs: number,
    retryOpts: { allowRetryNewUrls?: boolean; onlySignedPot?: boolean } = {
      allowRetryNewUrls: true,
    },
  ): void {
    if (destroyed || !subtitlesEnabled || !videoId) return;
    const wantsAllowUnsigned = Boolean(retryOpts.allowRetryNewUrls);
    if (
      deferredRetryTimer !== null &&
      deferredRetryGeneration === playbackGeneration &&
      (!wantsAllowUnsigned || deferredRetryAllowsUnsigned)
    ) {
      return;
    }
    clearDeferredRetryTimer();
    const targetGen = playbackGeneration;
    deferredRetryGeneration = targetGen;
    deferredRetryAllowsUnsigned = wantsAllowUnsigned;
    deferredRetryTimer = setTimeout(() => {
      deferredRetryTimer = null;
      deferredRetryGeneration = -1;
      deferredRetryAllowsUnsigned = false;
      if (
        destroyed ||
        targetGen !== playbackGeneration ||
        currentVideoId !== videoId ||
        !subtitlesEnabled ||
        hasCapturedBaseTrackForVideo(videoId)
      ) {
        return;
      }
      tryFetchInitialCaptionTrackIfMissing(videoId, retryOpts);
    }, Math.max(20, delayMs));
  }

  function promoteStashedTracksForVideo(
    videoId: string,
    broadcast = true,
  ): boolean {
    if (!videoId) return false;
    const stashed = stashedTracksByVideoId.get(videoId);
    if (!stashed || stashed.size === 0) return false;
    stashedTracksByVideoId.delete(videoId);

    for (const [key, existing] of capturedTracksByUrl.entries()) {
      if (existing.videoId !== videoId) {
        capturedTracksByUrl.delete(key);
      }
    }

    // Always route promoted SPA captures through selection & `tlang` base recovery once this playback
    // generation is active; `broadcast` controls only direct bridge message delivery.
    const promotedRecords = Array.from(stashed.values());
    const realBase = promotedRecords.filter(
      (record) => !isProvisionalYoutubeTrack(record) && !hasTranslatedTrackParam(record.trackUrl),
    );
    const transcripts = promotedRecords.filter(isProvisionalYoutubeTrack).map(resolveTranscriptRecord);
    const original = transcripts.find((r) => r.originalPrimaryLang &&
      r.originalPrimaryLang === extractPrimaryYoutubeLang(r.langCode));
    const hasOriginalReal = original && realBase.some((r) => r.manualSelection ||
      extractPrimaryYoutubeLang(r.langCode) === original.originalPrimaryLang);
    const basePromoted = original && !hasOriginalReal ? [original, ...realBase]
      : realBase.length ? realBase : transcripts;
    const tlangPromoted = promotedRecords.filter((record) =>
      hasTranslatedTrackParam(record.trackUrl),
    );
    for (const record of [...basePromoted, ...tlangPromoted]) {
      ingestActiveVideoRecord(record, {
        fromInternalFallback: false,
        suppressDirectBroadcast: !broadcast,
      });
    }
    return true;
  }

  if (options.initialCapturedTracks) {
    const initialActiveVid = extractYoutubeVideoId(win.location?.href ?? '');
    for (const rec of options.initialCapturedTracks) {
      if (!rec || !rec.trackUrl || !rec.videoId || !Array.isArray(rec.events)) {
        continue;
      }
      // Old panel rows have already lost their speech spans. Recover from
      // the panel on activation, even if timedtext metadata has disappeared.
      if (isStaleYoutubeTranscript(rec)) {
        ledgerFor(rec.videoId).needsTranscript = true;
        continue;
      }
      const cloned: CapturedTrackRecord = {
        ...rec,
        langCode: rec.langCode || extractLangFromTimedTextUrl(rec.trackUrl),
        trackUrl: rec.trackUrl,
        events: rec.events.map((ev: YoutubeRawJson3Event) => ({ ...ev })),
      };
      // A pending request belongs only to the controller that started it.
      delete cloned.officialTarget;
      if (!initialActiveVid || cloned.videoId === initialActiveVid) {
        if (isProvisionalYoutubeTrack(cloned) && hasCapturedBaseTrackForVideo(cloned.videoId)) continue;
        capturedTracksByUrl.delete(cloned.trackUrl);
        capturedTracksByUrl.set(cloned.trackUrl, cloned);
        if (!hasTranslatedTrackParam(cloned.trackUrl)) {
          latestSourceTrackUrl = cloned.trackUrl;
        }
      } else {
        stashCapturedTrack(cloned);
      }
    }
  }

  function syncActiveVideoId(
    nextVideoId: string,
    syncOptions: { broadcastPromoted?: boolean } = {},
  ): void {
    if (nextVideoId !== currentVideoId) {
      playbackGeneration += 1;
      selectionRevision += 1;
      clearDeferredRetryTimer();
      cancelTranscriptRecovery();
      ledgers.delete(currentVideoId);
      transcriptAttemptedForVideo = '';
      transcriptRecheckScheduled = false;
      currentVideoId = nextVideoId;
      audioProbesStarted = false;
      audioHandedOff = false;
      observedAudioId = '';
      retainedSignedTracks = [];
      autoFetchAttemptedForVideo = '';
      unsignedHydrationRetryScheduledForVideo = '';
      fallbackInFlightForVideo = '';
      fallbackCooldownUntil = 0;
      latestSourceTrackUrl = '';
      manualOverrideForVideo = '';
      manualSelectedCaptionOpt = null;
      lockedOriginalPrimaryLangForVideo = '';
      lastCaptionMenuInteractionAt = 0;
      captionSigBeforeMenuClick = '';
      lastKnownActiveCaptionSig = '';
      originalTrackCorrectionTriedForVideo = '';
      acquisitionStatus = 'idle';
      for (const [key, existing] of capturedTracksByUrl.entries()) {
        if (existing.videoId !== nextVideoId) {
          capturedTracksByUrl.delete(key);
        }
      }
      for (const existing of capturedTracksByUrl.values()) {
        if (
          existing.videoId === nextVideoId &&
          !hasTranslatedTrackParam(existing.trackUrl)
        ) {
          latestSourceTrackUrl = existing.trackUrl;
          acquisitionStatus = isProvisionalYoutubeTrack(existing) ? 'transcript-fallback' : 'timedtext';
          if (existing.originalPrimaryLang === extractPrimaryYoutubeLang(existing.langCode)) {
            lockedOriginalPrimaryLangForVideo = existing.originalPrimaryLang;
          }
        }
      }
      syncPlayerButtons();
      pipPlayer.clearCueImmediately();
      startAudioProbes();
    }
    promoteStashedTracksForVideo(
      nextVideoId,
      syncOptions.broadcastPromoted ?? true,
    );
  }

  function rememberPotForVideo(videoId: string, urlLike: string): void {
    if (!videoId || !urlLike) return;
    const pageOrigin = win.location?.origin || 'https://www.youtube.com';
    if (!isAllowedYoutubeTimedTextUrl(urlLike, videoId, pageOrigin)) return;
    const potParams = extractPotParamsFromUrl(urlLike);
    if (!potParams) return;
    if (latestPotByVideoId.has(videoId)) {
      latestPotByVideoId.delete(videoId);
    } else if (latestPotByVideoId.size >= MAX_STASHED_VIDEOS) {
      const oldest = latestPotByVideoId.keys().next().value;
      if (oldest !== undefined) {
        latestPotByVideoId.delete(oldest);
      }
    }
    latestPotByVideoId.set(videoId, potParams);
  }

  function attachPotToTrackUrl(
    rawTrackUrl: string,
    videoId: string,
    overridePot?: YoutubePotParams | null,
  ): string {
    const pageOrigin = win.location?.origin || 'https://www.youtube.com';
    if (!isAllowedYoutubeTimedTextUrl(rawTrackUrl, videoId, pageOrigin)) {
      return '';
    }
    const urlObj = new URL(rawTrackUrl, pageOrigin);
    if (urlObj.searchParams.get('pot')) return rawTrackUrl;
    const potParams = overridePot ?? latestPotByVideoId.get(videoId);
    // Do not manufacture a second fmt=json3 variant of a format-less live URL.
    if ((!potParams || potParams.hasFormat) && !urlObj.searchParams.get('fmt')) {
      urlObj.searchParams.set('fmt', 'json3');
    }
    if (potParams?.pot) {
      urlObj.searchParams.set('pot', potParams.pot);
      if (potParams.potc && !urlObj.searchParams.get('potc')) {
        urlObj.searchParams.set('potc', potParams.potc);
      }
    }
    const finalUrl = urlObj.toString();
    return isAllowedYoutubeTimedTextUrl(finalUrl, videoId, pageOrigin)
      ? finalUrl
      : '';
  }

  function isResponseSafeForVideo(res: Response, videoId: string): boolean {
    if (!res || !res.ok) return false;
    if (res.url) {
      const pageOrigin = win.location?.origin || 'https://www.youtube.com';
      if (!isAllowedYoutubeTimedTextUrl(res.url, videoId, pageOrigin)) {
        return false;
      }
    }
    return true;
  }

  function hasCapturedBaseTrackForVideo(videoId: string): boolean {
    if (!videoId) return false;
    for (const rec of capturedTracksByUrl.values()) {
      if (rec.videoId === videoId && !isProvisionalYoutubeTrack(rec) && !hasTranslatedTrackParam(rec.trackUrl)) {
        return true;
      }
    }
    return false;
  }

  function getActiveCaptionOptionFromPlayer(
    moviePlayer: YtPlayerElement | null,
  ): YoutubeActiveCaptionOption | null {
    try {
      const rawOpt = moviePlayer?.getOption?.('captions', 'track');
      if (rawOpt && typeof rawOpt === 'object') {
        return rawOpt as YoutubeActiveCaptionOption;
      }
    } catch {
      // Ignore player option read failures
    }
    return null;
  }

  function getCaptionOptionSignature(
    opt: YoutubeActiveCaptionOption | null,
  ): string {
    if (!opt) return '';
    const vss = String(opt.vss_id ?? opt.vssId ?? '').trim().toLowerCase();
    const lang = normalizeYoutubeLangTag(opt.languageCode ?? opt.language_code);
    const kind = String(opt.kind ?? '').trim().toLowerCase();
    if (!vss && !lang) return '';
    return `${vss}|${lang}|${kind}`;
  }

  function doesTrackUrlMatchCaptionOption(
    trackUrl: string,
    opt: YoutubeActiveCaptionOption | null,
  ): boolean {
    if (!trackUrl || !opt) return false;
    let urlVss = '';
    let urlLang = '';
    let urlKind = '';
    let urlName = '';
    try {
      const parsed = new URL(trackUrl, 'https://www.youtube.com');
      urlVss = (
        parsed.searchParams.get('vss_id') ??
        parsed.searchParams.get('vssId') ??
        ''
      )
        .trim()
        .toLowerCase();
      urlLang = normalizeYoutubeLangTag(parsed.searchParams.get('lang'));
      urlKind = (parsed.searchParams.get('kind') ?? '').trim().toLowerCase();
      urlName = (parsed.searchParams.get('name') ?? '').trim();
    } catch {
      return false;
    }

    const optVss = String(opt.vss_id ?? opt.vssId ?? '').trim().toLowerCase();
    const optLang = normalizeYoutubeLangTag(
      opt.languageCode ?? opt.language_code ?? optVss,
    );
    const optKind = String(opt.kind ?? '').trim().toLowerCase();
    const optIsAsr = optKind === 'asr' || optVss.startsWith('a.');
    const urlIsAsr = urlKind === 'asr' || urlVss.startsWith('a.');

    if (optVss && urlVss) {
      return optVss === urlVss;
    }
    if (optIsAsr !== urlIsAsr) {
      return false;
    }
    if (optLang && urlLang && optLang !== urlLang) {
      return false;
    }
    if (!optLang && !optVss) return false;
    const optName = String(
      (opt as { name?: string }).name ?? '',
    ).trim();
    if (optName && urlName && optName !== urlName) {
      return false;
    }
    return Boolean(optLang && urlLang && optLang === urlLang);
  }

  function getPlayerResponseForVideo(
    moviePlayer: YtPlayerElement | null,
    videoId: string,
  ): YoutubePlayerResponseShape | null {
    let playerResp: YoutubePlayerResponseShape | undefined;
    try {
      playerResp =
        moviePlayer?.getPlayerResponse?.() ??
        (
          win as Window & {
            ytInitialPlayerResponse?: YoutubePlayerResponseShape;
          }
        ).ytInitialPlayerResponse;
    } catch {
      playerResp = undefined;
    }
    if (!playerResp) return null;
    if (
      videoId &&
      playerResp.videoDetails?.videoId &&
      playerResp.videoDetails.videoId !== videoId
    ) {
      return null;
    }
    return playerResp;
  }

  // Audio selection has no change event. Compare opaque player IDs, since two
  // distinct renditions can expose the same nested language ID.
  function observeAudioId(id: string): void {
    if (!id) return;
    if (observedAudioId && observedAudioId !== id) audioHandedOff = true;
    observedAudioId = id;
  }

  // A synchronous switch can discard the only signed rendition URLs. Keep
  // bounded fallbacks behind fresh player metadata, even when CC is off.
  function retainAudioCaptions(videoId: string, captions: YoutubeCaptionTrackMeta[]): void {
    const signed = new Map<string, YoutubeCaptionTrackMeta>();
    for (const track of captions) {
      if (!track.url || !extractPotParamsFromUrl(track.url)) continue;
      // Active URLs precede alternatives and retained URLs from older reads.
      if (!signed.size) rememberPotForVideo(videoId, track.url);
      signed.set(track.url, track);
      if (signed.size === MAX_STASHED_TRACKS_PER_VIDEO) break;
    }
    for (const track of retainedSignedTracks) {
      if (signed.size === MAX_STASHED_TRACKS_PER_VIDEO) break;
      if (track.url && !signed.has(track.url)) signed.set(track.url, track);
    }
    retainedSignedTracks = [...signed.values()];
  }

  function probeAudio(allowSwitch: boolean): void {
    const videoId = currentVideoId;
    if (destroyed || audioHandedOff || !videoId || !isPlaybackPage() ||
        videoId !== resolveActiveYoutubeVideoId()) return;
    const player = doc.getElementById('movie_player') as YtPlayerElement | null;
    try {
      const playerId = player?.getVideoData?.()?.video_id || player?.getPlayerResponse?.()?.videoDetails?.videoId;
      if (!player || (playerId && playerId !== videoId)) return;
      const active = extractAudioTrackDescriptor(player.getAudioTrack?.(), videoId);
      if (!active?.rawId) return;
      observeAudioId(active.rawId);
      if (!allowSwitch || audioHandedOff || !player.setAudioTrack) return;
      const available: unknown = player.getAvailableAudioTracks?.();
      if (!Array.isArray(available)) return;
      const tracks = available.map(raw => ({ raw, desc: extractAudioTrackDescriptor(raw, videoId) }));
      const matching = tracks.find(t => t.desc?.rawId === active.rawId)?.desc;
      if (active.isOriginalHint || (!active.isAutoDubbed && !matching?.isAutoDubbed)) return;
      const originals = tracks.filter(({ desc }) => desc?.isOriginalHint && !desc.isAutoDubbed);
      const original = originals[0];
      if (originals.length !== 1 || !original.desc?.rawId || original.desc.rawId === active.rawId) return;

      retainAudioCaptions(videoId, [
        ...active.captionTracks, ...original.desc.captionTracks, ...tracks.flatMap(t => t.desc?.captionTracks ?? []),
      ]);
      audioHandedOff = true; // A rejected or throwing setter also consumes the one attempt.
      if (player.setAudioTrack(original.raw) !== true || currentVideoId !== videoId || destroyed) return;
      const readback = player.getAudioTrack?.();
      if (!readback || typeof readback !== 'object' || !('id' in readback) || readback.id !== original.desc.rawId) return;
      const refreshed = resolveOriginalAudioContext(player, null, videoId, readback);
      retainAudioCaptions(videoId, refreshed.signedTracks);
    } catch { /* Player APIs may be absent or mid-hydration. */ }
  }

  function startAudioProbes(): void {
    if (audioProbesStarted || audioHandedOff || !currentVideoId ||
        !subtitleSettings || subtitleSettings.lockOriginalAudio === false) return;
    audioProbesStarted = true;
    const generation = playbackGeneration;
    const probe = () => {
      if (generation === playbackGeneration && subtitleSettings && subtitleSettings.lockOriginalAudio !== false) {
        probeAudio(true);
      }
    };
    probe();
    for (const delay of [300, 1000, 2500]) scheduleTrackedTimeout(probe, delay);
  }

  function resolveOriginalAudioContext(
    moviePlayer: YtPlayerElement | null,
    playerResp: YoutubePlayerResponseShape | null,
    videoId: string,
    confirmedAudio?: unknown,
  ): YoutubeOriginalAudioContext {
    let originalLang = '';
    let originalAudioTrackId = '';
    let defaultCaptionTrackIndex: number | null = null;
    let serverDefaultVssId = '';
    let serverDefaultLang = '';
    const signedTracks: YoutubeCaptionTrackMeta[] = [];
    const dubbedAudioTrackIds = new Set<string>();

    // 1. Collect signed `pot=` caption track URLs & live audio track evidence from player APIs
    const playerAudioObjects: unknown[] = [];
    let activeAudio: unknown;
    try {
      activeAudio = confirmedAudio ?? moviePlayer?.getAudioTrack?.();
      if (activeAudio) playerAudioObjects.push(activeAudio);
    } catch {
      // Ignore player audio API errors
    }
    try {
      const availAudio = moviePlayer?.getAvailableAudioTracks?.();
      if (Array.isArray(availAudio)) {
        for (const item of availAudio) {
          playerAudioObjects.push(item);
        }
      }
    } catch {
      // Ignore player available audio API errors
    }

    let playerExplicitOriginal: { id: string; lang: string } | null = null;
    let playerDefaultNonDubbed: { id: string; lang: string } | null = null;
    for (const rawAudio of playerAudioObjects) {
      const desc = extractAudioTrackDescriptor(rawAudio, videoId);
      if (!desc) continue;
      if (!audioHandedOff && rawAudio === activeAudio && videoId === currentVideoId &&
          playerResp?.videoDetails?.videoId === videoId) observeAudioId(desc.rawId);
      for (const ct of desc.captionTracks) {
        signedTracks.push(ct);
        if (videoId && ct.url) {
          rememberPotForVideo(videoId, ct.url);
        }
      }
      if (desc.isAutoDubbed) {
        if (desc.id) dubbedAudioTrackIds.add(desc.id.toLowerCase());
        continue;
      }
      const descLang = normalizeYoutubeLangTag(desc.id);
      if (!descLang) continue;
      if (desc.isOriginalHint && !playerExplicitOriginal) {
        playerExplicitOriginal = { id: desc.id, lang: descLang };
      } else if (desc.isDefault && !playerDefaultNonDubbed) {
        playerDefaultNonDubbed = { id: desc.id, lang: descLang };
      }
    }

    // 2. Inspect `streamingData.adaptiveFormats` for explicit original vs dubbed audio tracks
    let adaptiveExplicitOriginal: { id: string; lang: string } | null = null;
    let adaptiveDefaultNonDubbed: { id: string; lang: string } | null = null;
    const adaptiveFormats = playerResp?.streamingData?.adaptiveFormats;
    if (Array.isArray(adaptiveFormats)) {
      for (const fmt of adaptiveFormats) {
        if (!fmt || typeof fmt !== 'object') continue;
        const mime = String(fmt.mimeType ?? '').toLowerCase();
        if (mime && !mime.startsWith('audio/')) continue;
        const audioTrack = fmt.audioTrack;
        const trackId = String(audioTrack?.id ?? '').trim();
        const displayName = String(audioTrack?.displayName ?? '').trim();
        const xtagsBlob = `${fmt.xtags ?? ''} ${fmt.url ?? ''}`;
        const isDubbedAuto =
          /dubbed-auto|acont(?:=|%3d)dubbed/i.test(xtagsBlob) ||
          /\bauto-?dubbed\b/i.test(displayName);
        if (isDubbedAuto) {
          if (trackId) dubbedAudioTrackIds.add(trackId.toLowerCase());
          continue;
        }
        if (trackId && dubbedAudioTrackIds.has(trackId.toLowerCase())) {
          continue;
        }

        const lang = normalizeYoutubeLangTag(trackId);
        if (!lang) continue;
        const isExplicitOriginal =
          /acont(?:=|%3d)original/i.test(xtagsBlob) ||
          /\boriginal\b|原声|原音|オリジナル|원본/i.test(displayName);
        if (isExplicitOriginal && !adaptiveExplicitOriginal) {
          adaptiveExplicitOriginal = { id: trackId, lang };
        } else if (audioTrack?.audioIsDefault && !adaptiveDefaultNonDubbed) {
          adaptiveDefaultNonDubbed = { id: trackId, lang };
        }
      }
    }

    // Re-filter adaptive default against all collected dub IDs (in case dub marker appeared on a later format)
    if (
      adaptiveDefaultNonDubbed &&
      dubbedAudioTrackIds.has(adaptiveDefaultNonDubbed.id.toLowerCase())
    ) {
      adaptiveDefaultNonDubbed = null;
    }

    // Rank explicit original-audio evidence strictly above default indices
    const chosenExplicit = adaptiveExplicitOriginal ?? playerExplicitOriginal;
    if (chosenExplicit) {
      originalAudioTrackId = chosenExplicit.id;
      originalLang = chosenExplicit.lang;
    } else if (adaptiveDefaultNonDubbed) {
      originalAudioTrackId = adaptiveDefaultNonDubbed.id;
      originalLang = adaptiveDefaultNonDubbed.lang;
    }

    // 3. Inspect `captions.playerCaptionsTracklistRenderer.audioTracks` (excluding known dubbed IDs)
    const capRenderer = playerResp?.captions?.playerCaptionsTracklistRenderer;
    const capAudioTracks = capRenderer?.audioTracks;
    if (Array.isArray(capAudioTracks) && capAudioTracks.length > 0) {
      const isDubbedTrackId = (rawId?: string): boolean =>
        Boolean(rawId && dubbedAudioTrackIds.has(rawId.trim().toLowerCase()));

      let matchedAudioTrack: YoutubePlayerAudioTrackMeta | undefined;
      if (originalAudioTrackId) {
        matchedAudioTrack = capAudioTracks.find(
          (at) => at?.audioTrackId === originalAudioTrackId,
        );
      }
      if (!matchedAudioTrack) {
        const defaultIdx = capRenderer?.defaultAudioTrackIndex;
        const defaultCandidate =
          typeof defaultIdx === 'number' &&
          Number.isInteger(defaultIdx) &&
          defaultIdx >= 0 &&
          defaultIdx < capAudioTracks.length
            ? capAudioTracks[defaultIdx]
            : undefined;
        if (defaultCandidate && !isDubbedTrackId(defaultCandidate.audioTrackId)) {
          matchedAudioTrack = defaultCandidate;
        } else {
          matchedAudioTrack = capAudioTracks.find(
            (at) => Boolean(at?.audioTrackId) && !isDubbedTrackId(at?.audioTrackId),
          );
        }
      }
      if (matchedAudioTrack) {
        if (!originalLang && matchedAudioTrack.audioTrackId) {
          originalLang = normalizeYoutubeLangTag(matchedAudioTrack.audioTrackId);
        }
        if (
          typeof matchedAudioTrack.defaultCaptionTrackIndex === 'number' &&
          Number.isInteger(matchedAudioTrack.defaultCaptionTrackIndex) &&
          matchedAudioTrack.defaultCaptionTrackIndex >= 0
        ) {
          defaultCaptionTrackIndex = matchedAudioTrack.defaultCaptionTrackIndex;
        }
      }
    }

    if (!originalLang && playerDefaultNonDubbed) {
      originalLang = playerDefaultNonDubbed.lang;
    }

    // 4. Inspect `moviePlayer.getOption('captions', 'serverDefaultTrack')` strictly as caption fallback
    //    (never promoted to `originalLang` since it represents caption preference, not spoken audio).
    try {
      const rawServerDefault = moviePlayer?.getOption?.(
        'captions',
        'serverDefaultTrack',
      );
      if (rawServerDefault && typeof rawServerDefault === 'object') {
        const opt = rawServerDefault as YoutubeActiveCaptionOption;
        serverDefaultVssId = String(opt.vss_id ?? opt.vssId ?? '').trim();
        serverDefaultLang = normalizeYoutubeLangTag(
          opt.languageCode ?? opt.language_code ?? serverDefaultVssId,
        );
      }
    } catch {
      // Ignore serverDefaultTrack inspection failures
    }

    return {
      originalLang,
      originalPrimaryLang: extractPrimaryYoutubeLang(originalLang),
      defaultCaptionTrackIndex,
      serverDefaultVssId,
      serverDefaultLang,
      signedTracks: videoId === currentVideoId ? [...signedTracks, ...retainedSignedTracks] : signedTracks,
    };
  }

  function ledgerFor(videoId: string): TimedTextLedger {
    let ledger = ledgers.get(videoId);
    if (!ledger) {
      if (ledgers.size >= MAX_STASHED_VIDEOS) {
        for (const id of ledgers.keys()) {
          if (id !== currentVideoId) { ledgers.delete(id); break; }
        }
      }
      ledger = {
        attempted: new Map(), signedAttempts: new Set(), reusableBase: new Map(), flights: new Map(),
        cooldownUntil: 0, needsTranscript: false,
      };
      ledgers.set(videoId, ledger);
    }
    return ledger;
  }

  function setAcquisitionStatus(status: AcquisitionStatus): void {
    if (status === acquisitionStatus) return;
    acquisitionStatus = status;
    syncPlayerButtons();
  }

  function cancelTranscriptRecovery(): void {
    if (transcriptRecheck !== null) clearTimeout(transcriptRecheck);
    transcriptRecheck = null;
    if (transcriptController) {
      // A user cancellation is not an endpoint failure. Never refund a timeout
      // or a completed request, even if its late promise ignores abort().
      if (!subtitlesEnabled && !destroyed && !transcriptController.signal.aborted) {
        transcriptAttemptedForVideo = '';
        setAcquisitionStatus('idle');
      }
      transcriptController.abort();
      transcriptController = null;
    }
  }

  function videoDurationMs(): number | undefined {
    const duration = doc.querySelector<HTMLVideoElement>('video.html5-main-video, #movie_player video')?.duration;
    return duration && Number.isFinite(duration) ? Math.round(duration * 1000) : undefined;
  }

  function resolveTranscriptRecord(record: CapturedTrackRecord): CapturedTrackRecord {
    const { videoId, langCode } = record;
    const player = doc.getElementById('movie_player') as YtPlayerElement | null;
    const response = getPlayerResponseForVideo(player, videoId);
    const ctx = resolveOriginalAudioContext(player, response, videoId);
    const tracks = mergePlayerCaptionTracks(
      response?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [], ctx.signedTracks,
    );
    const language = langCode !== 'auto' ? langCode : ctx.originalLang || ctx.serverDefaultLang ||
      (tracks.length === 1 && tracks[0].languageCode) || 'auto';
    const identity = new URL(record.trackUrl, win.location.origin);
    identity.searchParams.set('lang', language);
    return { ...record, langCode: language, trackUrl: identity.href, originalPrimaryLang: ctx.originalPrimaryLang };
  }

  function acceptTranscript(parsed: ParsedYoutubeTranscript): void {
    const { videoId } = parsed;
    if (destroyed || !videoId || hasCapturedBaseTrackForVideo(videoId)) return;
    const active = resolveActiveYoutubeVideoId();
    // Synthetic identity for SPA replay; never expose opaque params on the bridge.
    const path = parsed.sourceKind === 'modern-transcript' ? PANEL_PATH : LEGACY_PATH;
    const trackUrl = `${win.location.origin}${path}?v=${encodeURIComponent(videoId)}`;
    const record = { ...parsed, trackUrl };
    if (active !== videoId) stashCapturedTrack(record);
    else {
      syncActiveVideoId(videoId);
      ingestActiveVideoRecord(record);
    }
  }

  function tryRecoverTranscriptFallback(videoId: string): void {
    if (destroyed || !videoId || videoId !== currentVideoId ||
      videoId !== resolveActiveYoutubeVideoId() || !isPlaybackPage() || latestSourceTrackUrl ||
      transcriptAttemptedForVideo === videoId || transcriptRecheck !== null) return;
    ledgerFor(videoId).needsTranscript = true;
    if (!subtitlesEnabled) return;
    const generation = playbackGeneration;
    const stillCurrent = () => !destroyed && subtitlesEnabled && generation === playbackGeneration &&
      videoId === resolveActiveYoutubeVideoId() && isPlaybackPage() && !latestSourceTrackUrl;
    const hydrated = readHydratedTranscriptFromDom(doc, videoId, videoDurationMs());
    if (hydrated) {
      acceptTranscript(hydrated);
      return;
    }
    const params = extractVerifiedModernTranscriptParams(win, doc, videoId);
    if (!params && !transcriptRecheckScheduled) {
      setAcquisitionStatus('loading');
      transcriptRecheckScheduled = true;
      transcriptRecheck = setTimeout(() => {
        transcriptRecheck = null;
        if (stillCurrent()) tryRecoverTranscriptFallback(videoId);
      }, 700);
      return;
    }
    if (!params || !originalFetchRef) {
      // Only the timer is exhausted. Later page-data/CC events can still supply params.
      setAcquisitionStatus('unavailable');
      return;
    }
    setAcquisitionStatus('loading');
    const controller = new AbortController();
    transcriptController = controller;
    const timeout = setTimeout(() => {
      if (stillCurrent()) setAcquisitionStatus('unavailable');
      if (transcriptController === controller) transcriptController = null;
      controller.abort();
    }, 6000);
    controller.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
    void (async () => {
      try {
        const cfg = (win as Window & { ytcfg?: {
          get?: (key: string) => unknown; data_?: { INNERTUBE_CLIENT_VERSION?: string };
        } }).ytcfg;
        const version = cfg?.get?.('INNERTUBE_CLIENT_VERSION') || cfg?.data_?.INNERTUBE_CLIENT_VERSION;
        const clientVersion = typeof version === 'string' && version ? version : '2.20261222.00.00';
        transcriptAttemptedForVideo = videoId;
        const response = await originalFetchRef(`${win.location.origin}${PANEL_PATH}?prettyPrint=false`, {
          method: 'POST', credentials: 'omit', redirect: 'error', signal: controller.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            context: { client: { clientName: 'WEB', clientVersion, hl: 'en', gl: 'US' } },
            panelId: MODERN_TRANSCRIPT_PANEL, params,
          }),
        });
        if (response.status !== 200 || controller.signal.aborted || !stillCurrent()) return;
        const payload: unknown = await response.json();
        if (!stillCurrent() || controller.signal.aborted) return;
        const parsed = parseModernTranscriptPayload(payload, { expectedVideoId: videoId, videoDurationMs: videoDurationMs() });
        if (parsed) {
          transcriptController = null;
          acceptTranscript(parsed);
        }
      } catch { /* Optional, anonymous recovery. Never retry a failed POST. */ }
      finally {
        clearTimeout(timeout);
        if (transcriptController === controller) {
          transcriptController = null;
          if (stillCurrent()) setAcquisitionStatus('unavailable');
        }
      }
    })();
  }

  function noteTimedTextResult(videoId: string, url: string, ledger: TimedTextLedger,
    status: number, events: YoutubeRawJson3Event[], retryAfter?: string | null, official = false): void {
    if (destroyed || ledgers.get(videoId) !== ledger) return;
    const signedEmpty = status === 200 && !events.length && Boolean(extractPotParamsFromUrl(url));
    if (status === 429) {
      const now = Date.now();
      ledger.cooldownUntil = Math.max(ledger.cooldownUntil, now + timedTextRetryDelay(retryAfter, now));
    }
    if (official) return;
    ledger.attempted.set(canonicalKey(url), status === 429 ? '429' : signedEmpty ? 'empty-signed' : events.length ? 'usable' : 'failed');
    if (signedEmpty || status === 429) {
      ledger.needsTranscript = true;
      if (resolveActiveYoutubeVideoId() === videoId) {
        syncActiveVideoId(videoId);
        tryRecoverTranscriptFallback(videoId);
      }
    }
  }

  // The deadline belongs to the flight, not to each waiter. Native traffic and
  // performance replays keep their fetch signature; only our own derived requests
  // can be aborted. Late active results never write to the ledger after timeout.
  function registerTimedTextFlight(
    videoId: string, url: string, ledger: TimedTextLedger,
    work: Promise<TimedTextResult | null>, controller?: AbortController,
  ): Promise<YoutubeRawJson3Event[]> {
    const key = canonicalKey(url);
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), TIMEDTEXT_TIMEOUT_MS);
      pendingTimers.add(timer);
    });
    const flight: Promise<YoutubeRawJson3Event[]> = Promise.race([work, deadline]).then((result) => {
      if (result === undefined) controller?.abort();
      if (destroyed || ledgers.get(videoId) !== ledger) return [];
      const official = ledger.official?.flight === flight;
      if (result === undefined) {
        if (!official) {
          ledger.attempted.set(key, 'timed-out');
          ledger.needsTranscript = true;
          tryRecoverTranscriptFallback(videoId);
        }
      } else if (result) {
        noteTimedTextResult(videoId, url, ledger, result.status, result.events, result.retryAfter, official);
        return result.events;
      }
      // A native request applies its own selection rules in observeRequest.
      return [];
    }).finally(() => {
      clearTimeout(timer);
      pendingTimers.delete(timer);
      ledger.flights.delete(key);
    });
    ledger.flights.set(key, flight);
    return flight;
  }

  function manualTrackEvents(ledger: TimedTextLedger, key: string): YoutubeRawJson3Event[] | undefined {
    const cached = ledger.reusableBase.get(key);
    if (cached) return cached;
    const official = ledger.official;
    return official?.key === key && official.events?.length ? official.events : undefined;
  }

  // One wire request per canonical key. Joiners independently re-check their own
  // generation and selection revision before ingesting the shared parsed events.
  function timedTextFlight(videoId: string, url: string,
    options: { performance?: boolean; manual?: boolean; official?: boolean }): Promise<YoutubeRawJson3Event[]> | undefined {
    if (!originalFetchRef || !subtitlesEnabled || destroyed || videoId !== resolveActiveYoutubeVideoId() ||
      !isAllowedYoutubeTimedTextUrl(url, videoId, win.location.origin)) return;
    const ledger = ledgerFor(videoId);
    const key = canonicalKey(url);
    // Only an explicit menu selection can promote the secondary to a source.
    if (!options.official && !options.manual && ledger.official?.key === key) return;
    let flight = ledger.flights.get(key);
    if (!flight && options.manual) {
      const cached = manualTrackEvents(ledger, key);
      if (cached) return Promise.resolve(cached);
    }
    if (!flight) {
      if (Date.now() < ledger.cooldownUntil || ledger.attempted.has(key)) return;
      if (!options.official && extractPotParamsFromUrl(url)) {
        // Reserve before dispatch so racing performance / correction / tlang
        // branches share the same strict budget. Native requests do not spend it.
        if (ledger.signedAttempts.size >= MAX_SIGNED_ATTEMPTS_PER_VIDEO || ledger.signedAttempts.has(key)) return;
        ledger.signedAttempts.add(key);
      }
      const controller = options.performance ? undefined : new AbortController();
      const work = (async (): Promise<TimedTextResult> => {
        try {
          const response = await originalFetchRef(url, controller
            ? { credentials: 'include', redirect: 'error', signal: controller.signal }
            : { credentials: 'include' });
          const status = response.status;
          if (status === 429) return { status, events: [], retryAfter: response.headers?.get('Retry-After') };
          const events = isResponseSafeForVideo(response, videoId)
            ? parseUsableYoutubeTimedTextEvents(await response.text()) : [];
          return { status, events };
        } catch { return { status: 0, events: [] }; }
      })();
      flight = registerTimedTextFlight(videoId, url, ledger, work, controller);
    }
    return flight;
  }

  async function tryTimedTextCandidate(videoId: string, url: string, generation: number, revision: number,
    options: { performance?: boolean; lockOriginalPrimary?: string; manual?: boolean } = {}): Promise<boolean> {
    if (generation !== playbackGeneration || revision !== selectionRevision) return false;
    const flight = timedTextFlight(videoId, url, options);
    if (!flight) return false;
    const events = await flight;
    // A real response can be retained during disable, just like a native capture.
    // The isolated dispatch gate remains closed until the user re-enables subtitles.
    if (videoId !== resolveActiveYoutubeVideoId()) return false;
    return handleCapturedTimedText(url, events, {
      fromInternalFallback: true, expectedGeneration: generation, expectedSelectionRevision: revision,
      lockOriginalPrimary: options.lockOriginalPrimary,
    }) === 'committed';
  }

  function commitCapturedRecord(
    record: CapturedTrackRecord,
    commitOptions: { suppressDirectBroadcast?: boolean } = {},
  ): void {
    if (manualOverrideForVideo === record.videoId && !isProvisionalYoutubeTrack(record)) {
      record = { ...record, manualSelection: true };
    }
    // Prune tracks from older videos and refresh LRU/selection order
    for (const [key, existing] of capturedTracksByUrl.entries()) {
      if (existing.videoId !== record.videoId || (isProvisionalYoutubeTrack(existing) && !hasTranslatedTrackParam(record.trackUrl))) {
        capturedTracksByUrl.delete(key);
      }
    }
    capturedTracksByUrl.delete(record.trackUrl);
    capturedTracksByUrl.set(record.trackUrl, record);
    if (!hasTranslatedTrackParam(record.trackUrl)) {
      latestSourceTrackUrl = record.trackUrl;
      cancelTranscriptRecovery();
      if (isProvisionalYoutubeTrack(record)) {
        setAcquisitionStatus('transcript-fallback');
      } else {
        selectionRevision += 1;
        setAcquisitionStatus('timedtext');
      }
    }

    if (!commitOptions.suppressDirectBroadcast) {
      broadcastCapture(record);
    }
  }

  function buildTrackFetchCandidates(
    track: YoutubeCaptionTrackMeta | undefined,
    videoId: string,
    overridePot?: YoutubePotParams | null,
    manual = false,
  ): string[] {
    if (!track) return [];
    const rawList = collectDistinctTrackUrls([
      ...(track.candidateUrls ?? []),
      track.baseUrl,
      track.url,
    ]);
    const candidates: string[] = [];
    for (const rawUrl of rawList) {
      const safeUrl = attachPotToTrackUrl(rawUrl, videoId, overridePot);
      if (!safeUrl) continue;
      const key = canonicalKey(safeUrl);
      const ledger = ledgerFor(videoId);
      if (!manual && ledger.official?.key === key) continue;
      if (ledger.attempted.has(key) && !(manual && (ledger.flights.has(key) || manualTrackEvents(ledger, key)))) continue;
      if (!candidates.some((candidate) => canonicalKey(candidate) === key)) {
        candidates.push(safeUrl);
      }
    }
    return candidates;
  }

  function officialTargetFor(record: CapturedTrackRecord): string {
    const settings = subtitleSettings;
    if (!subtitlesEnabled || !settings?.targetLang || !isPlaybackPage() || record.videoId !== currentVideoId ||
        record.trackUrl !== latestSourceTrackUrl || isProvisionalYoutubeTrack(record) ||
        !record.events.length || !isAllowedYoutubeTimedTextUrl(record.trackUrl, record.videoId, win.location.origin) ||
        hasTranslatedTrackParam(record.trackUrl)) return '';
    const { effectiveTarget } = resolveLearningPlan(record.langCode, settings.targetLang, settings);
    const source = extractPrimaryYoutubeLang(record.langCode);
    return source && source !== extractPrimaryYoutubeLang(effectiveTarget) ? effectiveTarget : '';
  }

  function postOfficialResult(videoId: string, official: OfficialAttempt): void {
    if (!official.events) return;
    const { sourceTrackUrl, targetLang, events } = official;
    postBridgeMessage({ source: BRAND.ytBridgeSourceMain, type: 'official-track-result',
      videoId, sourceTrackUrl, targetLang, events });
  }

  function prepareOfficialTrack(record: CapturedTrackRecord): OfficialAttempt | undefined {
    const { videoId, trackUrl: sourceTrackUrl } = record;
    const targetLang = officialTargetFor(record);
    if (!targetLang || videoId !== resolveActiveYoutubeVideoId()) return;
    const ledger = ledgerFor(videoId);
    if (ledger.official) {
      const previous = ledger.official;
      if (previous.targetLang !== targetLang ||
          extractTimedTextTrackIdentity(previous.sourceTrackUrl) !== extractTimedTextTrackIdentity(sourceTrackUrl)) return;
      // Bind the single secondary to the latest signature of this source.
      previous.sourceTrackUrl = sourceTrackUrl;
      previous.revision = selectionRevision;
      return previous;
    }
    if (Date.now() < ledger.cooldownUntil) return;
    const player = doc.getElementById('movie_player') as YtPlayerElement | null;
    const response = getPlayerResponseForVideo(player, videoId);
    const context = resolveOriginalAudioContext(player, response, videoId);
    const tracks = mergePlayerCaptionTracks(
      response?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [], context.signedTracks,
    );
    const selected = selectOfficialTrack(tracks, targetLang);
    const url = buildTrackFetchCandidates(selected, videoId, extractPotParamsFromUrl(sourceTrackUrl))
      .find(candidate => extractPotParamsFromUrl(candidate) && canonicalKey(candidate) !== canonicalKey(sourceTrackUrl));
    if (!url) return;
    const flight = timedTextFlight(videoId, url, { official: true });
    if (!flight) return;
    const generation = playbackGeneration;
    const official: OfficialAttempt = {
      sourceTrackUrl, targetLang, key: canonicalKey(url), flight, revision: selectionRevision,
    };
    ledger.official = official;
    void flight.then(events => {
      if (destroyed || generation !== playbackGeneration || ledgers.get(videoId) !== ledger) return;
      official.events = events;
      if (official.revision === selectionRevision && videoId === resolveActiveYoutubeVideoId() &&
          officialTargetFor({ ...record, trackUrl: official.sourceTrackUrl }) === targetLang) postOfficialResult(videoId, official);
    });
    return official;
  }

  function broadcastCapture(record: CapturedTrackRecord): void {
    let official: OfficialAttempt | undefined;
    try {
      official = prepareOfficialTrack(record);
    } catch { /* Malformed optional player metadata must never suppress the primary. */ }
    postBridgeMessage({ ...record, source: BRAND.ytBridgeSourceMain, type: 'caption-track-captured',
      ...(official ? { officialTarget: official.targetLang } : {}) });
    if (official?.events) postOfficialResult(record.videoId, official);
  }

  function tryRecoverBaseTrackFromTlang(
    videoId: string,
    tlangUrl: string,
  ): void {
    if (
      destroyed ||
      !subtitlesEnabled ||
      !originalFetchRef ||
      hasCapturedBaseTrackForVideo(videoId)
    ) {
      return;
    }
    const pageOrigin = win.location?.origin || 'https://www.youtube.com';
    const tlangPot = extractPotParamsFromUrl(tlangUrl);

    const candidates: string[] = [];
    const moviePlayer = doc.getElementById('movie_player') as YtPlayerElement | null;
    const playerResp = getPlayerResponseForVideo(moviePlayer, videoId);
    const originalCtx = resolveOriginalAudioContext(moviePlayer, playerResp, videoId);
    const mergedTracks = mergePlayerCaptionTracks(
      playerResp?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [],
      originalCtx.signedTracks,
    );
    const tlangBasePrimary = extractPrimaryYoutubeLang(
      extractBaseLangFromTimedTextUrl(tlangUrl),
    );
    if (
      manualOverrideForVideo !== videoId &&
      originalCtx.originalPrimaryLang &&
      tlangBasePrimary &&
      originalCtx.originalPrimaryLang !== tlangBasePrimary &&
      mergedTracks.length > 0
    ) {
      const preferredOrig = selectPreferredPlayerCaptionTrack(
        mergedTracks,
        null,
        originalCtx,
        false,
      );
      for (const c of buildTrackFetchCandidates(
        preferredOrig,
        videoId,
        tlangPot,
      )) {
        candidates.push(c);
      }
    }

    const strippedUrl = deriveBaseTimedTextUrlFromTlang(
      tlangUrl,
      pageOrigin,
      videoId,
    );
    if (
      strippedUrl &&
      !ledgerFor(videoId).attempted.has(canonicalKey(strippedUrl)) &&
      !candidates.includes(strippedUrl)
    ) {
      candidates.push(strippedUrl);
    }

    if (candidates.length === 0) return;

    const reqGen = playbackGeneration;
    const reqSelRev = selectionRevision;

    void (async () => {
      for (const candidateUrl of candidates) {
        if (
          destroyed ||
          reqGen !== playbackGeneration ||
          reqSelRev !== selectionRevision ||
          hasCapturedBaseTrackForVideo(videoId)
        ) {
          return;
        }
        if (await tryTimedTextCandidate(videoId, candidateUrl, reqGen, reqSelRev)) return;
      }
      if (reqGen === playbackGeneration && reqSelRev === selectionRevision) tryRecoverTranscriptFallback(videoId);
    })();
  }

  function ingestActiveVideoRecord(
    record: CapturedTrackRecord,
    captureOptions: {
      fromInternalFallback?: boolean;
      lockOriginalPrimary?: string;
      suppressDirectBroadcast?: boolean;
    } = {},
  ): CaptureResult {
    const { videoId, langCode, trackUrl } = record;
    if (isProvisionalYoutubeTrack(record)) {
      if (latestSourceTrackUrl || hasCapturedBaseTrackForVideo(videoId)) return 'ignored-selection';
      // Resolve metadata only on promotion; an early SPA panel belongs to the
      // next video, while movie_player may still describe the previous one.
      const transcript = record.originalPrimaryLang === undefined ? resolveTranscriptRecord(record) : record;
      if (manualOverrideForVideo !== videoId && transcript.originalPrimaryLang &&
        transcript.originalPrimaryLang === extractPrimaryYoutubeLang(transcript.langCode)) {
        lockedOriginalPrimaryLangForVideo = transcript.originalPrimaryLang;
      }
      commitCapturedRecord(transcript, captureOptions);
      return 'committed';
    }
    const isTlang = hasTranslatedTrackParam(trackUrl);
    if (isTlang) {
      commitCapturedRecord(record, {
        suppressDirectBroadcast: captureOptions.suppressDirectBroadcast,
      });
      if (!captureOptions.fromInternalFallback) {
        tryRecoverBaseTrackFromTlang(videoId, trackUrl);
      }
      return 'committed';
    }

    // If user recently changed the subtitle track in YouTube's settings menu (verified by active caption option change
    // AND matching this captured track's identity), treat this capture as an explicit per-video manual choice.
    const recentlyInteractedWithMenu =
      lastCaptionMenuInteractionAt > 0 &&
      Date.now() - lastCaptionMenuInteractionAt <=
        MANUAL_CAPTION_INTERACTION_WINDOW_MS;
    if (!captureOptions.fromInternalFallback && recentlyInteractedWithMenu) {
      const mpForManual = doc.getElementById('movie_player') as YtPlayerElement | null;
      const liveOpt = getActiveCaptionOptionFromPlayer(mpForManual);
      const liveSig = getCaptionOptionSignature(liveOpt);
      if (
        liveSig &&
        liveSig !== captionSigBeforeMenuClick &&
        doesTrackUrlMatchCaptionOption(trackUrl, liveOpt)
      ) {
        manualOverrideForVideo = videoId;
        manualSelectedCaptionOpt = liveOpt;
        lockedOriginalPrimaryLangForVideo = '';
        selectionRevision += 1;
        lastKnownActiveCaptionSig = liveSig;
      }
    }

    // Enforce an active per-video manual selection against late non-matching native or internal captures
    if (
      manualOverrideForVideo === videoId &&
      manualSelectedCaptionOpt &&
      !doesTrackUrlMatchCaptionOption(trackUrl, manualSelectedCaptionOpt)
    ) {
      const mpNow = doc.getElementById('movie_player') as YtPlayerElement | null;
      const liveOptNow = getActiveCaptionOptionFromPlayer(mpNow);
      const liveSigNow = getCaptionOptionSignature(liveOptNow);
      if (
        !captureOptions.fromInternalFallback &&
        liveOptNow &&
        liveSigNow &&
        liveSigNow !== getCaptionOptionSignature(manualSelectedCaptionOpt) &&
        doesTrackUrlMatchCaptionOption(trackUrl, liveOptNow)
      ) {
        manualSelectedCaptionOpt = liveOptNow;
        lastKnownActiveCaptionSig = liveSigNow;
      } else {
        return 'ignored-selection';
      }
    }

    const capturedPrimary = extractPrimaryYoutubeLang(langCode);
    const conflictsWithOriginalTranscript = () => {
      if (manualOverrideForVideo === videoId || !capturedPrimary) return false;
      const active = capturedTracksByUrl.get(latestSourceTrackUrl);
      if (!active || !isProvisionalYoutubeTrack(active)) return false;
      if (!lockedOriginalPrimaryLangForVideo) {
        // Audio metadata may itself hydrate after the panel.
        const { originalPrimaryLang } = resolveTranscriptRecord(active);
        if (originalPrimaryLang && originalPrimaryLang === extractPrimaryYoutubeLang(active.langCode)) {
          lockedOriginalPrimaryLangForVideo = originalPrimaryLang;
          active.originalPrimaryLang = originalPrimaryLang;
        }
      }
      return Boolean(lockedOriginalPrimaryLangForVideo && capturedPrimary !== lockedOriginalPrimaryLangForVideo);
    };

    // If an original-language source is already locked for this video (and user hasn't manually changed track),
    // prevent repeat automatic/sticky foreign captures (or late internal fallbacks) from overwriting it.
    if (
      manualOverrideForVideo !== videoId &&
      lockedOriginalPrimaryLangForVideo &&
      capturedPrimary &&
      capturedPrimary !== lockedOriginalPrimaryLangForVideo &&
      hasCapturedBaseTrackForVideo(videoId)
    ) {
      return 'ignored-selection';
    }

    // Smart original-audio-language following: if YouTube's cross-video sticky language or Auto-dubbed
    // loaded a foreign track on a fresh video (before any manual user selection on this video),
    // automatically fetch the video's true original-language caption track using our fresh `pot=` token.
    if (
      !captureOptions.fromInternalFallback &&
      subtitlesEnabled &&
      originalFetchRef &&
      manualOverrideForVideo !== videoId &&
      originalTrackCorrectionTriedForVideo !== videoId
    ) {
      const moviePlayer = doc.getElementById('movie_player') as YtPlayerElement | null;
      const playerResp = getPlayerResponseForVideo(moviePlayer, videoId);
      const originalCtx = resolveOriginalAudioContext(
        moviePlayer,
        playerResp,
        videoId,
      );
      if (
        originalCtx.originalPrimaryLang &&
        capturedPrimary &&
        originalCtx.originalPrimaryLang === capturedPrimary
      ) {
        lockedOriginalPrimaryLangForVideo = originalCtx.originalPrimaryLang;
      } else if (
        originalCtx.originalPrimaryLang &&
        capturedPrimary &&
        originalCtx.originalPrimaryLang !== capturedPrimary
      ) {
        const mergedTracks = mergePlayerCaptionTracks(
          playerResp?.captions?.playerCaptionsTracklistRenderer?.captionTracks ??
            [],
          originalCtx.signedTracks,
        );
        const preferredOrig = selectPreferredPlayerCaptionTrack(
          mergedTracks,
          null,
          originalCtx,
          false,
        );
        const preferredPrimary = extractPrimaryYoutubeLang(
          preferredOrig?.languageCode ??
            preferredOrig?.vssId ??
            extractBaseLangFromTimedTextUrl(
              preferredOrig?.baseUrl ?? preferredOrig?.url ?? '',
            ),
        );
        const origCandidates =
          preferredPrimary === originalCtx.originalPrimaryLang
            ? buildTrackFetchCandidates(
                preferredOrig,
                videoId,
                extractPotParamsFromUrl(trackUrl),
              )
            : [];
        if (origCandidates.length > 0) {
          originalTrackCorrectionTriedForVideo = videoId;
          const reqGen = playbackGeneration;
          const reqSelRev = selectionRevision;
          const targetOrigPrimary = originalCtx.originalPrimaryLang;

          void (async () => {
            for (const candidateUrl of origCandidates) {
              if (
                destroyed ||
                reqGen !== playbackGeneration ||
                reqSelRev !== selectionRevision ||
                manualOverrideForVideo === videoId
              ) {
                return;
              }
              if (await tryTimedTextCandidate(videoId, candidateUrl, reqGen, reqSelRev, {
                lockOriginalPrimary: targetOrigPrimary,
              })) return;
            }
            // Fallback to the originally captured track only if still on the exact same video & selection revision
            if (
              !destroyed &&
              reqGen === playbackGeneration &&
              reqSelRev === selectionRevision &&
              manualOverrideForVideo !== videoId &&
              !conflictsWithOriginalTranscript()
            ) {
              commitCapturedRecord(record);
            }
          })();
          return 'pending';
        }
      }
    }

    // A foreign native capture may lend its POT to the correction above, but
    // neither its failure path nor an internal foreign fetch may replace the original.
    if (conflictsWithOriginalTranscript()) return 'ignored-selection';
    if (captureOptions.lockOriginalPrimary && manualOverrideForVideo !== videoId) {
      lockedOriginalPrimaryLangForVideo = captureOptions.lockOriginalPrimary;
    } else if (
      captureOptions.fromInternalFallback &&
      manualOverrideForVideo !== videoId &&
      !lockedOriginalPrimaryLangForVideo &&
      capturedPrimary
    ) {
      const moviePlayer = doc.getElementById('movie_player') as YtPlayerElement | null;
      const playerResp = getPlayerResponseForVideo(moviePlayer, videoId);
      const originalCtx = resolveOriginalAudioContext(
        moviePlayer,
        playerResp,
        videoId,
      );
      if (
        originalCtx.originalPrimaryLang &&
        originalCtx.originalPrimaryLang === capturedPrimary
      ) {
        lockedOriginalPrimaryLangForVideo = originalCtx.originalPrimaryLang;
      }
    }

    commitCapturedRecord(record, {
      suppressDirectBroadcast: captureOptions.suppressDirectBroadcast,
    });
    return 'committed';
  }

  function handleCapturedTimedText(
    trackUrl: string,
    events: YoutubeRawJson3Event[],
    captureOptions: {
      fromInternalFallback?: boolean;
      expectedGeneration?: number;
      expectedSelectionRevision?: number;
      lockOriginalPrimary?: string;
    } = {},
  ): CaptureResult {
    if (destroyed || !events.length) return 'invalid';
    if ((captureOptions.expectedGeneration !== undefined && captureOptions.expectedGeneration !== playbackGeneration) ||
        (captureOptions.expectedSelectionRevision !== undefined && captureOptions.expectedSelectionRevision !== selectionRevision)) {
      return 'ignored-selection';
    }

    const trackVideoId = extractYoutubeVideoId(trackUrl);
    const activeVideoId = resolveActiveYoutubeVideoId();

    const videoId = trackVideoId || activeVideoId;
    if (!videoId) return 'invalid';

    rememberPotForVideo(videoId, trackUrl);
    // A cached manual switch may select a previously ignored foreign capture.
    // Retain a bounded set of event references, not another signed GET.
    if (!hasTranslatedTrackParam(trackUrl)) {
      const { reusableBase } = ledgerFor(videoId);
      const key = canonicalKey(trackUrl);
      reusableBase.delete(key);
      if (reusableBase.size >= MAX_STASHED_TRACKS_PER_VIDEO) reusableBase.delete(reusableBase.keys().next().value!);
      reusableBase.set(key, events);
    }

    const langCode = extractLangFromTimedTextUrl(trackUrl);
    const record: CapturedTrackRecord = {
      videoId,
      langCode,
      trackUrl,
      events,
      sourceKind: 'timedtext',
      timingMode: 'explicit',
    };

    // Stash early SPA timedtext responses (or out-of-band video tracks) boundedly instead of dropping
    if (trackVideoId && activeVideoId && trackVideoId !== activeVideoId) {
      stashCapturedTrack(record);
      return 'stashed';
    }
    syncActiveVideoId(videoId);
    return ingestActiveVideoRecord(record, captureOptions);
  }

  // Reserve native timedtext keys before awaiting response headers or clone.text().
  // Margin may wait for a player request, but the player never waits for Margin.
  function observeRequest(url: string, body: unknown) {
    try {
      if (!url.includes('timedtext') && !url.includes('get_panel') && !url.includes('get_transcript')) return;
      const target = new URL(url, win.location.origin);
      if (target.origin === win.location.origin && (target.pathname === PANEL_PATH || target.pathname === LEGACY_PATH)) {
        const atSend = resolveActiveYoutubeVideoId();
        let owner = '';
        if (typeof body === 'string' && body.length < 100_000) {
          try {
            const request = JSON.parse(body);
            if (transcriptParamsMatchVideo(request?.params, atSend)) owner = atSend;
          } catch { /* Response may still have explicit segment ownership. */ }
        }
        return (status: number, raw: string, _retry?: string | null, finalUrl?: string) => {
          if (destroyed || status !== 200 || !raw) return;
          if (finalUrl) {
            const final = new URL(finalUrl, win.location.origin);
            if (final.origin !== target.origin || final.pathname !== target.pathname) return;
          }
          const parse = target.pathname === PANEL_PATH ? parseModernTranscriptPayload : parseLegacyTranscriptPayload;
          const parsed = parse(JSON.parse(raw), {
            expectedVideoId: owner,
            videoDurationMs: owner && owner === resolveActiveYoutubeVideoId() ? videoDurationMs() : undefined,
          });
          if (parsed?.videoId) acceptTranscript(parsed);
        };
      }
      if (!isAllowedYoutubeTimedTextUrl(target.href)) return;
      const videoId = extractYoutubeVideoId(target.href);
      if (!videoId) return;
      const ledger = ledgerFor(videoId);
      const key = canonicalKey(url);
      let nativeFlight: Promise<YoutubeRawJson3Event[]> | undefined;
      let release: ((result: TimedTextResult | null) => void) | undefined;
      if (!ledger.flights.has(key)) {
        const native = new Promise<TimedTextResult | null>((resolve) => { release = resolve; });
        nativeFlight = registerTimedTextFlight(videoId, url, ledger, native);
      }
      return (status: number, raw: string, retry?: string | null, finalUrl?: string) => {
        if (destroyed || status < 0 || ledgers.get(videoId) !== ledger ||
          (finalUrl && !isAllowedYoutubeTimedTextUrl(finalUrl, videoId))) {
          release?.(null);
          return;
        }
        const events = status === 200 || status === 0 ? parseUsableYoutubeTimedTextEvents(raw) : [];
        // An official waiter may have joined a native flight after dispatch.
        // Subsequent native selections still go through normal manual handling.
        if (release && nativeFlight === ledger.official?.flight) {
          release({ status, events, retryAfter: retry });
          return;
        }
        release?.(null);
        noteTimedTextResult(videoId, url, ledger, status, events, retry);
        if (events.length) handleCapturedTimedText(url, events);
      };
    } catch { return; }
  }

  function installNetworkHooks(): void {
    const originalFetch = win.fetch;
    if (typeof originalFetch === 'function') {
      const hookedFetch: typeof fetch = async function marginHookedFetch(
        this: unknown,
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> {
        let observe: ReturnType<typeof observeRequest>;
        try {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url ?? '';
          observe = observeRequest(url, init?.body);
        } catch { /* Leave host fetch semantics intact. */ }
        let response: Response;
        try {
          response = await originalFetch.call(this, input, init);
        } catch (error) {
          observe?.(-1, '');
          throw error;
        }
        if (observe) {
          const capture = observe;
          try {
            if (response.status !== 200) {
              capture(response.status, '', response.headers?.get('Retry-After'), response.url);
            } else {
              void response.clone().text().then((text) => capture(200, text, null, response.url))
                .catch(() => capture(-1, ''));
            }
          } catch { capture(-1, ''); }
        }
        return response;
      };

      win.fetch = hookedFetch;
      cleanupFns.push(() => {
        if (win.fetch === hookedFetch) {
          win.fetch = originalFetch;
        }
      });
    }

    const XhrProto = (win as Window & typeof globalThis).XMLHttpRequest?.prototype;
    if (XhrProto) {
      const xhrUrls = new WeakMap<XMLHttpRequest, string>();
      const xhrCleanupFns = new WeakMap<XMLHttpRequest, () => void>();
      const origOpen = XhrProto.open;
      const origSend = XhrProto.send;

      const clearXhrListeners = (xhr: XMLHttpRequest) => {
        const detach = xhrCleanupFns.get(xhr);
        if (detach) {
          xhrCleanupFns.delete(xhr);
          try {
            detach();
          } catch {
            // Ignore detach failure
          }
        }
      };

      const hookedOpen = function marginHookedOpen(
        this: XMLHttpRequest,
        method: string,
        url: string | URL,
        async?: boolean,
        username?: string | null,
        password?: string | null,
      ): void {
        clearXhrListeners(this);
        try {
          xhrUrls.set(this, typeof url === 'string' ? url : String(url));
        } catch {
          // Ignore WeakMap error
        }
        origOpen.call(this, method, url, async ?? true, username, password);
      };

      const hookedSend = function marginHookedSend(
        this: XMLHttpRequest,
        body?: Document | XMLHttpRequestBodyInit | null,
      ): void {
        clearXhrListeners(this);
        const trackedUrl = xhrUrls.get(this) ?? '';
        const capture = observeRequest(trackedUrl, body);
        if (capture) {
          let active = true;
          const onLoad = () => {
            if (!active) return;
            active = false;
            cleanup();
            try {
              const status = this.status;
              let raw = '';
              if (status === 429) {
                capture(status, '', this.getResponseHeader('Retry-After'), this.responseURL);
                return;
              }
              if (this.responseType === '' || this.responseType === 'text') {
                raw = this.responseText || '';
              } else if (this.responseType === 'json' && this.response) {
                raw = JSON.stringify(this.response);
              } else if (this.responseType === 'document' && this.responseXML) {
                raw = new XMLSerializer().serializeToString(this.responseXML);
              } else if (this.responseType === 'arraybuffer' && this.response instanceof ArrayBuffer) {
                raw = new TextDecoder('utf-8').decode(this.response);
              }
              capture(status, raw, null, this.responseURL);
            } catch { capture(-1, ''); }
          };
          const cleanup = () => {
            if (active) capture(-1, '');
            active = false;
            this.removeEventListener('load', onLoad);
            this.removeEventListener('loadend', cleanup);
            if (xhrCleanupFns.get(this) === cleanup) {
              xhrCleanupFns.delete(this);
            }
          };
          xhrCleanupFns.set(this, cleanup);
          this.addEventListener('load', onLoad, { once: true });
          this.addEventListener('loadend', cleanup, { once: true });
        }
        try { origSend.call(this, body); }
        catch (error) {
          clearXhrListeners(this);
          throw error;
        }
      };

      XhrProto.open = hookedOpen;
      XhrProto.send = hookedSend;

      cleanupFns.push(() => {
        if (XhrProto.open === hookedOpen) {
          XhrProto.open = origOpen;
        }
        if (XhrProto.send === hookedSend) {
          XhrProto.send = origSend;
        }
      });
    }
  }

  function findRecentPerformanceTimedTextUrl(videoId: string): string {
    const { attempted, official } = ledgerFor(videoId);
    const excluded = (key: string) => attempted.has(key) || official?.key === key;
    let fallbackTlangDerivedWithPot = '';
    let fallbackWithoutPot = '';
    try {
      const entries = win.performance?.getEntriesByType?.('resource');
      if (!Array.isArray(entries) || entries.length === 0) return '';
      const pageOrigin = win.location?.origin || 'https://www.youtube.com';
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const rawName = entries[i]?.name;
        if (typeof rawName !== 'string' || !rawName) continue;
        try {
          const parsed = new URL(rawName, pageOrigin);
          if (parsed.origin !== pageOrigin) continue;
          if (
            !isTimedTextUrl(parsed.href) ||
            extractYoutubeVideoId(parsed.href) !== videoId
          ) {
            continue;
          }
          rememberPotForVideo(videoId, rawName);

          if (hasTranslatedTrackParam(parsed.href)) {
            if (parsed.searchParams.get('pot') && !fallbackTlangDerivedWithPot) {
              const derived = deriveBaseTimedTextUrlFromTlang(
                rawName,
                pageOrigin,
                videoId,
              );
              if (derived && !excluded(canonicalKey(derived))) {
                fallbackTlangDerivedWithPot = derived;
              }
            }
            continue;
          }

          if (excluded(canonicalKey(rawName))) {
            continue;
          }
          if (parsed.searchParams.get('pot')) {
            return rawName;
          }
          if (!fallbackWithoutPot) {
            fallbackWithoutPot = rawName;
          }
        } catch {
          continue;
        }
      }
    } catch {
      // Ignore performance inspection errors
    }
    return fallbackTlangDerivedWithPot || fallbackWithoutPot;
  }

  function selectPreferredPlayerCaptionTrack(
    tracks: readonly YoutubeCaptionTrackMeta[],
    activeOption: YoutubeActiveCaptionOption | null | undefined,
    originalCtx?: YoutubeOriginalAudioContext | null,
    hasManualOverride = false,
  ): YoutubeCaptionTrackMeta | undefined {
    const validTracks = tracks.filter((t) => Boolean(t?.baseUrl || t?.url));
    if (validTracks.length === 0) return undefined;

    const getTrackMeta = (t: YoutubeCaptionTrackMeta) => {
      const rawUrl = t.baseUrl ?? t.url ?? '';
      let urlVss = '';
      let urlLang = '';
      let urlKind = '';
      try {
        const parsed = new URL(rawUrl, 'https://www.youtube.com');
        urlVss =
          parsed.searchParams.get('vss_id') ??
          parsed.searchParams.get('vssId') ??
          '';
        urlLang = parsed.searchParams.get('lang') ?? '';
        urlKind = parsed.searchParams.get('kind') ?? '';
      } catch {
        // Ignore URL parse error
      }
      const vssId = String(t.vssId ?? t.vss_id ?? urlVss).trim();
      const rawLang = String(t.languageCode ?? urlLang).trim();
      const normalizedLang = normalizeYoutubeLangTag(rawLang || vssId);
      const primaryLang = extractPrimaryYoutubeLang(rawLang || vssId);
      const kind = String(t.kind ?? urlKind).trim().toLowerCase();
      return {
        vssId,
        rawLang,
        normalizedLang,
        primaryLang,
        kind,
        isAsr: kind === 'asr' || vssId.toLowerCase().startsWith('a.'),
      };
    };

    const matchOption = (
      opt: YoutubeActiveCaptionOption | null | undefined,
    ): YoutubeCaptionTrackMeta | undefined => {
      if (!opt || typeof opt !== 'object') return undefined;
      const optVssId = String(opt.vss_id ?? opt.vssId ?? '').trim();
      const optRawLang = String(
        opt.languageCode ?? opt.language_code ?? '',
      ).trim();
      const optNormLang = normalizeYoutubeLangTag(optRawLang || optVssId);
      const optPrimary = extractPrimaryYoutubeLang(optRawLang || optVssId);
      const optKind = String(opt.kind ?? '').trim().toLowerCase();

      if (optVssId) {
        const byVss = validTracks.find(
          (t) => getTrackMeta(t).vssId === optVssId,
        );
        if (byVss) return byVss;
      }
      if (optRawLang || optNormLang) {
        const byLangAndKind = validTracks.find((t) => {
          const meta = getTrackMeta(t);
          return (
            (meta.rawLang === optRawLang ||
              (optNormLang && meta.normalizedLang === optNormLang)) &&
            meta.kind === optKind
          );
        });
        if (byLangAndKind) return byLangAndKind;

        const byLang = validTracks.find((t) => {
          const meta = getTrackMeta(t);
          return (
            meta.rawLang === optRawLang ||
            (optNormLang && meta.normalizedLang === optNormLang)
          );
        });
        if (byLang) return byLang;
      }
      if (optPrimary) {
        const byPrimary = validTracks.find(
          (t) => getTrackMeta(t).primaryLang === optPrimary,
        );
        if (byPrimary) return byPrimary;
      }
      return undefined;
    };

    const pickBestForLanguage = (
      targetLang: string,
    ): YoutubeCaptionTrackMeta | undefined => {
      const targetNorm = normalizeYoutubeLangTag(targetLang);
      const targetPrimary = extractPrimaryYoutubeLang(targetLang);
      if (!targetPrimary) return undefined;

      const exactMatches = targetNorm
        ? validTracks.filter(
            (t) => getTrackMeta(t).normalizedLang === targetNorm,
          )
        : [];
      const exactManual = exactMatches.find((t) => !getTrackMeta(t).isAsr);
      if (exactManual) return exactManual;
      if (exactMatches.length > 0) return exactMatches[0];

      const primaryMatches = validTracks.filter(
        (t) => getTrackMeta(t).primaryLang === targetPrimary,
      );
      const primaryManual = primaryMatches.find((t) => !getTrackMeta(t).isAsr);
      if (primaryManual) return primaryManual;
      if (primaryMatches.length > 0) return primaryMatches[0];
      return undefined;
    };

    // 1. Per-video manual choice always wins for the current video
    if (hasManualOverride) {
      const manualMatch = matchOption(activeOption);
      if (manualMatch) return manualMatch;
    }

    // 2. When video's original spoken language is known (multi-audio / Auto-dubbed / serverDefaultTrack),
    //    follow the video's original language rather than YouTube's cross-video sticky caption memory.
    if (originalCtx?.originalPrimaryLang) {
      const activePrimary = activeOption
        ? extractPrimaryYoutubeLang(
            activeOption.languageCode ??
              activeOption.language_code ??
              activeOption.vss_id ??
              activeOption.vssId,
          )
        : '';
      if (activePrimary && activePrimary === originalCtx.originalPrimaryLang) {
        const sameLangActive = matchOption(activeOption);
        if (sameLangActive) return sameLangActive;
      }

      const byOriginalLang = pickBestForLanguage(originalCtx.originalLang);
      if (byOriginalLang) return byOriginalLang;

      if (
        originalCtx.defaultCaptionTrackIndex !== null &&
        originalCtx.defaultCaptionTrackIndex >= 0 &&
        originalCtx.defaultCaptionTrackIndex < tracks.length
      ) {
        const defaultIndexed = tracks[originalCtx.defaultCaptionTrackIndex];
        if (defaultIndexed && (defaultIndexed.baseUrl || defaultIndexed.url)) {
          return defaultIndexed;
        }
      }

      if (originalCtx.serverDefaultVssId || originalCtx.serverDefaultLang) {
        const byServerDefault = matchOption({
          vss_id: originalCtx.serverDefaultVssId || undefined,
          languageCode: originalCtx.serverDefaultLang || undefined,
        });
        if (byServerDefault) return byServerDefault;
      }
    }

    // 3. No original-audio metadata available -> respect active player track option if set
    const activeMatch = matchOption(activeOption);
    if (activeMatch) return activeMatch;

    // 4. When no active option is set, fall back to serverDefaultTrack caption hint before manual/first track
    if (originalCtx?.serverDefaultVssId || originalCtx?.serverDefaultLang) {
      const byServerDefault = matchOption({
        vss_id: originalCtx.serverDefaultVssId || undefined,
        languageCode: originalCtx.serverDefaultLang || undefined,
      });
      if (byServerDefault) return byServerDefault;
    }

    // 5. Otherwise prefer creator-uploaded manual caption track over ASR before falling back to first track
    return validTracks.find((t) => !getTrackMeta(t).isAsr) ?? validTracks[0];
  }

  function tryFallbackPlayerResponseFetch(
    videoId: string,
    opts: {
      allowRetryNewUrls?: boolean;
      forceManualSelection?: boolean;
      onlySignedPot?: boolean;
    } = {},
  ): void {
    const ledger = ledgerFor(videoId);
    const isManualFetch = Boolean(opts.forceManualSelection);
    if (!subtitlesEnabled || (!isManualFetch && Date.now() < ledger.cooldownUntil)) return;
    const onlySignedPot = Boolean(opts.onlySignedPot) && !isManualFetch;
    if (!isManualFetch && fallbackInFlightForVideo === videoId) return;

    const moviePlayer = doc.getElementById('movie_player') as YtPlayerElement | null;
    const playerResp = getPlayerResponseForVideo(moviePlayer, videoId);
    const originalCtx = resolveOriginalAudioContext(
      moviePlayer,
      playerResp,
      videoId,
    );

    const playerRespTracks =
      playerResp?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
    const mergedTracks = mergePlayerCaptionTracks(
      playerRespTracks,
      originalCtx.signedTracks,
    );

    const activeTrackOption =
      (isManualFetch ? manualSelectedCaptionOpt : null) ??
      getActiveCaptionOptionFromPlayer(moviePlayer);
    const exhausted = () => {
      let unservable = activeTrackOption?.is_servable === false;
      try {
        const server = moviePlayer?.getOption?.('captions', 'serverDefaultTrack') as YoutubeActiveCaptionOption | undefined;
        unservable ||= server?.is_servable === false;
      } catch { /* Optional player API. */ }
      if (!ledger.needsTranscript && !ledger.flights.size && (unservable || ledger.attempted.size > 0)) {
        tryRecoverTranscriptFallback(videoId);
      }
    };
    // An early player response can precede both tracks and live POT metadata.
    if (mergedTracks.length === 0) {
      exhausted();
      return;
    }
    const activeSig = getCaptionOptionSignature(activeTrackOption);
    if (activeSig && !lastKnownActiveCaptionSig) {
      lastKnownActiveCaptionSig = activeSig;
    }

    const selectedTrack = selectPreferredPlayerCaptionTrack(
      mergedTracks,
      activeTrackOption,
      originalCtx,
      isManualFetch || manualOverrideForVideo === videoId,
    );
    let candidateUrls = buildTrackFetchCandidates(
      selectedTrack,
      videoId,
      null,
      isManualFetch,
    );
    if (onlySignedPot) {
      candidateUrls = candidateUrls.filter((u) => Boolean(extractPotParamsFromUrl(u)));
    }
    if (candidateUrls.length === 0) {
      exhausted();
      return;
    }

    if (!isManualFetch) autoFetchAttemptedForVideo = videoId;

    if (isManualFetch) {
      selectionRevision += 1;
    }
    const reqGen = playbackGeneration;
    const reqSelRev = selectionRevision;
    const myToken = (fallbackInFlightToken += 1);
    fallbackInFlightForVideo = videoId;
    if (!isManualFetch) {
      fallbackCooldownUntil = Date.now() + FALLBACK_RETRY_COOLDOWN_MS;
    }

    if (!originalFetchRef) {
      if (fallbackInFlightToken === myToken) {
        fallbackInFlightForVideo = '';
      }
      tryRecoverTranscriptFallback(videoId);
      return;
    }

    void (async () => {
      let succeeded = false;
      try {
        for (const targetUrl of candidateUrls) {
          if (
            destroyed ||
            reqGen !== playbackGeneration ||
            reqSelRev !== selectionRevision
          ) {
            return;
          }
          succeeded = await tryTimedTextCandidate(videoId, targetUrl, reqGen, reqSelRev, { manual: isManualFetch });
          if (succeeded) return;
        }
      } finally {
        if (fallbackInFlightToken === myToken && fallbackInFlightForVideo === videoId) {
          fallbackInFlightForVideo = '';
        }
        if (!succeeded && reqGen === playbackGeneration && reqSelRev === selectionRevision) {
          tryRecoverTranscriptFallback(videoId);
        }
        // On F5 reload, `ytInitialPlayerResponse` (unsigned) often arrives before `movie_player.getAudioTrack()`
        // hydrates its signed `pot=` URLs. Schedule ONE bounded post-hydration check that ONLY fires if a
        // brand-new signed `pot=` URL appears later (never re-fetching unsigned or failed URLs).
        if (
          !succeeded &&
          !isManualFetch &&
          !destroyed &&
          reqGen === playbackGeneration &&
          currentVideoId === videoId &&
          !hasCapturedBaseTrackForVideo(videoId) &&
          ledger.signedAttempts.size === 0 &&
          unsignedHydrationRetryScheduledForVideo !== videoId
        ) {
          unsignedHydrationRetryScheduledForVideo = videoId;
          scheduleDeferredInitialRetry(
            videoId,
            Math.max(FALLBACK_RETRY_COOLDOWN_MS + 150, 1400),
            { onlySignedPot: true },
          );
        }
      }
    })();
  }

  function tryFetchInitialCaptionTrackIfMissing(
    videoId: string,
    opts: { allowRetryNewUrls?: boolean; onlySignedPot?: boolean } = {},
  ): void {
    if (!subtitlesEnabled || !videoId) {
      return;
    }
    promoteStashedTracksForVideo(videoId);
    if (hasCapturedBaseTrackForVideo(videoId)) return;
    const ledger = ledgerFor(videoId);
    if (ledger.needsTranscript) tryRecoverTranscriptFallback(videoId);
    if (Date.now() < ledger.cooldownUntil) return;
    if (ledger.cooldownUntil) {
      // A 429 suspended discovery, not the entire playback. Re-inspect metadata
      // on the next trigger but keep previously attempted keys out of rotation.
      ledger.cooldownUntil = 0;
      autoFetchAttemptedForVideo = '';
    }

    const effectiveOnlySignedPot = Boolean(opts.onlySignedPot ||
      (!opts.allowRetryNewUrls && autoFetchAttemptedForVideo === videoId));
    if (effectiveOnlySignedPot && ledger.signedAttempts.size >= MAX_SIGNED_ATTEMPTS_PER_VIDEO) return;
    if (fallbackInFlightForVideo === videoId) {
      if (opts.allowRetryNewUrls) {
        scheduleDeferredInitialRetry(videoId, 200, { allowRetryNewUrls: true });
      }
      return;
    }
    if (opts.allowRetryNewUrls && Date.now() < fallbackCooldownUntil) {
      scheduleDeferredInitialRetry(
        videoId,
        Math.max(40, fallbackCooldownUntil - Date.now() + 20),
        { allowRetryNewUrls: true },
      );
      return;
    }

    // 1. Prefer reverse-scanning PerformanceResourceTiming for YouTube's signed `pot=` timedtext URL
    //    (skipping URLs that already failed, while allowing newly appeared `pot=` URLs after CC toggle).
    const perfTimedTextUrl = ledger.signedAttempts.size < MAX_SIGNED_ATTEMPTS_PER_VIDEO
      ? findRecentPerformanceTimedTextUrl(videoId) : '';
    const perfUrlUsable =
      Boolean(perfTimedTextUrl) &&
      ((!effectiveOnlySignedPot && ledger.signedAttempts.size === 0) || Boolean(extractPotParamsFromUrl(perfTimedTextUrl)));
    if (perfUrlUsable && originalFetchRef) {
      const perfCandidates: string[] = [];
      const perfBasePrimary = extractPrimaryYoutubeLang(
        extractBaseLangFromTimedTextUrl(perfTimedTextUrl),
      );
      let origLockLang = '';
      if (manualOverrideForVideo !== videoId && perfBasePrimary) {
        const moviePlayer = doc.getElementById('movie_player') as YtPlayerElement | null;
        const playerResp = getPlayerResponseForVideo(moviePlayer, videoId);
        const originalCtx = resolveOriginalAudioContext(
          moviePlayer,
          playerResp,
          videoId,
        );
        if (
          originalCtx.originalPrimaryLang &&
          originalCtx.originalPrimaryLang !== perfBasePrimary
        ) {
          const mergedTracks = mergePlayerCaptionTracks(
            playerResp?.captions?.playerCaptionsTracklistRenderer
              ?.captionTracks ?? [],
            originalCtx.signedTracks,
          );
          const preferredOrig = selectPreferredPlayerCaptionTrack(
            mergedTracks,
            null,
            originalCtx,
            false,
          );
          const preferredOrigPrimary = extractPrimaryYoutubeLang(
            preferredOrig?.languageCode ??
              preferredOrig?.vssId ??
              extractBaseLangFromTimedTextUrl(
                preferredOrig?.baseUrl ?? preferredOrig?.url ?? '',
              ),
          );
          if (preferredOrigPrimary === originalCtx.originalPrimaryLang) {
            for (const origUrl of buildTrackFetchCandidates(
              preferredOrig,
              videoId,
              extractPotParamsFromUrl(perfTimedTextUrl),
            )) {
              if (!effectiveOnlySignedPot || extractPotParamsFromUrl(origUrl)) {
                perfCandidates.push(origUrl);
              }
            }
            if (perfCandidates.length > 0) {
              origLockLang = originalCtx.originalPrimaryLang;
            }
          }
        }
      }
      if (
        !ledger.attempted.has(canonicalKey(perfTimedTextUrl)) &&
        !perfCandidates.includes(perfTimedTextUrl) &&
        (!effectiveOnlySignedPot || Boolean(extractPotParamsFromUrl(perfTimedTextUrl)))
      ) {
        perfCandidates.push(perfTimedTextUrl);
      }

      if (perfCandidates.length > 0) {
        const reqGen = playbackGeneration;
        const reqSelRev = selectionRevision;
        const myToken = (fallbackInFlightToken += 1);
        autoFetchAttemptedForVideo = videoId;
        fallbackInFlightForVideo = videoId;
        fallbackCooldownUntil = Date.now() + FALLBACK_RETRY_COOLDOWN_MS;

        void (async () => {
          let succeeded = false;
          try {
            for (const candidateUrl of perfCandidates) {
              if (
                destroyed ||
                reqGen !== playbackGeneration ||
                reqSelRev !== selectionRevision ||
                hasCapturedBaseTrackForVideo(videoId)
              ) {
                return;
              }
              const isOrigCandidate = Boolean(origLockLang) && candidateUrl !== perfTimedTextUrl;
              succeeded = await tryTimedTextCandidate(videoId, candidateUrl, reqGen, reqSelRev, {
                performance: !isOrigCandidate,
                lockOriginalPrimary: isOrigCandidate ? origLockLang : undefined,
              });
              if (succeeded) return;
            }
          } finally {
            if (
              fallbackInFlightToken === myToken &&
              fallbackInFlightForVideo === videoId
            ) {
              fallbackInFlightForVideo = '';
            }
            if (
              !succeeded &&
              !destroyed &&
              reqGen === playbackGeneration &&
              reqSelRev === selectionRevision &&
              autoFetchAttemptedForVideo === videoId &&
              !hasCapturedBaseTrackForVideo(videoId)
            ) {
              autoFetchAttemptedForVideo = '';
              tryFallbackPlayerResponseFetch(videoId, {
                ...opts,
                onlySignedPot: effectiveOnlySignedPot,
              });
            }
          }
        })();
        return;
      }
    }

    // 2. Fallback to playerResponse + signed `getAudioTrack().captionTracks`
    tryFallbackPlayerResponseFetch(videoId, {
      ...opts,
      onlySignedPot: effectiveOnlySignedPot,
    });
  }

  function emitPlayheadTick(video: HTMLVideoElement, seeked = false): void {
    const vid = pageVideoId();
    if (!vid) return;
    syncActiveVideoId(vid);
    postBridgeMessage({
      source: BRAND.ytBridgeSourceMain,
      type: 'playhead-tick',
      videoId: vid,
      currentTimeMs: Math.max(0, Math.round((video.currentTime || 0) * 1000)),
      paused: Boolean(video.paused),
      ...(seeked ? { seeked: true } : {}),
    });
  }

  function bindActiveVideo(): void {
    // The source keeps firing timeupdate events after adoption into the PiP document.
    if (pipPlayer.getVideoMode() === 'moved') return;
    const candidate =
      doc.querySelector<PipCapableVideoElement>('video.html5-main-video') ??
      doc.querySelector<PipCapableVideoElement>('video');
    if (candidate === boundVideo) return;

    detachVideoListeners?.();
    detachVideoListeners = null;
    boundVideo = candidate;
    if (!candidate) return;

    const onMediaEvent = () => emitPlayheadTick(candidate, false);
    const onSeekEvent = () => emitPlayheadTick(candidate, true);
    const syncEvents = ['timeupdate', 'play', 'pause', 'loadedmetadata'];
    const seekEvents = ['seeking', 'seeked'];
    for (const evt of syncEvents) {
      candidate.addEventListener(evt, onMediaEvent);
    }
    for (const evt of seekEvents) {
      candidate.addEventListener(evt, onSeekEvent);
    }
    detachVideoListeners = () => {
      for (const evt of syncEvents) {
        candidate.removeEventListener(evt, onMediaEvent);
      }
      for (const evt of seekEvents) {
        candidate.removeEventListener(evt, onSeekEvent);
      }
    };
    emitPlayheadTick(candidate, false);
  }

  function createActiveUnderlineBar(): SVGRectElement {
    const ns = 'http://www.w3.org/2000/svg';
    const bar = doc.createElementNS(ns, 'rect');
    bar.setAttribute('data-margin-active-bar', 'true');
    bar.setAttribute('x', '5');
    bar.setAttribute('y', '24.2');
    bar.setAttribute('width', '18');
    bar.setAttribute('height', '2.6');
    bar.setAttribute('rx', '1.3');
    bar.setAttribute('fill', '#ff0033');
    return bar;
  }

  function applyNativeIconSvgSizing(svg: SVGSVGElement): void {
    svg.setAttribute('viewBox', '0 0 28 28');
    svg.setAttribute('width', '28');
    svg.setAttribute('height', '28');
    svg.setAttribute('aria-hidden', 'true');
    Object.assign(svg.style, {
      width: '28px',
      height: '28px',
      minWidth: '28px',
      minHeight: '28px',
      padding: '0px',
      margin: '0px',
      display: 'block',
      overflow: 'visible',
      pointerEvents: 'none',
    });
  }

  function createPipButtonIcon(active: boolean): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    applyNativeIconSvgSizing(svg);

    const frame = doc.createElementNS(ns, 'rect');
    frame.setAttribute('x', '3.5');
    frame.setAttribute('y', '5.5');
    frame.setAttribute('width', '21');
    frame.setAttribute('height', '16');
    frame.setAttribute('rx', '2.4');
    frame.setAttribute('fill', 'none');
    frame.setAttribute('stroke', '#ffffff');
    frame.setAttribute('stroke-width', '2');

    const inset = doc.createElementNS(ns, 'rect');
    inset.setAttribute('x', '13.8');
    inset.setAttribute('y', '13');
    inset.setAttribute('width', '8');
    inset.setAttribute('height', '5.8');
    inset.setAttribute('rx', '1.2');
    inset.setAttribute('fill', '#ffffff');

    const lines = doc.createElementNS(ns, 'path');
    lines.setAttribute('d', 'M7.2 10.2h5.8M7.2 14h4.2');
    lines.setAttribute('stroke', '#ffffff');
    lines.setAttribute('stroke-width', '1.8');
    lines.setAttribute('stroke-linecap', 'round');

    svg.append(frame, inset, lines);
    if (active) {
      svg.appendChild(createActiveUnderlineBar());
    }
    return svg;
  }

  function createSubtitleToggleIcon(active: boolean): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    applyNativeIconSvgSizing(svg);

    const box = doc.createElementNS(ns, 'rect');
    box.setAttribute('x', '3.5');
    box.setAttribute('y', '5.5');
    box.setAttribute('width', '21');
    box.setAttribute('height', '16');
    box.setAttribute('rx', '2.4');
    box.setAttribute('fill', 'none');
    box.setAttribute('stroke', '#ffffff');
    box.setAttribute('stroke-width', '2');

    const line1 = doc.createElementNS(ns, 'path');
    line1.setAttribute('d', 'M7.5 11.2h13');
    line1.setAttribute('stroke', '#ffffff');
    line1.setAttribute('stroke-width', '2');
    line1.setAttribute('stroke-linecap', 'round');

    const line2 = doc.createElementNS(ns, 'path');
    line2.setAttribute('d', 'M7.5 15.8h9.5');
    line2.setAttribute('stroke', 'rgba(255, 255, 255, 0.9)');
    line2.setAttribute('stroke-width', '2');
    line2.setAttribute('stroke-linecap', 'round');

    svg.append(box, line1, line2);
    if (active) {
      svg.appendChild(createActiveUnderlineBar());
    }
    return svg;
  }

  function ensureControlsStylesheet(): void {
    if (doc.getElementById(YOUTUBE_CONTROLS_STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = YOUTUBE_CONTROLS_STYLE_ID;
    style.textContent = /* css */ `
      button#${SUBTITLE_TOGGLE_BUTTON_ID}.ytp-button,
      button#${PIP_BUTTON_ID}.ytp-button {
        width: 48px !important;
        min-width: 48px !important;
        height: 100% !important;
        padding: 0 !important;
        margin: 0 !important;
        border: none !important;
        background: transparent !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        flex: 0 0 48px !important;
        box-sizing: border-box !important;
        vertical-align: top !important;
        opacity: 0.92;
        transition: opacity 120ms ease;
      }
      .ytp-delhi-modern button#${SUBTITLE_TOGGLE_BUTTON_ID}.ytp-button,
      .ytp-delhi-modern button#${PIP_BUTTON_ID}.ytp-button {
        width: 44px !important;
        min-width: 44px !important;
        flex: 0 0 44px !important;
      }
      .ytp-big-mode button#${SUBTITLE_TOGGLE_BUTTON_ID}.ytp-button,
      .ytp-big-mode button#${PIP_BUTTON_ID}.ytp-button {
        width: 54px !important;
        min-width: 54px !important;
        flex: 0 0 54px !important;
      }
      button#${SUBTITLE_TOGGLE_BUTTON_ID}.ytp-button:hover,
      button#${PIP_BUTTON_ID}.ytp-button:hover,
      button#${SUBTITLE_TOGGLE_BUTTON_ID}.ytp-button[aria-pressed="true"],
      button#${PIP_BUTTON_ID}.ytp-button[aria-pressed="true"] {
        opacity: 1;
      }
      button#${SUBTITLE_TOGGLE_BUTTON_ID}.ytp-button:focus-visible,
      button#${PIP_BUTTON_ID}.ytp-button:focus-visible {
        outline: 2px solid currentColor !important;
        outline-offset: -4px !important;
      }
      button#${SUBTITLE_TOGGLE_BUTTON_ID}.ytp-button > svg,
      button#${PIP_BUTTON_ID}.ytp-button > svg {
        width: 28px !important;
        height: 28px !important;
        min-width: 28px !important;
        min-height: 28px !important;
        max-width: 28px !important;
        max-height: 28px !important;
        padding: 0 !important;
        margin: 0 !important;
        flex: 0 0 28px !important;
        box-sizing: content-box !important;
        display: block !important;
        overflow: visible !important;
        pointer-events: none !important;
      }
      .ytp-big-mode button#${SUBTITLE_TOGGLE_BUTTON_ID}.ytp-button > svg,
      .ytp-big-mode button#${PIP_BUTTON_ID}.ytp-button > svg {
        width: 34px !important;
        height: 34px !important;
        min-width: 34px !important;
        min-height: 34px !important;
        max-width: 34px !important;
        max-height: 34px !important;
        flex: 0 0 34px !important;
      }
    `;
    (doc.head ?? doc.documentElement)?.appendChild(style);
  }

  function styleYtpControlButton(button: HTMLButtonElement): void {
    button.className = 'ytp-button';
    button.type = 'button';
    Object.assign(button.style, {
      appearance: 'none',
      background: 'transparent',
      border: 'none',
      cursor: 'pointer',
      width: '48px',
      flex: '0 0 48px',
      height: '100%',
      padding: '0px',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      boxSizing: 'border-box',
      verticalAlign: 'top',
    });
  }

  function ensurePlayerButtons(): void {
    if (!isPlaybackPage()) return;
    const rightControls = doc.querySelector<HTMLElement>('.ytp-right-controls');
    if (!rightControls) return;

    ensureControlsStylesheet();

    const targetContainer =
      rightControls.querySelector<HTMLElement>('.ytp-right-controls-left') ??
      rightControls;

    let subBtn = doc.getElementById(
      SUBTITLE_TOGGLE_BUTTON_ID,
    ) as HTMLButtonElement | null;
    if (!subBtn) {
      subBtn = doc.createElement('button');
      subBtn.id = SUBTITLE_TOGGLE_BUTTON_ID;
      styleYtpControlButton(subBtn);
      subBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (isolatedInvalidated) {
          postBridgeMessage({
            source: BRAND.ytBridgeSourceMain,
            type: 'main-controller-ready',
          });
          return;
        }
        if (!ev.isTrusted) return;
        subtitlesEnabled = !subtitlesEnabled;
        if (!subtitlesEnabled) cancelTranscriptRecovery();
        syncPlayerButtons();
        postBridgeMessage({
          source: BRAND.ytBridgeSourceMain,
          type: 'subtitle-toggle-request',
          enabled: subtitlesEnabled,
        });
        if (subtitlesEnabled && currentVideoId) {
          tryFetchInitialCaptionTrackIfMissing(currentVideoId, {
            allowRetryNewUrls: true,
          });
        }
      });
    }

    let pipBtn = doc.getElementById(PIP_BUTTON_ID) as HTMLButtonElement | null;
    if (!pipBtn) {
      pipBtn = doc.createElement('button');
      pipBtn.id = PIP_BUTTON_ID;
      styleYtpControlButton(pipBtn);
      pipBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        void pipPlayer.toggle();
      });
    }

    if (subBtn.parentElement !== targetContainer) {
      targetContainer.insertBefore(subBtn, targetContainer.firstElementChild);
    }
    if (pipBtn.parentElement !== targetContainer || pipBtn.previousElementSibling !== subBtn) {
      targetContainer.insertBefore(pipBtn, subBtn.nextElementSibling);
    }

    syncPlayerButtons();
  }

  function syncPlayerButtons(): void {
    const isZh = (doc.documentElement.lang || 'en').toLowerCase().startsWith('zh');

    const subBtn = doc.getElementById(
      SUBTITLE_TOGGLE_BUTTON_ID,
    ) as HTMLButtonElement | null;
    if (subBtn) {
      const flag = subtitlesEnabled ? 'true' : 'false';
      if (subBtn.dataset.marginActive !== flag) {
        subBtn.dataset.marginActive = flag;
        subBtn.replaceChildren(createSubtitleToggleIcon(subtitlesEnabled));
      }
      let label = isZh ? 'Margin 双语字幕：已开启' : 'Margin Bilingual Subtitles: On';
      if (!subtitlesEnabled) label = isZh ? 'Margin 双语字幕：已关闭' : 'Margin Bilingual Subtitles: Off';
      else if (acquisitionStatus === 'transcript-fallback') label += isZh ? '（视频转录稿恢复）' : ' (Transcript Recovery)';
      else if (acquisitionStatus === 'unavailable') {
        label = isZh ? 'Margin 双语字幕：YouTube 字幕暂不可用' : 'Margin Bilingual Subtitles: YouTube Captions Unavailable';
      }
      syncToggleAttributes(subBtn, flag, label);
    }

    const pipBtn = doc.getElementById(PIP_BUTTON_ID) as HTMLButtonElement | null;
    if (pipBtn) {
      const pipActive = pipPlayer.isActive();
      const flag = pipActive ? 'true' : 'false';
      if (pipBtn.dataset.marginPipActive !== flag) {
        pipBtn.dataset.marginPipActive = flag;
        pipBtn.replaceChildren(createPipButtonIcon(pipActive));
      }
      const label = isZh
        ? pipActive ? '关闭 Margin 双语画中画' : '开启 Margin 双语画中画'
        : pipActive ? 'Close Margin Bilingual PiP' : 'Open Margin Bilingual PiP';
      syncToggleAttributes(pipBtn, flag, label);
    }
  }

  function syncToggleAttributes(button: HTMLButtonElement, flag: string, label: string): void {
    if (button.title !== label) button.title = label;
    if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
    if (button.getAttribute('aria-pressed') !== flag) button.setAttribute('aria-pressed', flag);
  }

  function syncNativeCaptionStyleFromPlayer(force = false): void {
    if (destroyed) return;
    const moviePlayer = doc.getElementById('movie_player') as
      | (HTMLElement & { getSubtitlesUserSettings?: () => unknown })
      | null;
    let livePlayerSettings: unknown = null;
    try {
      livePlayerSettings = moviePlayer?.getSubtitlesUserSettings?.() ?? null;
    } catch {
      livePlayerSettings = null;
    }
    const nextTheme = readLocalYoutubeCaptionTheme(win, doc, livePlayerSettings);
    if (force || !areYoutubeNativeThemesEqual(lastBroadcastedTheme, nextTheme)) {
      lastBroadcastedTheme = nextTheme;
      postBridgeMessage({
        source: BRAND.ytBridgeSourceMain,
        type: 'native-caption-style-update',
        theme: nextTheme,
      });
    }
  }

  function handlePlayerStyleInteraction(event: Event): void {
    if (destroyed) return;
    const target = event.target as HTMLElement | null;
    if (
      target &&
      typeof target.closest === 'function' &&
      !target.closest('#movie_player, .html5-video-player, .ytp-popup, .ytp-settings-menu')
    ) {
      return;
    }

    const isActivationEvent =
      event.type === 'click' ||
      (event.type === 'keyup' &&
        ((event as KeyboardEvent).key === 'Enter' ||
          (event as KeyboardEvent).key === ' '));

    const clickedCaptionMenuItem = Boolean(
      isActivationEvent &&
        target &&
        typeof target.closest === 'function' &&
        target.closest('.ytp-settings-menu .ytp-menuitem, .ytp-panel-menu .ytp-menuitem'),
    );
    const clickedCcToggle = Boolean(
      isActivationEvent &&
        target &&
        typeof target.closest === 'function' &&
        target.closest('.ytp-subtitles-button'),
    );

    const moviePlayerForCaptionCheck = doc.getElementById(
      'movie_player',
    ) as YtPlayerElement | null;
    const prevCaptionSig = getCaptionOptionSignature(
      getActiveCaptionOptionFromPlayer(moviePlayerForCaptionCheck),
    );

    const clickedVideoId = currentVideoId;
    const clickedGen = playbackGeneration;

    if (clickedCaptionMenuItem) {
      // Capture phase runs before YouTube applies a menu selection, including
      // a choice made before the first configured probe.
      if (!currentVideoId) syncActiveVideoId(resolveActiveYoutubeVideoId());
      probeAudio(false);
      lastCaptionMenuInteractionAt = Date.now();
      captionSigBeforeMenuClick = prevCaptionSig;
    }

    const raf =
      win.requestAnimationFrame?.bind(win) ??
      ((cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16));
    raf(() => {
      if (!destroyed) syncNativeCaptionStyleFromPlayer(false);
    });
    if (pendingThemeTimer !== null) {
      clearTimeout(pendingThemeTimer);
    }
    pendingThemeTimer = setTimeout(() => {
      pendingThemeTimer = null;
      syncNativeCaptionStyleFromPlayer(false);
      if (
        clickedCaptionMenuItem &&
        clickedVideoId &&
        clickedGen === playbackGeneration &&
        currentVideoId === clickedVideoId
      ) {
        probeAudio(false);
        const nextMp = doc.getElementById('movie_player') as YtPlayerElement | null;
        const nextOpt = getActiveCaptionOptionFromPlayer(nextMp);
        const nextSig = getCaptionOptionSignature(nextOpt);
        if (nextSig && nextSig !== prevCaptionSig) {
          manualOverrideForVideo = clickedVideoId;
          manualSelectedCaptionOpt = nextOpt;
          lockedOriginalPrimaryLangForVideo = '';
          selectionRevision += 1;
          lastKnownActiveCaptionSig = nextSig;
          // If YouTube served the newly chosen manual track from internal cache without firing a network request,
          // check shortly after and fetch the user's manually chosen track if `latestSourceTrackUrl` still differs
          // by full track identity (vssId / lang / kind / name).
          const scheduledGen = playbackGeneration;
          const scheduledSelRev = selectionRevision;
          scheduleTrackedTimeout(() => {
            if (
              destroyed ||
              scheduledGen !== playbackGeneration ||
              scheduledSelRev !== selectionRevision ||
              currentVideoId !== clickedVideoId ||
              !subtitlesEnabled
            ) {
              return;
            }
            if (!doesTrackUrlMatchCaptionOption(latestSourceTrackUrl, nextOpt)) {
              tryFallbackPlayerResponseFetch(clickedVideoId, {
                allowRetryNewUrls: true,
                forceManualSelection: true,
              });
            }
          }, 260);
        } else if (nextSig) {
          lastKnownActiveCaptionSig = nextSig;
        }
      }
    }, 65);

    if ((clickedCcToggle || clickedCaptionMenuItem) && subtitlesEnabled && currentVideoId) {
      const targetVid = currentVideoId;
      scheduleTrackedTimeout(() => {
        if (
          currentVideoId === targetVid &&
          !hasCapturedBaseTrackForVideo(targetVid)
        ) {
          tryFetchInitialCaptionTrackIfMissing(targetVid, {
            allowRetryNewUrls: true,
          });
        }
      }, 650);
    }
  }

  function handleCaptionStorageEvent(event: StorageEvent): void {
    if (!event.key || event.key === YOUTUBE_CAPTION_STORAGE_KEY) {
      syncNativeCaptionStyleFromPlayer(false);
    }
  }

  function scanPage(): void {
    if (destroyed) return;
    syncActiveVideoId(pageVideoId());
    // Keep listening to the PiP source. A browse-page preview is not a replacement video.
    if (!isPlaybackPage() && pipPlayer.getVideoMode() && pipPlayer.isActive()) return;

    ensurePlayerButtons();
    bindActiveVideo();
    pipPlayer.handleVideoCheck();
    syncNativeCaptionStyleFromPlayer(false);

    if (subtitlesEnabled && currentVideoId) {
      const targetVid = currentVideoId;
      if (ledgers.get(targetVid)?.needsTranscript) tryRecoverTranscriptFallback(targetVid);
      scheduleTrackedTimeout(() => {
        if (currentVideoId === targetVid) {
          tryFetchInitialCaptionTrackIfMissing(currentVideoId);
        }
      }, 900);
    }
  }

  function scheduleScan(): void {
    if (destroyed || scanPending) return;
    scanPending = true;
    const raf =
      win.requestAnimationFrame?.bind(win) ??
      ((cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16));
    raf(() => {
      scanPending = false;
      scanPage();
    });
  }

  function handleNavigation(): void {
    const nextVideoId = pageVideoId();
    if (nextVideoId !== currentVideoId && pipPlayer.isActive()) {
      void pipPlayer.close();
    }
    syncActiveVideoId(nextVideoId);
    scheduleScan();
    scheduleTrackedTimeout(scheduleScan, 450);
  }

  function handleWindowMessage(event: MessageEvent): void {
    if (destroyed || !validYoutubeMessage(event, win, BRAND.ytBridgeSourceIsolated, bridgeNonce)) return;
    const data = event.data as Partial<YoutubeMainBridgeMessage> | null;
    if (!data || typeof data !== 'object') return;
    if (data.source !== BRAND.ytBridgeSourceIsolated) return;

    if (data.type === 'isolated-context-invalidated') {
      if (
        data.instanceId &&
        activeIsolatedInstanceId &&
        data.instanceId !== activeIsolatedInstanceId
      ) {
        return;
      }
      activeIsolatedInstanceId = '';
      isolatedInvalidated = true;
      subtitleSettings = undefined;
      subtitlesEnabled = false;
      cancelTranscriptRecovery();
      pipPlayer.clearCueImmediately();
      if (pipPlayer.isActive()) {
        void pipPlayer.close();
      }
      syncPlayerButtons();
      return;
    }

    if (data.type === 'active-cue-update' && data.cue) {
      pipPlayer.updateCue(data.cue);
      return;
    }

    if (data.type === 'request-active-captions') {
      const activeVid = pageVideoId() || (isPlaybackPage() ? data.videoId : '');
      if (!activeVid) return;
      syncActiveVideoId(activeVid, { broadcastPromoted: false });
      replayCapturedTracksForVideo(activeVid);
      if (subtitlesEnabled) {
        tryFetchInitialCaptionTrackIfMissing(activeVid);
      }
      return;
    }

    if (data.type === 'subtitle-config-update' && data.settings) {
      if (activeIsolatedInstanceId && bridgeNonce !== event.data.nonce) return;
      bridgeNonce = event.data.nonce;
      isolatedInvalidated = false;
      if (data.instanceId) {
        activeIsolatedInstanceId = data.instanceId;
      }
      subtitleSettings = data.settings;
      subtitlesEnabled = Boolean(subtitleSettings.youtubeAutoEnable);
      if (!subtitlesEnabled) cancelTranscriptRecovery();
      // The global native language is for planning. Active cues carry PiP's effective target.
      const { targetLang: _nativeLanguage, ...pipSettings } = subtitleSettings;
      pipPlayer.updateSettings(pipSettings);
      syncPlayerButtons();
      syncNativeCaptionStyleFromPlayer(true);

      const activeVid = pageVideoId();
      if (activeVid) {
        syncActiveVideoId(activeVid, { broadcastPromoted: false });
        startAudioProbes();
      }
      replayCapturedTracksForVideo(activeVid);

      if (subtitlesEnabled && activeVid) {
        tryFetchInitialCaptionTrackIfMissing(activeVid);
      }
    }
  }

  function start(): void {
    if (destroyed) return;
    installNetworkHooks();

    win.addEventListener('message', handleWindowMessage);
    win.addEventListener('yt-navigate-finish', handleNavigation);
    win.addEventListener('yt-page-data-updated', scheduleScan);
    win.addEventListener('popstate', handleNavigation);
    win.addEventListener('storage', handleCaptionStorageEvent);
    doc.addEventListener('click', handlePlayerStyleInteraction, true);
    doc.addEventListener('keyup', handlePlayerStyleInteraction, true);

    cleanupFns.push(() => {
      win.removeEventListener('message', handleWindowMessage);
      win.removeEventListener('yt-navigate-finish', handleNavigation);
      win.removeEventListener('yt-page-data-updated', scheduleScan);
      win.removeEventListener('popstate', handleNavigation);
      win.removeEventListener('storage', handleCaptionStorageEvent);
      doc.removeEventListener('click', handlePlayerStyleInteraction, true);
      doc.removeEventListener('keyup', handlePlayerStyleInteraction, true);
    });

    const attachObserver = () => {
      if (destroyed || playerObserver || !doc.documentElement) return;
      playerObserver = new MutationObserver(() => {
        if (!doc.getElementById(PIP_BUTTON_ID) || !boundVideo?.isConnected) {
          scheduleScan();
        }
      });
      playerObserver.observe(doc.documentElement, {
        childList: true,
        subtree: true,
      });
    };

    if (doc.readyState === 'loading') {
      doc.addEventListener(
        'DOMContentLoaded',
        () => {
          attachObserver();
          scheduleScan();
        },
        { once: true },
      );
    } else {
      attachObserver();
    }

    scheduleScan();
    postBridgeMessage({
      source: BRAND.ytBridgeSourceMain,
      type: 'main-controller-ready',
    });
  }

  function refresh(): void {
    if (destroyed) return;
    activeIsolatedInstanceId = '';
    postBridgeMessage({ source: BRAND.ytBridgeSourceMain, type: 'main-controller-ready' });
    syncActiveVideoId(pageVideoId());
    scheduleScan();
  }

  function getCapturedTracksSnapshot(): CapturedTrackRecord[] {
    const byUrl = new Map<string, CapturedTrackRecord>();
    for (const rec of capturedTracksByUrl.values()) {
      byUrl.set(rec.trackUrl, {
        ...rec,
        events: rec.events.map((ev) => ({ ...ev })),
      });
    }
    for (const perVideo of stashedTracksByVideoId.values()) {
      for (const rec of perVideo.values()) {
        if (!byUrl.has(rec.trackUrl)) {
          byUrl.set(rec.trackUrl, {
            ...rec,
            events: rec.events.map((ev) => ({ ...ev })),
          });
        }
      }
    }
    return Array.from(byUrl.values());
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    cancelTranscriptRecovery();
    ledgers.clear();
    playbackGeneration += 1;
    selectionRevision += 1;
    clearDeferredRetryTimer();
    if (pendingThemeTimer !== null) {
      clearTimeout(pendingThemeTimer);
      pendingThemeTimer = null;
    }
    for (const timer of pendingTimers) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
    playerObserver?.disconnect();
    playerObserver = null;
    detachVideoListeners?.();
    detachVideoListeners = null;
    boundVideo = null;
    for (const fn of cleanupFns.splice(0)) {
      try {
        fn();
      } catch {
        // Ignore cleanup failure
      }
    }
    doc.getElementById(YOUTUBE_CONTROLS_STYLE_ID)?.remove();
    doc.getElementById(SUBTITLE_TOGGLE_BUTTON_ID)?.remove();
    doc.getElementById(PIP_BUTTON_ID)?.remove();
    pipPlayer.destroy();
  }

  return {
    start,
    refresh,
    destroy,
    getPipPlayer: () => pipPlayer,
    getCapturedTracksSnapshot,
  };
}

export function shouldAutoBootMainEntry(
  win: Window | undefined = typeof window !== 'undefined' ? window : undefined,
  chromeRef: { runtime?: { id?: string } } | undefined = typeof globalThis.chrome !==
  'undefined'
    ? globalThis.chrome
    : undefined,
): boolean {
  if (!win || typeof document === 'undefined') {
    return false;
  }
  // Never auto-boot MAIN-world controller inside ISOLATED content-script world
  if (Boolean(chromeRef?.runtime?.id)) {
    return false;
  }
  if (win.top !== win) return false;
  const host = win.location?.hostname?.toLowerCase() ?? '';
  return host === 'youtube.com' || host.endsWith('.youtube.com');
}

export function bootYoutubeMainEntry(
  win: Window = window,
): YoutubeMainController {
  const winRecord = win as unknown as Record<
    string,
    YoutubeMainController | undefined
  >;
  const existing = winRecord[MAIN_CONTROLLER_KEY];
  let initialCapturedTracks: CapturedTrackRecord[] | undefined;
  if (existing) {
    try {
      initialCapturedTracks = existing.getCapturedTracksSnapshot?.();
    } catch {
      initialCapturedTracks = undefined;
    }
    try {
      existing.destroy();
    } catch {
      // Ignore teardown errors on stale controller
    }
  }
  const controller = createYoutubeMainController({
    hostWindow: win,
    hostDocument: win.document,
    initialCapturedTracks,
  });
  Object.defineProperty(win, MAIN_CONTROLLER_KEY, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: controller,
  });
  controller.start();
  return controller;
}

if (shouldAutoBootMainEntry()) {
  bootYoutubeMainEntry(window);
}
