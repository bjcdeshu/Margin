import { BRAND } from '@shared/brand';
import type {
  MarginActiveCueState,
  SubtitleCue,
  SubtitleSettings,
  SubtitleStylePreset,
  SubtitleTranslationTint,
  YoutubeCaptionTrackRecord,
  YoutubeMainBridgeMessage,
  YoutubeNativeCaptionTheme,
} from '@shared/types';

export const PIP_BUTTON_ID = `${BRAND.cssPrefix}-youtube-pip-button`;
export const SUBTITLE_TOGGLE_BUTTON_ID = `${BRAND.cssPrefix}-youtube-subtitle-button`;
export const PIP_NOTICE_HOST_ID = `${BRAND.cssPrefix}-youtube-pip-notice-host`;
export const YOUTUBE_CONTROLS_STYLE_ID = `${BRAND.cssPrefix}-youtube-controls-css`;
export const YOUTUBE_CAPTION_STORAGE_KEY = 'yt-player-caption-display-settings';
export const PIP_CLEAR_DELAY_MS = 120;
export const PIP_NOTICE_DURATION_MS = 4_200;

const SUBTITLE_CJK_FALLBACK_SC =
  '"PingFang SC", "Hiragino Sans GB", "MiSans", "HarmonyOS Sans SC", "Noto Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif';
const SUBTITLE_CJK_FALLBACK_TC =
  '"PingFang TC", "Heiti TC", "Microsoft JhengHei UI", "Microsoft JhengHei", "Noto Sans TC", sans-serif';
const SUBTITLE_CJK_FALLBACK_JA =
  '"Hiragino Sans", "Yu Gothic UI", "Yu Gothic", "Meiryo", "Noto Sans JP", sans-serif';
const SUBTITLE_CJK_FALLBACK_KO =
  '"Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", sans-serif';

const CJK_FONT_FALLBACK = SUBTITLE_CJK_FALLBACK_SC;

const RTL_SUBTITLE_PRIMARY_LANGS = new Set([
  'ar',
  'he',
  'iw',
  'fa',
  'ur',
  'ps',
  'dv',
  'yi',
]);

const LOCALE_SPECIFIC_CJK_FONT_RE =
  /^(?:pingfang|hiragino|misans|harmonyos sans|heiti|stheiti|stxihei|stsong|stkaiti|stfangsong|songti|kaiti|fangsong|yu gothic|yugothic|yu mincho|yumincho|meiryo|ms p?(?:gothic|mincho)|bizin|biz udp?(?:gothic|mincho)|osaka|malgun gothic|apple sd gothic|apple ligothic|lihei|dotum|gulim|batang|gungsuh|nanum|microsoft yahei|microsoft jhenghei|dengxian|simhei|simsun|nsimsun|pmingliu|mingliu|dfkai|wenquanyi|source han (?:sans|serif)|noto (?:sans|serif) (?:cjk|sc|tc|hk|jp|kr|mono cjk))\b/i;

const NON_ASCII_CJK_FONT_NAME_RE =
  /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/;

/**
 * Canonicalizes subtitle target language codes to clean BCP-47 tags
 * (`'zh-CN'`, `'zh-TW'`, `'ja'`, `'ko'`, `'en'`, `'ar'`, etc.).
 * Returns `''` for `'auto'` or empty strings; defaults to `'zh-CN'` when `undefined` / `null`.
 */
export function normalizeSubtitleTargetLang(raw: unknown): string {
  if (raw === undefined || raw === null) {
    return 'zh-CN';
  }
  if (typeof raw !== 'string') {
    return '';
  }
  const cleaned = raw.trim().replace(/_/g, '-');
  if (!cleaned) return '';

  const lower = cleaned.toLowerCase();
  if (lower === 'auto') return '';

  if (
    lower === 'zh' ||
    lower === 'zh-cn' ||
    lower === 'zh-sg' ||
    lower === 'zh-my' ||
    lower === 'zh-hans' ||
    lower.startsWith('zh-hans-') ||
    lower === 'cmn-hans'
  ) {
    return 'zh-CN';
  }

  if (
    lower === 'zh-tw' ||
    lower === 'zh-hk' ||
    lower === 'zh-mo' ||
    lower === 'zh-hant' ||
    lower.startsWith('zh-hant-') ||
    lower === 'cmn-hant'
  ) {
    return 'zh-TW';
  }

  if (lower === 'ja' || lower === 'jp' || lower === 'ja-jp') {
    return 'ja';
  }

  if (lower === 'ko' || lower === 'kr' || lower === 'ko-kr') {
    return 'ko';
  }

  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(cleaned)) {
    return '';
  }

  const parts = cleaned.split('-');
  return parts
    .map((part, idx) => {
      if (idx === 0) return part.toLowerCase();
      if (part.length === 4 && /^[a-z]+$/i.test(part)) {
        return part[0].toUpperCase() + part.slice(1).toLowerCase();
      }
      if (
        (part.length === 2 && /^[a-z]+$/i.test(part)) ||
        (part.length === 3 && /^[0-9]+$/.test(part))
      ) {
        return part.toUpperCase();
      }
      return part.toLowerCase();
    })
    .join('-');
}

export function resolveSubtitleTargetDir(bcp47: string): 'rtl' | 'ltr' {
  const primary = (bcp47 || '').trim().toLowerCase().split(/[-_]/)[0] || '';
  return RTL_SUBTITLE_PRIMARY_LANGS.has(primary) ? 'rtl' : 'ltr';
}

type CueLanguages = Pick<MarginActiveCueState, 'sourceLang' | 'targetLang' | 'reversed'>;

export function resolveSlotLanguages(cue: CueLanguages): { upper: string; lower: string } {
  const source = normalizeSubtitleTargetLang(normalizeYoutubeLangTag(cue.sourceLang));
  const target = normalizeSubtitleTargetLang(cue.targetLang);
  return cue.reversed === true ? { upper: target, lower: source } : { upper: source, lower: target };
}

export function resolveSubtitleCjkFallbackForLang(bcp47: string): string {
  const canonical = normalizeSubtitleTargetLang(bcp47 || '');
  const lower = (canonical || bcp47 || '').trim().toLowerCase();
  if (
    canonical === 'zh-TW' ||
    lower.startsWith('zh-tw') ||
    lower.startsWith('zh-hk') ||
    lower.startsWith('zh-mo') ||
    lower.includes('hant')
  ) {
    return SUBTITLE_CJK_FALLBACK_TC;
  }
  if (canonical === 'ja' || lower === 'jp' || lower.startsWith('ja-')) {
    return SUBTITLE_CJK_FALLBACK_JA;
  }
  if (canonical === 'ko' || lower === 'kr' || lower.startsWith('ko-')) {
    return SUBTITLE_CJK_FALLBACK_KO;
  }
  return SUBTITLE_CJK_FALLBACK_SC;
}

