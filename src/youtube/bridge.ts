import { BRAND } from '@shared/brand';

// This nonce binds messages to a controller lifetime. Page scripts can observe
// postMessage, so even a valid envelope must never authorize a storage write.
export function createBridgeNonce(): string {
  // getRandomValues also works at document_start on non-secure origins.
  return Array.from(crypto.getRandomValues(new Uint8Array(18)), byte =>
    byte.toString(16).padStart(2, '0')).join('');
}

function text(value: unknown, limit = 256): value is string {
  return typeof value === 'string' && value.length <= limit;
}

function language(value: unknown): value is string {
  return text(value, 64) && /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validEvents(events: unknown): boolean {
  if (!Array.isArray(events) || events.length > 100_000) return false;
  let budget = 8_000_000;
  for (const event of events) {
    if (!record(event)) return false;
    for (const field of ['tStartMs', 'dDurationMs', 'wWinId', 'aAppend']) {
      const n = event[field];
      if (n != null && !Number.isFinite(n) && !(text(n, 24) && Number.isFinite(Number(n)))) return false;
    }
    if (event.text != null) {
      if (!text(event.text, 65536)) return false;
      budget -= event.text.length;
    }
    if (event.segs != null) {
      if (!Array.isArray(event.segs) || event.segs.length > 4096) return false;
      for (const seg of event.segs) {
        if (!record(seg) || !text(seg.utf8 ?? '', 65536)) return false;
        budget -= 1 + (typeof seg.utf8 === 'string' ? seg.utf8.length : 0);
      }
    }
    if (budget < 0) return false;
  }
  return true;
}

function validTheme(theme: unknown): boolean {
  if (!record(theme) || !Number.isFinite(theme.fontScaleMultiplier)) return false;
  const fields = ['textColorCss', 'bgColorCss', 'windowBgCss', 'textShadowCss', 'fontFamilyCss', 'fontVariantCss'];
  return Object.keys(theme).length === fields.length + 1 && fields.every(key => {
    const value = theme[key];
    return text(value, 2048) && !/url\s*\(|[{};]/i.test(value);
  });
}

function validSettings(settings: unknown): boolean {
  if (!record(settings) || typeof settings.youtubeAutoEnable !== 'boolean') return false;
  return Object.entries(settings).every(([key, value]) => {
    switch (key) {
      case 'autoEnable': case 'youtubeAutoEnable': case 'preTranslate':
      case 'lockOriginalAudio': case 'nativeVideoLearning':
        return typeof value === 'boolean';
      case 'secondaryTargetLang': case 'targetLang':
        return language(value);
      case 'fontSizePercent': case 'sourceScalePercent': case 'translationScalePercent':
        return Number.isFinite(value);
      case 'bgOpacityPercent':
        return value == null || Number.isFinite(value);
      case 'position': case 'displayMode': case 'translationTint': case 'stylePreset':
        return value === undefined || text(value, 32);
      default: return false;
    }
  });
}

export function validYoutubeMessage(
  event: MessageEvent, win: Window, source: string, nonce: string,
): boolean {
  if (event.source !== win || event.origin !== win.location.origin ||
      !/^https:\/\/(?:[a-z0-9-]+\.)*youtube\.com$/i.test(event.origin)) return false;
  const msg: unknown = event.data;
  if (!record(msg) || msg.source !== source || !text(msg.nonce, 36) ||
      !/^[0-9a-f]{36}$/i.test(msg.nonce)) return false;
  const only = (...fields: string[]) => Object.keys(msg).every(
    key => key === 'source' || key === 'type' || key === 'nonce' || fields.includes(key),
  );
  if (source === BRAND.ytBridgeSourceMain) {
    if (msg.type === 'main-controller-ready') return only();
    if (msg.nonce !== nonce) return false;
    switch (msg.type) {
      // Notification only. A valid envelope does not authorize a toggle.
      case 'subtitle-toggle-request':
        return only('enabled') && typeof msg.enabled === 'boolean';
      case 'playhead-tick':
        return only('videoId', 'currentTimeMs', 'paused', 'seeked') && text(msg.videoId) &&
          typeof msg.paused === 'boolean' && Number.isFinite(msg.currentTimeMs) &&
          Number(msg.currentTimeMs) >= 0 && (msg.seeked === undefined || typeof msg.seeked === 'boolean');
      case 'caption-track-captured':
        return only('videoId', 'langCode', 'trackUrl', 'events', 'sourceKind', 'provisional',
          'transcriptSchemaVersion', 'timingMode', 'originalPrimaryLang', 'manualSelection', 'officialTarget') &&
          (msg.officialTarget === undefined || language(msg.officialTarget)) &&
          text(msg.videoId) && text(msg.trackUrl, 32768) && text(msg.langCode ?? '') &&
          text(msg.originalPrimaryLang ?? '') && text(msg.sourceKind ?? '') && text(msg.timingMode ?? '') &&
          (msg.provisional === undefined || typeof msg.provisional === 'boolean') &&
          (msg.manualSelection === undefined || typeof msg.manualSelection === 'boolean') &&
          (msg.transcriptSchemaVersion === undefined || Number.isInteger(msg.transcriptSchemaVersion)) &&
          validEvents(msg.events);
      case 'official-track-result':
        return only('videoId', 'sourceTrackUrl', 'targetLang', 'events') &&
          text(msg.videoId) && !!msg.videoId && text(msg.sourceTrackUrl, 32768) && !!msg.sourceTrackUrl &&
          language(msg.targetLang) && validEvents(msg.events);
      case 'native-caption-style-update':
        return only('theme') && validTheme(msg.theme);
      default: return false;
    }
  }
  if (msg.type === 'subtitle-config-update') {
    return only('instanceId', 'settings') && text(msg.instanceId ?? '') &&
      validSettings(msg.settings);
  }
  if (msg.nonce !== nonce) return false;
  switch (msg.type) {
    case 'isolated-context-invalidated':
      return only('instanceId') && text(msg.instanceId);
    case 'request-active-captions':
      return only('videoId') && text(msg.videoId ?? '');
    case 'active-cue-update':
      return only('cue') && record(msg.cue) && text(msg.cue.original, 65536) && text(msg.cue.translated, 65536) &&
        (msg.cue.targetLang === undefined || msg.cue.targetLang === '' || language(msg.cue.targetLang)) &&
        (msg.cue.sourceLang === undefined || msg.cue.sourceLang === '' || language(msg.cue.sourceLang)) &&
        (msg.cue.reversed === undefined || typeof msg.cue.reversed === 'boolean') &&
        (msg.cue.nativeTheme === undefined || validTheme(msg.cue.nativeTheme));
    default: return false;
  }
}