export function buildTranslatedSubtitleFontFamilyCss(
  baseFontFamilyCss: string,
  targetLang?: string,
): string {
  const normalizedLang = normalizeSubtitleTargetLang(targetLang);
  const cjkTail = resolveSubtitleCjkFallbackForLang(normalizedLang);
  const keptPrefix: string[] = [];
  const seenLower = new Set<string>();

  for (const rawToken of (baseFontFamilyCss || '').split(',')) {
    const token = rawToken.trim();
    if (!token) continue;
    const unquoted = token
      .replace(/^['"]+|['"]+$/g, '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
    if (!unquoted) continue;
    if (
      unquoted === 'sans-serif' ||
      unquoted === 'system-ui' ||
      unquoted === 'ui-sans-serif' ||
      LOCALE_SPECIFIC_CJK_FONT_RE.test(unquoted) ||
      NON_ASCII_CJK_FONT_NAME_RE.test(unquoted)
    ) {
      continue;
    }
    if (!seenLower.has(unquoted)) {
      seenLower.add(unquoted);
      keptPrefix.push(token);
    }
  }

  if (keptPrefix.length === 0) {
    keptPrefix.push('"YouTube Noto"', 'Roboto', 'Arial');
  }

  return `${keptPrefix.join(', ')}, ${cjkTail}`;
}

export const DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME: YoutubeNativeCaptionTheme = {
  textColorCss: 'rgba(255, 255, 255, 1)',
  bgColorCss: 'rgba(8, 8, 8, 0.75)',
  windowBgCss: 'rgba(8, 8, 8, 0)',
  textShadowCss: 'none',
  fontFamilyCss: `"YouTube Noto", Roboto, Arial, ${CJK_FONT_FALLBACK}`,
  fontVariantCss: 'normal',
  fontScaleMultiplier: 1,
};

export interface YoutubeDomSegmentStyle {
  color?: string;
  backgroundColor?: string;
  windowBackgroundColor?: string;
  textShadow?: string;
  fontFamily?: string;
  fontVariant?: string;
}

export type YoutubeIsolatedToMainMessage =
  | {
      source: typeof BRAND.ytBridgeSourceIsolated;
      type: 'active-cue-update';
      cue: MarginActiveCueState;
    }
  | {
      source: typeof BRAND.ytBridgeSourceIsolated;
      type: 'subtitle-config-update';
      settings: SubtitleSettings;
      instanceId?: string;
    }
  | {
      source: typeof BRAND.ytBridgeSourceIsolated;
      type: 'request-active-captions';
      videoId?: string;
    }
  | {
      source: typeof BRAND.ytBridgeSourceIsolated;
      type: 'isolated-context-invalidated';
      instanceId?: string;
    };

export type YoutubeExtendedBridgeMessage =
  | (YoutubeMainBridgeMessage & { seeked?: boolean })
  | YoutubeIsolatedToMainMessage
  | {
      source: typeof BRAND.ytBridgeSourceMain;
      type: 'subtitle-toggle-request';
      enabled: boolean;
    }
  | {
      source: typeof BRAND.ytBridgeSourceMain;
      type: 'native-caption-style-update';
      theme: YoutubeNativeCaptionTheme;
    }
  | {
      source: typeof BRAND.ytBridgeSourceMain;
      type: 'main-controller-ready';
    };

export function normalizeYoutubeLangTag(raw?: string | null): string {
  let value = String(raw ?? '').trim();
  if (!value) return '';
  // Strip YouTube vssId prefix (`a.ja`, `t.en`, `.en-US`) and numeric/track suffixes (`ja.4`, `en-US.10`, `.en.CC1`)
  value = value.replace(/^(?:a\.|t\.|\.)/i, '').split('.')[0] ?? '';
  value = value.replace(/_/g, '-').trim().toLowerCase();
  if (!value || value === 'auto' || value === 'und') return '';
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(value)) return '';
  return value;
}

export function extractPrimaryYoutubeLang(raw?: string | null): string {
  return normalizeYoutubeLangTag(raw).split('-')[0] ?? '';
}

export function isProvisionalYoutubeTrack(track: Partial<YoutubeCaptionTrackRecord>): boolean {
  return track.provisional === true || track.sourceKind === 'modern-transcript' ||
    track.sourceKind === 'legacy-transcript';
}

export const TRANSCRIPT_SCHEMA_VERSION = 2;

export function isStaleYoutubeTranscript(track: Partial<YoutubeCaptionTrackRecord>): boolean {
  return isProvisionalYoutubeTrack(track) && track.transcriptSchemaVersion !== TRANSCRIPT_SCHEMA_VERSION;
}

export function isYoutubePlaybackPath(path: string): boolean {
  return path === '/watch' || /^\/(?:live|shorts|embed)\//.test(path);
}

// YouTube keeps the previous watch tree (including its video-id) on browse pages.
// Only an active detached player should extend the old playback session there.
export function hasDetachedYoutubePlayback(win: Window, doc: Document): boolean {
  const pip = win.documentPictureInPicture?.window;
  return Boolean((pip && !pip.closed) || doc.pictureInPictureElement ||
    doc.querySelector('.ytp-player-minimized, ytd-app[miniplayer-is-active], ytd-miniplayer[active], ytd-miniplayer:not([hidden]) #movie_player'));
}

export function extractYoutubeVideoId(urlLike: string): string {
  if (!urlLike) return '';
  try {
    const parsed = new URL(urlLike, 'https://www.youtube.com');
    const vParam = parsed.searchParams.get('v');
    if (vParam) return vParam;

    const pathMatch = /^\/(?:live|shorts|embed)\/([A-Za-z0-9_-]{6,})/.exec(
      parsed.pathname,
    );
    if (pathMatch?.[1]) return pathMatch[1];
  } catch {
    // Ignore malformed URLs
  }
  return '';
}

export function isTimedTextUrl(urlLike: string): boolean {
  if (!urlLike) return false;
  try {
    const parsed = new URL(urlLike, 'https://www.youtube.com');
    return (
      parsed.pathname.includes('/api/timedtext') ||
      parsed.pathname.endsWith('/timedtext')
    );
  } catch {
    return urlLike.includes('/api/timedtext');
  }
}

export function extractTimedTextTrackIdentity(trackUrl?: string): string {
  if (!trackUrl) return '';
  try {
    const parsed = new URL(trackUrl, 'https://www.youtube.com');
    const vssId =
      parsed.searchParams.get('vss_id') ??
      parsed.searchParams.get('vssId') ??
      '';
    const kind = parsed.searchParams.get('kind') ?? '';
    const name = parsed.searchParams.get('name') ?? '';
    const lang = parsed.searchParams.get('lang') ?? '';
    const tlang = parsed.searchParams.get('tlang') ?? '';
    const trackId = parsed.searchParams.get('track_id') ?? parsed.searchParams.get('trackId') ?? '';
    return JSON.stringify([parsed.searchParams.get('v'), vssId, kind, name, lang, tlang, trackId]);
  } catch {
    return '';
  }
}

function hashCueContentFnv1a(cues: readonly SubtitleCue[]): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];
    const entry = `${cue.tStartMs}:${cue.dDurationMs}:${cue.text}\n`;
    for (let j = 0; j < entry.length; j += 1) {
      hash ^= entry.charCodeAt(j);
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return (hash >>> 0).toString(36);
}

export function buildSourceTrackFingerprint(
  videoId: string,
  langCode: string,
  cues: readonly SubtitleCue[],
  trackUrl?: string,
): string {
  const firstStart = cues[0]?.tStartMs ?? 0;
  const lastStart = cues[cues.length - 1]?.tStartMs ?? 0;
  const trackIdentity = extractTimedTextTrackIdentity(trackUrl);
  const contentHash = hashCueContentFnv1a(cues);
  return `${videoId}::${langCode || 'auto'}::${trackIdentity}::${cues.length}::${firstStart}::${lastStart}::${contentHash}`;
}

const HTML_ENTITY_MAP: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  shy: '',
  lrm: '',
  rlm: '',
  zwsp: '',
};

export function decodeSubtitleEntities(raw: string): string {
  return String(raw ?? '').replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g,
    (full, entity: string) => {
      if (entity.startsWith('#x') || entity.startsWith('#X')) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(code) &&
          code > 0 &&
          code <= 0x10ffff &&
          (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : full;
      }
      if (entity.startsWith('#')) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) &&
          code > 0 &&
          code <= 0x10ffff &&
          (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : full;
      }
      const mapped = HTML_ENTITY_MAP[entity.toLowerCase()];
      return mapped !== undefined ? mapped : full;
    },
  );
}

const CDATA_WRAPPER_RE = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
const RUBY_RT_BLOCK_RE =
  /<rt\b[^<>]*>[\s\S]*?(?:<\/\s*rt\s*>|(?=<\/\s*ruby\s*>|<rt\b))/gi;
const RUBY_RP_BLOCK_RE =
  /<rp\b[^<>]*>[\s\S]*?(?:<\/\s*rp\s*>|(?=<\/\s*ruby\s*>|<rt\b|<rp\b))/gi;
const SUBTITLE_BR_TAG_RE =
  /<br\b(?:(?:[\s;]+|(?<=["']))[a-zA-Z_:][\w:.-]*(?:\s*=\s*(?:"[^<>"]*"|'[^<>']*'|[^\s"'<>\/=;]+))?)*\s*\/?>/gi;
// R1 widen timestamps conservatively (fraction optional ONLY with 3 parts, so prose "<10:30>" is kept)
const WEBVTT_TIMESTAMP_TAG_RE =
  /<\d{1,3}:\d{2}:\d{2}(?:[.,]\d{1,6})?>|<\d{1,3}:\d{2}[.,]\d{1,6}>/g;
const ASS_OVERRIDE_BLOCK_RE = /\{\\[a-zA-Z0-9][^}\n]*\}/g;
const SUBTITLE_CLOSE_TAG_RE =
  /<\/\s*(?:b|i|u|s|strong|em|small|big|sub|sup|mark|font|span|ruby|c|v|lang|rt|rp)\s*>/gi;
const SUBTITLE_VOICE_OR_LANG_OPEN_TAG_RE =
  /<(?:v|lang)\b(?:\.[^\s.<>\/]+)*(?:\s+(?:(?!&&|\|\|)[^<>\r\n])*)?\s*\/?>/gi;
const SUBTITLE_INLINE_OPEN_TAG_RE =
  /<(?:b|i|u|s|strong|em|small|big|sub|sup|mark|font|span|ruby|c|rt|rp)\b(?:\.[^\s.<>\/=;]+)*(?:(?:[\s;]+|(?<=["']))[a-zA-Z_:][\w:.-]*(?:\s*=\s*(?:"[^<>"]*"|'[^<>']*'|[^\s"'<>\/=;]+))?)*\s*\/?>/gi;

// R2 known X vendor tags (open/close, attrs bounded). Require >=2 lowercase letters after "X-" so math "<X-Y>", "<X-1>" survive.
const X_VENDOR_TAG_RE =
  /<\/?X-[a-z]{2,}[A-Za-z0-9]*(?:-[A-Za-z0-9]+)*(?:\s[^<>]{0,4096})?>/g;
// Single-colon XML namespace only (spares C++ `std::vector`)
const SUBTITLE_VENDOR_TAG_NAME_SRC = String.raw`[A-Za-z][\w.-]*(?:(?<!:):(?!:)[A-Za-z][\w.-]*)?`;
// Unspaced `=` attribute key-value only (spares `template <typename T = int>` and `Box<T = string>`)
const SUBTITLE_VENDOR_ATTR_KV_SRC = String.raw`[A-Za-z_][\w:.-]*=(?:"[^"<>]*"|'[^'<>]*'|[^\s"'<>=]+)`;
// R3 hyphen-letter / single-colon-ns names WITH >=1 unspaced attr (<tt:span style="s1">, <x-foo a=1>)
const VENDOR_ATTR_TAG_RE = new RegExp(
  String.raw`<(?:[A-Za-z]\w*(?:-[A-Za-z]\w*)+|[A-Za-z][\w.-]*(?<!:):(?!:)[A-Za-z][\w.-]*)(?:\s+${SUBTITLE_VENDOR_ATTR_KV_SRC})+\s*\/?>`,
  'g',
);
// R4 any letter-start tag with >=2 unspaced attrs (NOT >=1: `template<typename T=int>` / `template<char C='a'>` must survive)
const MULTI_ATTR_TAG_RE = new RegExp(
  String.raw`<${SUBTITLE_VENDOR_TAG_NAME_SRC}(?:\s+${SUBTITLE_VENDOR_ATTR_KV_SRC}){2,}\s*\/?>`,
  'g',
);
// R5 self-closing XML tags
const SELF_CLOSING_TAG_RE = new RegExp(
  String.raw`<${SUBTITLE_VENDOR_TAG_NAME_SRC}(?:\s+${SUBTITLE_VENDOR_ATTR_KV_SRC})*\s*\/>`,
  'g',
);
// R6 paired generic XML/vendor tags (collect closer names -> strip matching openers without &&/|| -> strip closers)
const PAIRED_CLOSE_ANY_RE = new RegExp(
  String.raw`<\/\s*(${SUBTITLE_VENDOR_TAG_NAME_SRC})\s*>`,
  'g',
);
const PAIRED_OPEN_ANY_RE = new RegExp(
  String.raw`<(${SUBTITLE_VENDOR_TAG_NAME_SRC})(\s+[^<>]{0,2048})?>`,
  'g',
);

function stripPairedVendorSubtitleTags(input: string): string {
  if (!input.includes('</')) return input;
  const closers = new Set<string>();
  for (const match of input.matchAll(PAIRED_CLOSE_ANY_RE)) {
    if (match[1]) closers.add(match[1]);
  }
  if (closers.size === 0) return input;
  const withoutOpeners = input.replace(
    PAIRED_OPEN_ANY_RE,
    (full, name: string, attrs?: string) =>
      closers.has(name) && !(attrs && /&&|\|\|/.test(attrs)) ? '' : full,
  );
  return withoutOpeners.replace(PAIRED_CLOSE_ANY_RE, '');
}

function stripSubtitleTagLayer(input: string, brReplacement: string): string {
  const afterAllowlist = input
    .replace(CDATA_WRAPPER_RE, '$1')
    .replace(RUBY_RT_BLOCK_RE, '')
    .replace(RUBY_RP_BLOCK_RE, '')
    .replace(SUBTITLE_BR_TAG_RE, brReplacement)
    .replace(WEBVTT_TIMESTAMP_TAG_RE, '')
    .replace(ASS_OVERRIDE_BLOCK_RE, '')
    .replace(SUBTITLE_CLOSE_TAG_RE, '')
    .replace(SUBTITLE_VOICE_OR_LANG_OPEN_TAG_RE, '')
    .replace(SUBTITLE_INLINE_OPEN_TAG_RE, '')
    .replace(X_VENDOR_TAG_RE, '')
    .replace(VENDOR_ATTR_TAG_RE, '')
    .replace(MULTI_ATTR_TAG_RE, '')
    .replace(SELF_CLOSING_TAG_RE, '');
  return stripPairedVendorSubtitleTags(afterAllowlist);
}

export interface SanitizeSubtitleMarkupOptions {
  /**
   * When true, preserves intentional `\n` line breaks and converts `<br>` tags into `\n`.
   */
  preserveLineBreaks?: boolean;
  /**
   * When false, preserves leading/trailing single spaces (for raw rolling-cue fragments).
   * Defaults to `true`.
   */
  trim?: boolean;
}

/**
 * Surgically strips SRT/WebVTT/HTML/SRV3/ASS subtitle formatting markup and decodes HTML/XML entities
 * while preserving legitimate code/math angle brackets (`vector<int>`, `Map<string, number>`, `a < b && c > d`).
 */
export function sanitizeSubtitleMarkup(
  raw: unknown,
  options?: SanitizeSubtitleMarkupOptions,
): string {
  if (raw === null || raw === undefined) return '';
  const source = String(raw);
  if (!source) return '';

  const preserveLineBreaks = Boolean(options?.preserveLineBreaks);
  const brReplacement = preserveLineBreaks ? '\n' : ' ';

  const firstPass = stripSubtitleTagLayer(source, brReplacement);
  const decoded = decodeSubtitleEntities(firstPass);
  const cleaned = stripSubtitleTagLayer(decoded, brReplacement).replace(
    /[\u200B-\u200D\uFEFF]/g,
    '',
  );

  if (preserveLineBreaks) {
    return cleaned
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[\t\f\v ]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n')
      .trim();
  }

  const collapsed = cleaned
    .replace(/\r?\n/g, ' ')
    .replace(/[\t\f\v ]+/g, ' ');
  return options?.trim === false ? collapsed : collapsed.trim();
}

/**
 * Cleans subtitle cue text while preserving intentional internal line breaks.
 */
export function cleanPipCueText(value: unknown): string {
  return sanitizeSubtitleMarkup(value, { preserveLineBreaks: true });
}

export const HAS_KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HIRAGANA = /[\u3040-\u309F\p{Script=Hiragana}]/u;
const KATAKANA = /[\u30A0-\u30FF\u31F0-\u31FF\uFF66-\uFF9F\p{Script=Katakana}]/u;

function normalizeForEcho(text: string): string {
  return text.normalize('NFKC').replace(/[\s\p{P}\p{Cf}]/gu, '');
}

const SUBTITLE_URL = /^(?:https?:\/\/|www\.)\S+$/i;

function stripSurroundingPunctuation(text: string): string {
  return text.replace(/^[\p{P}\s]+|(?<![\p{P}\s])[\p{P}\s]+$/gu, '');
}

function canRemainUntranslated(text: string): boolean {
  const normalized = text.normalize('NFKC').trim();
  if (/^[\p{P}\p{S}\s]{1,12}$/u.test(normalized)) return true;
  const value = stripSurroundingPunctuation(normalized);
  if (/^[\p{N}\p{P}\p{Sc}+\s−]+$/u.test(value) && /\p{N}/u.test(value)) return true;
  if (SUBTITLE_URL.test(value)) return true;

  // Bound this exception to short names, brands and acronyms. A sentence
  // containing a capitalized name still needs a translation.
  if (value.length > 64) return false;
  const words = value.split(/\s+/);
  return words.length <= 4 && words.every(word =>
    /^(?:\p{Lu}|[a-z](?=[A-Z]))[\p{L}\p{M}\p{N}'’.-]*$/u.test(word),
  );
}

const CJK_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u;

function containsCjkProse(source: string, text: string, primary: string): boolean {
  if (!CJK_SCRIPT.test(text) || /^(?:zh|ja|ko|yue|cmn|wuu|nan|hak|gan)$/.test(primary) ||
      (primary !== 'en' && !CJK_SCRIPT.test(source)) || SUBTITLE_URL.test(stripSurroundingPunctuation(text))) return false;
  // Embedded Chinese clauses can leak into otherwise fluent English. A name
  // such as 北京大学 has no grammatical particle between its Han characters.
  if (primary === 'en' && /\p{Script=Han}[的了着过]\p{Script=Han}/u.test(text)) return true;
  const letters = text.match(/\p{L}/gu) ?? [];
  return letters.length > 0 && letters.filter(c => CJK_SCRIPT.test(c)).length * 2 >= letters.length;
}

// A model may correct ASR in Japanese instead of translating. Equality alone
// misses these rewrites. Check Han-only echoes too, ignoring punctuation and
// width differences, without guessing the language of individual Kanji.
export function isUsableSubtitleTranslation(source: string, translated: string, target: string): boolean {
  const clean = sanitizeSubtitleMarkup(translated);
  if (!clean) return false;
  const sourceText = sanitizeSubtitleMarkup(source);
  const primary = extractPrimaryYoutubeLang(normalizeSubtitleTargetLang(target));
  const outputKey = normalizeForEcho(clean);
  const sourceKey = normalizeForEcho(sourceText);
  if (primary !== 'zh') {
    if (containsCjkProse(sourceText, clean, primary)) return false;
    return outputKey.toLowerCase() !== sourceKey.toLowerCase() ||
      (canRemainUntranslated(sourceText) && canRemainUntranslated(clean));
  }
  if (outputKey === sourceKey) return false;

  // Allow one decorative の and embedded Katakana names only when the
  // surrounding translation contributes new Han characters.
  const hiragana = HIRAGANA.test(clean);
  const katakana = KATAKANA.test(clean);
  if (!hiragana && !katakana) return true;
  if (hiragana && HIRAGANA.test(clean.replace(/([\u4E00-\u9FFF])の(?=[\u4E00-\u9FFF])/u, '$1'))) return false;
  const newHan = new Set((clean.match(/[\u4E00-\u9FFF]/gu) ?? []).filter(c => !sourceText.includes(c)));
  if (newHan.size < 2) return false;
  if (!katakana) return true;
  const letters = clean.normalize('NFKC').match(/\p{L}/gu) ?? [];
  return letters.filter(c => KATAKANA.test(c)).length < letters.length * 0.65;
}

function toFiniteOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function clampFontSizePercent(value: unknown, fallback = 70): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(160, Math.max(40, Math.round(num)));
}

export function normalizeSubtitleStylePreset(
  value: unknown,
): SubtitleStylePreset {
  if (value === 'cinema-outline' || value === 'warm-paper') {
    return value;
  }
  return 'youtube-native';
}

export function normalizeBgOpacityOverride(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, Math.round(n)));
}

export function normalizeTranslationTint(value: unknown): SubtitleTranslationTint {
  if (value === 'warm-ivory' || value === 'amber' || value === 'cyan') {
    return value;
  }
  return 'follow';
}

const YOUTUBE_NAMED_COLORS: Readonly<Record<string, [number, number, number]>> = {
  white: [255, 255, 255],
  yellow: [255, 255, 0],
  green: [0, 255, 0],
  cyan: [0, 255, 255],
  blue: [0, 0, 255],
  magenta: [255, 0, 255],
  red: [255, 0, 0],
  black: [8, 8, 8],
};

function parseYoutubeColorToRgba(
  rawColor: unknown,
  fallbackRgb: [number, number, number],
): { rgb: [number, number, number]; embeddedAlpha: number | null } {
  if (typeof rawColor !== 'string') {
    return { rgb: fallbackRgb, embeddedAlpha: null };
  }
  const trimmed = rawColor.trim().toLowerCase();
  if (!trimmed) {
    return { rgb: fallbackRgb, embeddedAlpha: null };
  }

  const named = YOUTUBE_NAMED_COLORS[trimmed];
  if (named) {
    return { rgb: named, embeddedAlpha: null };
  }

  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0] + hex[0], 16);
      const g = Number.parseInt(hex[1] + hex[1], 16);
      const b = Number.parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) / 255 : null;
      if ([r, g, b].every(Number.isFinite)) {
        return { rgb: [r, g, b], embeddedAlpha: a };
      }
    } else if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      const a =
        hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : null;
      if ([r, g, b].every(Number.isFinite)) {
        return { rgb: [r, g, b], embeddedAlpha: a };
      }
    }
  }

  const rgbaMatch =
    /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/.exec(
      trimmed,
    );
  if (rgbaMatch) {
    const r = Math.min(255, Math.max(0, Math.round(Number(rgbaMatch[1]))));
    const g = Math.min(255, Math.max(0, Math.round(Number(rgbaMatch[2]))));
    const b = Math.min(255, Math.max(0, Math.round(Number(rgbaMatch[3]))));
    let alpha: number | null = null;
    if (rgbaMatch[4] !== undefined) {
      const rawA = rgbaMatch[4];
      const parsedA = rawA.endsWith('%')
        ? Number(rawA.slice(0, -1)) / 100
        : Number(rawA);
      if (Number.isFinite(parsedA)) {
        alpha = Math.min(1, Math.max(0, parsedA));
      }
    }
    if ([r, g, b].every(Number.isFinite)) {
      return { rgb: [r, g, b], embeddedAlpha: alpha };
    }
  }

  return { rgb: fallbackRgb, embeddedAlpha: null };
}

function normalizeYoutubeOpacity(raw: unknown, fallback: number): number {
  if (raw === null || raw === undefined || raw === '') {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  if (n < 0) return 0;
  if (n > 1) {
    return Math.min(1, Math.max(0, n / 100));
  }
  return n;
}

function formatRgbaCss(rgb: [number, number, number], alpha: number): string {
  const safeAlpha = Math.round(Math.min(1, Math.max(0, alpha)) * 1000) / 1000;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${safeAlpha})`;
}

function resolveYoutubeCharEdgeShadow(
  edgeRaw: unknown,
  effectiveBgAlpha: number,
): string {
  const key =
    typeof edgeRaw === 'number'
      ? String(edgeRaw)
      : typeof edgeRaw === 'string'
        ? edgeRaw.trim().toLowerCase().replace(/[\s_-]+/g, '')
        : '0';

  if (key === '1' || key === 'dropshadow') {
    return '2px 2px 3px rgba(34, 34, 34, 0.92), 0 1px 4px rgba(0, 0, 0, 0.85)';
  }
  if (key === '2' || key === 'raised') {
    return '-1px -1px 0 #222222, 1px 1px 2px rgba(0, 0, 0, 0.92)';
  }
  if (key === '3' || key === 'depressed') {
    return '1px 1px 0 rgba(204, 204, 204, 0.88), -1px -1px 1px #111111';
  }
  if (key === '4' || key === 'uniform' || key === 'outline') {
    return '-1.2px -1.2px 0 rgba(0, 0, 0, 0.94), 1.2px -1.2px 0 rgba(0, 0, 0, 0.94), -1.2px 1.2px 0 rgba(0, 0, 0, 0.94), 1.2px 1.2px 0 rgba(0, 0, 0, 0.94), 0 1px 3px rgba(0, 0, 0, 0.85)';
  }

  // When background strip is transparent (`< 12%`) and no edge was chosen, apply subtle readability shadow
  if (effectiveBgAlpha < 0.12) {
    return '0 1px 3px rgba(0, 0, 0, 0.9), 0 0 5px rgba(0, 0, 0, 0.78)';
  }
  return 'none';
}

function resolveYoutubeFontFamily(fontFamilyRaw: unknown): {
  fontFamilyCss: string;
  fontVariantCss: string;
} {
  const code = Number(fontFamilyRaw);
  switch (code) {
    case 1:
      return {
        fontFamilyCss: `"Courier New", Courier, "Nimbus Mono L", monospace, ${CJK_FONT_FALLBACK}`,
        fontVariantCss: 'normal',
      };
    case 2:
      return {
        fontFamilyCss: `"Times New Roman", Times, Georgia, serif, ${CJK_FONT_FALLBACK}`,
        fontVariantCss: 'normal',
      };
    case 3:
      return {
        fontFamilyCss: `"DejaVu Sans Mono", "Lucida Console", Monaco, Consolas, monospace, ${CJK_FONT_FALLBACK}`,
        fontVariantCss: 'normal',
      };
    case 5:
      return {
        fontFamilyCss: `"Comic Sans MS", Impact, fantasy, ${CJK_FONT_FALLBACK}`,
        fontVariantCss: 'normal',
      };
    case 6:
      return {
        fontFamilyCss: `"Monotype Corsiva", "URW Chancery L", "Apple Chancery", cursive, ${CJK_FONT_FALLBACK}`,
        fontVariantCss: 'normal',
      };
    case 7:
      return {
        fontFamilyCss: `Arial, Helvetica, Verdana, ${CJK_FONT_FALLBACK}`,
        fontVariantCss: 'small-caps',
      };
    default:
      return {
        fontFamilyCss: DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME.fontFamilyCss,
        fontVariantCss: 'normal',
      };
  }
}

function resolveYoutubeFontScaleMultiplier(incrementRaw: unknown): number {
  if (incrementRaw === null || incrementRaw === undefined || incrementRaw === '') {
    return 1;
  }
  const inc = Number(incrementRaw);
  if (!Number.isFinite(inc)) return 1;
  const exactSteps: Readonly<Record<string, number>> = {
    '-2': 0.5,
    '-1': 0.75,
    '0': 1,
    '1': 1.5,
    '2': 2,
    '3': 2.25,
    '4': 2.5,
  };
  const key = String(Math.round(inc * 100) / 100);
  if (exactSteps[key] !== undefined) {
    return exactSteps[key];
  }
  return Math.round(Math.min(2.5, Math.max(0.5, Math.pow(2, inc / 2))) * 1000) / 1000;
}

function unwrapYoutubeCaptionSettingsRecord(
  raw: unknown,
): Record<string, unknown> | null {
  if (!raw) return null;
  let candidate: unknown = raw;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed) return null;
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }
  const obj = candidate as Record<string, unknown>;
  if ('data' in obj && obj.data !== undefined && obj.data !== null) {
    const unwrapped = unwrapYoutubeCaptionSettingsRecord(obj.data);
    if (unwrapped) return unwrapped;
  }
  return obj;
}

/**
 * Parses YouTube's native `⚙ -> Subtitles/CC -> Options` display settings from either
 * `moviePlayer.getSubtitlesUserSettings()`, `localStorage['yt-player-caption-display-settings']`,
 * or live `.ytp-caption-segment` / `.caption-window` inline styles.
 */
export function parseYoutubeNativeCaptionSettings(
  rawSettingsOrStorage: unknown,
  fallbackDomStyle?: Partial<YoutubeDomSegmentStyle> | null,
): YoutubeNativeCaptionTheme {
  const record = unwrapYoutubeCaptionSettingsRecord(rawSettingsOrStorage);

  if (record && Object.keys(record).length > 0) {
    const parsedFg = parseYoutubeColorToRgba(record.color, [255, 255, 255]);
    const fgAlpha = normalizeYoutubeOpacity(
      record.textOpacity,
      parsedFg.embeddedAlpha ?? 1,
    );

    const parsedBg = parseYoutubeColorToRgba(record.background, [8, 8, 8]);
    const bgAlpha = normalizeYoutubeOpacity(
      record.backgroundOpacity,
      parsedBg.embeddedAlpha ?? 0.75,
    );

    const parsedWin = parseYoutubeColorToRgba(record.windowColor, [8, 8, 8]);
    const winAlpha = normalizeYoutubeOpacity(
      record.windowOpacity,
      parsedWin.embeddedAlpha ?? 0,
    );

    const textShadowCss = resolveYoutubeCharEdgeShadow(
      record.charEdgeStyle,
      bgAlpha,
    );
    const { fontFamilyCss, fontVariantCss } = resolveYoutubeFontFamily(
      record.fontFamily,
    );
    const fontScaleMultiplier = resolveYoutubeFontScaleMultiplier(
      record.fontSizeIncrement,
    );

    return {
      textColorCss: formatRgbaCss(parsedFg.rgb, fgAlpha),
      bgColorCss: formatRgbaCss(parsedBg.rgb, bgAlpha),
      windowBgCss: formatRgbaCss(parsedWin.rgb, winAlpha),
      textShadowCss,
      fontFamilyCss,
      fontVariantCss,
      fontScaleMultiplier,
    };
  }

  if (fallbackDomStyle) {
    const hasDomValues = Boolean(
      fallbackDomStyle.color ||
        fallbackDomStyle.backgroundColor ||
        fallbackDomStyle.windowBackgroundColor ||
        fallbackDomStyle.textShadow ||
        fallbackDomStyle.fontFamily,
    );
    if (hasDomValues) {
      const parsedFg = parseYoutubeColorToRgba(
        fallbackDomStyle.color,
        [255, 255, 255],
      );
      const parsedBg = parseYoutubeColorToRgba(
        fallbackDomStyle.backgroundColor,
        [8, 8, 8],
      );
      const parsedWin = parseYoutubeColorToRgba(
        fallbackDomStyle.windowBackgroundColor,
        [8, 8, 8],
      );
      const bgAlpha = parsedBg.embeddedAlpha ?? 0.75;
      const shadow =
        fallbackDomStyle.textShadow && fallbackDomStyle.textShadow !== 'none'
          ? fallbackDomStyle.textShadow
          : bgAlpha < 0.12
            ? '0 1px 3px rgba(0, 0, 0, 0.9), 0 0 5px rgba(0, 0, 0, 0.78)'
            : 'none';
      return {
        textColorCss: formatRgbaCss(parsedFg.rgb, parsedFg.embeddedAlpha ?? 1),
        bgColorCss: formatRgbaCss(parsedBg.rgb, bgAlpha),
        windowBgCss: formatRgbaCss(parsedWin.rgb, parsedWin.embeddedAlpha ?? 0),
        textShadowCss: shadow,
        fontFamilyCss: fallbackDomStyle.fontFamily
          ? `${fallbackDomStyle.fontFamily}, ${CJK_FONT_FALLBACK}`
          : DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME.fontFamilyCss,
        fontVariantCss: fallbackDomStyle.fontVariant || 'normal',
        fontScaleMultiplier: 1,
      };
    }
  }

  return { ...DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME };
}

export function normalizeYoutubeNativeCaptionTheme(
  theme?: Partial<YoutubeNativeCaptionTheme> | null,
): YoutubeNativeCaptionTheme {
  if (!theme || typeof theme !== 'object') {
    return { ...DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME };
  }
  const mult = Number(theme.fontScaleMultiplier);
  return {
    textColorCss:
      typeof theme.textColorCss === 'string' && theme.textColorCss
        ? theme.textColorCss
        : DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME.textColorCss,
    bgColorCss:
      typeof theme.bgColorCss === 'string' && theme.bgColorCss
        ? theme.bgColorCss
        : DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME.bgColorCss,
    windowBgCss:
      typeof theme.windowBgCss === 'string' && theme.windowBgCss
        ? theme.windowBgCss
        : DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME.windowBgCss,
    textShadowCss:
      typeof theme.textShadowCss === 'string' && theme.textShadowCss
        ? theme.textShadowCss
        : DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME.textShadowCss,
    fontFamilyCss:
      typeof theme.fontFamilyCss === 'string' && theme.fontFamilyCss
        ? theme.fontFamilyCss
        : DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME.fontFamilyCss,
    fontVariantCss:
      typeof theme.fontVariantCss === 'string' && theme.fontVariantCss
        ? theme.fontVariantCss
        : DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME.fontVariantCss,
    fontScaleMultiplier:
      Number.isFinite(mult) && mult > 0
        ? Math.min(2.5, Math.max(0.5, mult))
        : 1,
  };
}

export function areYoutubeNativeThemesEqual(
  a?: YoutubeNativeCaptionTheme | null,
  b?: YoutubeNativeCaptionTheme | null,
): boolean {
  const left = normalizeYoutubeNativeCaptionTheme(a);
  const right = normalizeYoutubeNativeCaptionTheme(b);
  return (
    left.textColorCss === right.textColorCss &&
    left.bgColorCss === right.bgColorCss &&
    left.windowBgCss === right.windowBgCss &&
    left.textShadowCss === right.textShadowCss &&
    left.fontFamilyCss === right.fontFamilyCss &&
    left.fontVariantCss === right.fontVariantCss &&
    left.fontScaleMultiplier === right.fontScaleMultiplier
  );
}

export function resolveTranslationTintColorCss(
  tint: SubtitleTranslationTint | undefined,
  fallbackFgCss: string,
): string {
  switch (tint) {
    case 'warm-ivory':
      return 'rgba(247, 239, 222, 0.96)';
    case 'amber':
      return 'rgba(255, 217, 125, 0.98)';
    case 'cyan':
      return 'rgba(158, 236, 255, 0.96)';
    case 'follow':
    default:
      return fallbackFgCss;
  }
}

export function resolveEffectiveNativeThemeVariables(
  theme?: YoutubeNativeCaptionTheme | null,
  overrides?: (CueLanguages & {
    bgOpacityPercent?: number | null;
    translationTint?: SubtitleTranslationTint;
  }) | null,
  targetLang?: string,
): {
  fgCss: string;
  transFgCss: string;
  bgCss: string;
  winBgCss: string;
  shadowCss: string;
  fontCss: string;
  transFontCss: string;
  subOrigFontCss: string;
  subTransFontCss: string;
  variantCss: string;
  scaleMult: number;
} {
  const base = normalizeYoutubeNativeCaptionTheme(theme);
  const bgOverride = normalizeBgOpacityOverride(overrides?.bgOpacityPercent);
  let bgCss = base.bgColorCss;
  let shadowCss = base.textShadowCss;

  if (bgOverride !== null) {
    const parsedBg = parseYoutubeColorToRgba(base.bgColorCss, [8, 8, 8]);
    const alpha = bgOverride / 100;
    bgCss = formatRgbaCss(parsedBg.rgb, alpha);
    if (alpha < 0.12 && shadowCss === 'none') {
      shadowCss = '0 1px 3px rgba(0, 0, 0, 0.9), 0 0 5px rgba(0, 0, 0, 0.78)';
    }
  }

  const fgCss = base.textColorCss;
  const transFgCss = resolveTranslationTintColorCss(
    normalizeTranslationTint(overrides?.translationTint),
    fgCss,
  );
  const { upper, lower } = resolveSlotLanguages({
    ...overrides,
    targetLang: targetLang ?? overrides?.targetLang,
  });
  const plainFont = (lang: string) =>
    `"YouTube Noto", Roboto, Arial, ${resolveSubtitleCjkFallbackForLang(lang)}`;

  return {
    fgCss,
    transFgCss,
    bgCss,
    winBgCss: base.windowBgCss,
    shadowCss,
    fontCss: upper ? buildTranslatedSubtitleFontFamilyCss(base.fontFamilyCss, upper) : base.fontFamilyCss,
    transFontCss: buildTranslatedSubtitleFontFamilyCss(base.fontFamilyCss, lower),
    subOrigFontCss: plainFont(upper),
    subTransFontCss: plainFont(lower),
    variantCss: base.fontVariantCss,
    scaleMult: base.fontScaleMultiplier,
  };
}

export function applyNativeThemeVariablesToElement(
  el: HTMLElement,
  cue: CueLanguages & Pick<
    MarginActiveCueState,
    'nativeTheme' | 'bgOpacityPercent' | 'translationTint'
  >,
): void {
  const vars = resolveEffectiveNativeThemeVariables(cue.nativeTheme, cue);
  el.style.setProperty('--margin-yt-fg', vars.fgCss);
  el.style.setProperty('--margin-yt-trans-fg', vars.transFgCss);
  el.style.setProperty('--margin-yt-bg', vars.bgCss);
  el.style.setProperty('--margin-yt-win-bg', vars.winBgCss);
  el.style.setProperty('--margin-yt-shadow', vars.shadowCss);
  el.style.setProperty('--margin-yt-font', vars.fontCss);
  el.style.setProperty('--margin-yt-font-family', vars.fontCss);
  el.style.setProperty('--margin-yt-trans-font', vars.transFontCss);
  el.style.setProperty('--margin-yt-trans-font-family', vars.transFontCss);
  el.style.setProperty('--margin-sub-orig-font-family', vars.subOrigFontCss);
  el.style.setProperty('--margin-sub-trans-font-family', vars.subTransFontCss);
  el.style.setProperty('--margin-yt-variant', vars.variantCss);
  el.style.setProperty('--margin-yt-scale-mult', vars.scaleMult.toFixed(3));
}

export function readDomCaptionSegmentFallbackStyle(
  doc: Document,
): Partial<YoutubeDomSegmentStyle> | null {
  const seg = doc.querySelector<HTMLElement>(
    '#movie_player .ytp-caption-segment, .html5-video-player .ytp-caption-segment',
  );
  const winEl = doc.querySelector<HTMLElement>(
    '#movie_player .caption-window, .html5-video-player .caption-window',
  );
  if (!seg && !winEl) return null;
  return {
    color: seg?.style.color || undefined,
    backgroundColor: seg?.style.backgroundColor || seg?.style.background || undefined,
    windowBackgroundColor:
      winEl?.style.backgroundColor || winEl?.style.background || undefined,
    textShadow: seg?.style.textShadow || undefined,
    fontFamily: seg?.style.fontFamily || undefined,
    fontVariant: seg?.style.fontVariant || undefined,
  };
}

export function readLocalYoutubeCaptionTheme(
  win: Window,
  doc: Document,
  livePlayerSettings?: unknown,
): YoutubeNativeCaptionTheme {
  let raw: unknown = livePlayerSettings;
  if (!raw || (typeof raw === 'object' && Object.keys(raw as object).length === 0)) {
    try {
      raw = win.localStorage?.getItem(YOUTUBE_CAPTION_STORAGE_KEY) ?? null;
    } catch {
      raw = null;
    }
  }
  return parseYoutubeNativeCaptionSettings(
    raw,
    readDomCaptionSegmentFallbackStyle(doc),
  );
}

export function resolveEffectiveTranslationScale(settings: {
  translationScalePercent?: number;
  fontSizePercent?: number;
}): number {
  if (
    typeof settings.translationScalePercent === 'number' &&
    typeof settings.fontSizePercent === 'number' &&
    settings.translationScalePercent === 70 &&
    settings.fontSizePercent !== 70
  ) {
    return clampFontSizePercent(settings.fontSizePercent, 70);
  }
  return clampFontSizePercent(
    settings.translationScalePercent ?? settings.fontSizePercent,
    70,
  );
}

/**
 * Keep valid invariant translations (e.g. a URL) for target-only display.
 * Duplicate visible lines are suppressed when assigning presentation slots.
 */
export function normalizeActiveCueState(
  input?: Partial<MarginActiveCueState> | null,
): MarginActiveCueState {
  const original = cleanPipCueText(input?.original);
  let translated = cleanPipCueText(input?.translated);

  if (translated && !isUsableSubtitleTranslation(original, translated, input?.targetLang ?? 'zh-CN')) {
    translated = '';
  }

  const startMs = toFiniteOrNull(input?.startMs);
  const rawEndMs = toFiniteOrNull(input?.endMs);
  const endMs =
    rawEndMs !== null && startMs !== null && rawEndMs > startMs ? rawEndMs : null;

  const mode: MarginActiveCueState['mode'] =
    input?.mode === 'target-only' || input?.mode === 'source-only'
      ? input.mode
      : 'bilingual';

  const position: MarginActiveCueState['position'] =
    input?.position === 'top' ? 'top' : 'bottom';

  const sourceScalePercent = clampFontSizePercent(
    input?.sourceScalePercent,
    100,
  );
  const translationScalePercent =
    input?.translationScalePercent !== undefined
      ? clampFontSizePercent(input.translationScalePercent, 70)
      : clampFontSizePercent(input?.fontSizePercent, 70);
  const fontSizePercent =
    input?.fontSizePercent !== undefined
      ? clampFontSizePercent(input.fontSizePercent, translationScalePercent)
      : translationScalePercent;
  const stylePreset = normalizeSubtitleStylePreset(input?.stylePreset);
  const bgOpacityPercent = normalizeBgOpacityOverride(input?.bgOpacityPercent);
  const translationTint = normalizeTranslationTint(input?.translationTint);
  const targetLang =
    input?.targetLang === undefined
      ? 'zh-CN'
      : normalizeSubtitleTargetLang(input.targetLang);
  const nativeTheme = input?.nativeTheme
    ? normalizeYoutubeNativeCaptionTheme(input.nativeTheme)
    : undefined;

  return {
    original,
    translated,
    startMs,
    endMs,
    mode,
    targetLang,
    sourceLang: normalizeSubtitleTargetLang(normalizeYoutubeLangTag(input?.sourceLang)),
    reversed: input?.reversed === true,
    fontSizePercent,
    sourceScalePercent,
    translationScalePercent,
    stylePreset,
    bgOpacityPercent,
    translationTint,
    ...(nativeTheme ? { nativeTheme } : {}),
    position,
  };
}

/**
 * Filter by meaning first. The legacy line names refer to the upper and lower
 * presentation slots, so a learning translation can occupy the upper slot.
 */
export function resolveRenderedCueLines(cue: MarginActiveCueState): {
  originalLine: string;
  translatedLine: string;
} {
  const source = cue.mode === 'target-only' ? '' : cue.original;
  const target = cue.mode === 'source-only' || cue.translated === source ? '' : cue.translated;
  return cue.reversed === true
    ? { originalLine: target, translatedLine: source }
    : { originalLine: source, translatedLine: target };
}

/**
 * Computes proportional PiP dimensions clamped to `[320, 720]` width (and `[240, 720]` height)
 * preserving video aspect ratio (`0.6..3.0`, fallback `16:9`).
 */
export function computePipDimensions(
  videoWidth: number,
  videoHeight: number,
  preferredWidth = 560,
): { width: number; height: number } {
  const width = Math.min(
    720,
    Math.max(320, Math.round(Number(preferredWidth) || 560)),
  );
  const rawW = Number(videoWidth);
  const rawH = Number(videoHeight);
  const ratio = rawW > 0 && rawH > 0 ? rawW / rawH : 16 / 9;
  const safeRatio = Math.min(3, Math.max(0.6, ratio));
  const height = Math.min(720, Math.max(240, Math.round(width / safeRatio)));
  return { width, height };
}

/**
 * Clamps video seek target within `[0, duration]`.
 */
export function clampSeekTime(
  currentTime: number,
  deltaSeconds: number,
  duration: number,
): number {
  const current = toFiniteOrNull(currentTime) ?? 0;
  const delta = toFiniteOrNull(deltaSeconds) ?? 0;
  const next = current + delta;
  if (Number.isFinite(duration) && duration >= 0) {
    return Math.min(duration, Math.max(0, next));
  }
  return Math.max(0, next);
}
