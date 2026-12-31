import { trustedClick, deliverFixture } from './bridge-fixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import type { MarginConfig, TranslateBatchRequest } from '@shared/types';
import { WebpageRenderer } from '../../src/content/renderer';
import {
  bootYoutubeMainEntry, buildCanonicalTimedTextKey, createYoutubeMainController,
  MAIN_CONTROLLER_KEY, SUBTITLE_TOGGLE_BUTTON_ID,
  type YoutubeMainController,
} from '../../src/youtube/main-entry';
import {
  createSubtitleIsolatedController, NATIVE_YT_HIDE_STYLE_ID, type SubtitleIsolatedController,
} from '../../src/youtube/isolated-entry';
import {
  estimateTranscriptDurationMs, extractVerifiedModernTranscriptParams,
  parseLegacyTranscriptPayload, parseModernTranscriptPayload, parseTranscriptDisplayTimestamp,
  readHydratedTranscriptFromDom,
} from '../../src/youtube/transcript';

const A = 'ltu6Yk5Hb0Q';
const B = 'abcdefghijk';
const origin = 'https://www.youtube.com';
const panelId = 'PAmodern_transcript_view';
const panelUrl = `${origin}/youtubei/v1/get_panel?prettyPrint=false`;
const params = 'qgkPCgtsdHU2WWs1SGIwURgE';
const base = `${origin}/api/timedtext?v=${A}&lang=ja`;
const signed = `${base}&potc=1&pot=X&fmt=json3`;
const reordered = `${base}&fmt=json3&pot=X&potc=1`;
const globals = window as Window & { ytInitialData?: unknown; ytcfg?: unknown };
const nativeFetch = window.fetch;
let player: HTMLElement;
let main: YoutubeMainController | undefined;
let isolated: SubtitleIsolatedController | undefined;

function navigate(id: string) {
  (window as unknown as { happyDOM: { setURL: (url: string) => void } }).happyDOM.setURL(`${origin}/watch?v=${id}`);
  window.dispatchEvent(new Event('yt-navigate-finish'));
}
function endpoint(value = params) {
  return { showEngagementPanelEndpoint: { identifier: { tag: panelId }, globalConfiguration: { params: value } } };
}
function marker(seconds: number | undefined, text: string, videoId = A, timestamp?: string) {
  return { macroMarkersPanelItemViewModel: {
    panelId, onTap: { innertubeCommand: { watchEndpoint: { videoId, startTimeSeconds: seconds } } },
    item: { timelineItemViewModel: { timestamp, contentItems: [{ transcriptSegmentViewModel: { simpleText: text } }] } },
  } };
}
function modern(videoId = A) {
  return { panelId, contents: [marker(0, '<b>こんにちは</b>', videoId), marker(25, '次の場面', videoId)] };
}
const legacy = { actions: [{ transcriptSegmentRenderer: {
  startMs: '120', endMs: '1750', snippet: { runs: [{ text: '第一' }, { text: '句' }] },
} }, { transcriptSegmentRenderer: { startMs: 2000, snippet: { simpleText: '二' } } }] };
const event = (utf8: string, tStartMs = 0) => ({ tStartMs, dDurationMs: 3200, segs: [{ utf8 }] });
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
function bridge(data: object, source: string = BRAND.ytBridgeSourceMain) {
  deliverFixture({ source, ...data });
}
function request() {
  bridge({ type: 'request-active-captions' }, BRAND.ytBridgeSourceIsolated);
}
function tracks(...urls: string[]) {
  Object.assign(player, { getPlayerResponse: () => ({
    videoDetails: { videoId: A }, captions: { playerCaptionsTracklistRenderer: {
      captionTracks: urls.map((baseUrl) => ({ baseUrl, languageCode: 'ja', vssId: '.ja' })),
    } },
  }) });
}
function performanceUrls(...urls: string[]) {
  vi.spyOn(window.performance, 'getEntriesByType').mockReturnValue(urls.map((name) => ({ name })) as PerformanceEntryList);
}
function start(fetcher: (url: string, init?: RequestInit) => Promise<Response>) {
  const spy = vi.fn((input: RequestInfo | URL, init?: RequestInit) => fetcher(String(input), init));
  window.fetch = spy as typeof window.fetch;
  main = createYoutubeMainController();
  main.start();
  return spy;
}
function translateMock() {
  return vi.fn(async (req: TranslateBatchRequest) => ({
    ok: true, requestId: req.requestId, providerId: 'mock', model: 'mock', diagnostic: {} as never,
    items: req.items.map((item) => ({ id: item.id, trans: item.text === 'こんにちは' ? '大家好' : '下一幕' })),
  }));
}
const button = () => document.getElementById(SUBTITLE_TOGGLE_BUTTON_ID) as HTMLButtonElement;
const snapshot = () => main!.getCapturedTracksSnapshot();
const tick = (currentTimeMs: number) => bridge({ type: 'playhead-tick', videoId: A, currentTimeMs, paused: true });
const flush = () => vi.advanceTimersByTimeAsync(35);

beforeEach(() => {
  navigate(A);
  document.documentElement.lang = 'en';
  document.body.innerHTML = '<div id="movie_player" class="html5-video-player"><div class="ytp-right-controls"></div></div>';
  player = document.getElementById('movie_player')!;
  vi.useFakeTimers();
  // happy-dom's native postMessage uses an unmocked task queue. Keep bridge
  // delivery asynchronous, but on the same virtual clock as playback and aborts.
  vi.spyOn(window, 'postMessage').mockImplementation((data) => {
    setTimeout(() => deliverFixture(data), 0);
  });
});
afterEach(() => {
  isolated?.destroy();
  main?.destroy();
  delete (window as unknown as Record<string, unknown>)[MAIN_CONTROLLER_KEY];
  isolated = undefined;
  main = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.fetch = nativeFetch;
  delete globals.ytInitialData;
  delete globals.ytcfg;
  document.body.innerHTML = '';
  document.head.innerHTML = '';
});

describe('v2.4.0 bounded transcript adapters', () => {
  it('requires decoded video ownership, including URL-safe, percent-encoded Polymer params and cycles', () => {
    const watch = document.createElement('ytd-watch-flexy');
    watch.setAttribute('video-id', B);
    const description = document.createElement('ytd-video-description-transcript-section-renderer');
    document.body.append(watch, description);
    Object.assign(description, { data: endpoint() });
    const cycle: Record<string, unknown> = { stale: endpoint(btoa(B)), invalid: endpoint('%ZZ') };
    cycle.loop = cycle;
    globals.ytInitialData = cycle;
    expect(extractVerifiedModernTranscriptParams(window, document, A)).toBe('');
    watch.setAttribute('video-id', A);
    expect(extractVerifiedModernTranscriptParams(window, document, A)).toBe(params);
    description.remove();
    const encoded = encodeURIComponent(btoa(`\xfb\xff${A}`).replace(/\+/g, '-').replace(/\//g, '_'));
    Object.assign(watch, { __data: { data: { nested: [{ showEngagementPanelEndpoint: {
      panelIdentifier: panelId, globalConfiguration: { params: encoded },
    } }] } } });
    expect(extractVerifiedModernTranscriptParams(window, document, A)).toBe(encoded);
    watch.remove();
    globals.ytInitialData = { deeply: Array.from({ length: 60 }).reduce((child) => ({ child }), endpoint()) };
    expect(extractVerifiedModernTranscriptParams(window, document, A)).toBe('');
  });

  it('parses exact starts, fallback timestamps, coalescing, text sanitization and speech-aware duration caps', () => {
    expect(parseTranscriptDisplayTimestamp('1:02:05.321')).toBe(3725321);
    expect(parseTranscriptDisplayTimestamp('125:04.5')).toBe(7504500);
    for (const raw of ['12:60', '-1:05', '1:2', '1:75:03', 'NaN']) expect(parseTranscriptDisplayTimestamp(raw)).toBeNull();
    const result = parseModernTranscriptPayload({ languageCode: 'ja', contents: [
      marker(14.719, '最後'), marker(0, '<i>A</i>'), marker(0, 'B'), marker(0, 'B'),
      marker(0.48, 'こんにちは'), marker(undefined, '説明', A, '0:14'),
    ] }, { expectedVideoId: A, fallbackLangCode: 'en', videoDurationMs: 15000 });
    expect(result).toMatchObject({ langCode: 'ja', timingMode: 'estimated', videoId: A, provisional: true });
    expect(result?.events).toEqual([
      { ...event('A B'), dDurationMs: 480 }, { ...event('こんにちは', 480), dDurationMs: 1559 },
      { ...event('説明', 14000), dDurationMs: 719 }, { ...event('最後', 14719), dDurationMs: 281 },
    ]);
    expect(estimateTranscriptDurationMs('日 本 한 가 나 ABC', 0, 25000)).toBe(1959);
    expect(estimateTranscriptDurationMs('a'.repeat(200), 0)).toBeGreaterThan(13_000);
    expect(estimateTranscriptDurationMs('b', 0, 55)).toBe(55);
  });

  it('reads segment-local watch endpoints and runs, and rejects conflicting nested owners', () => {
    const segment = {
      runs: [{ text: '<i>話</i>' }, { text: 'し手' }], timestamp: '0:07',
      onTap: { innertubeCommand: { watchEndpoint: { videoId: A, startTimeSeconds: 0 } } },
    };
    const row = { macroMarkersPanelItemViewModel: { item: { timelineItemViewModel: {
      contentItems: [{ transcriptSegmentViewModel: segment }],
    } } } };
    expect(parseModernTranscriptPayload({ panelId, rows: [row] })).toMatchObject({
      videoId: A, events: [{ tStartMs: 0, segs: [{ utf8: '話し手' }] }],
    });
    expect(parseModernTranscriptPayload({ panelId: 'other', rows: [row] })).toBeNull();
    expect(parseModernTranscriptPayload([marker(1, 'other', B), row])).toBeNull();
  });

  it('rejects stale, mixed, unrelated and non-transcript payloads, and bounds segments', () => {
    expect(parseModernTranscriptPayload(modern(A), { expectedVideoId: B })).toBeNull();
    expect(parseModernTranscriptPayload([marker(1, 'a'), marker(2, 'b', B)])).toBeNull();
    const wrong = marker(1, 'chapter');
    wrong.macroMarkersPanelItemViewModel.panelId = 'chapters';
    expect(parseModernTranscriptPayload(wrong)).toBeNull();
    expect(parseModernTranscriptPayload({ transcriptSegmentViewModel: { simpleText: 'stray' } })).toBeNull();
    const many = Array.from({ length: 10001 }, (_, i) => marker(i, 'a'));
    expect(parseModernTranscriptPayload(many)?.events).toHaveLength(10000);
  });

  it('reads legacy explicit ends and estimated tail only in a video-owned hydrated panel', () => {
    expect(parseLegacyTranscriptPayload(legacy, { expectedVideoId: A })?.events).toEqual([
      { ...event('第一句', 120), dDurationMs: 1630 }, { ...event('二', 2000), dDurationMs: 1400 },
    ]);
    const watch = document.createElement('ytd-watch-flexy');
    watch.setAttribute('video-id', A);
    const panel = document.createElement('ytd-engagement-panel-section-list-renderer');
    panel.setAttribute('target-id', 'engagement-panel-searchable-transcript');
    Object.assign(panel, { __data: { data: { ...legacy, metadata: { videoId: A } } } });
    watch.append(panel);
    document.body.append(watch);
    expect(readHydratedTranscriptFromDom(document, A)?.sourceKind).toBe('legacy-transcript');
    expect(readHydratedTranscriptFromDom(document, B)).toBeNull();
  });
});

describe('v2.4.0 round 2: late hydration, ownership and bounded retries', () => {
  it.each(['yt-page-data-updated', 'refresh', 'request', 'toggle'])('P1-1: accepts params arriving after the 700ms recheck on %s', async (trigger) => {
    tracks(signed);
    const spy = start(async (url) => url === panelUrl ? json(modern()) : new Response(''));
    request();
    await vi.advanceTimersByTimeAsync(1200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(button().title).toContain('Unavailable');
    globals.ytInitialData = endpoint();
    if (trigger === 'refresh') main!.refresh();
    else if (trigger === 'request') request();
    else if (trigger === 'toggle') { trustedClick(button()); trustedClick(button()); }
    else window.dispatchEvent(new Event(trigger));
    await flush();
    expect(snapshot()[0]?.sourceKind).toBe('modern-transcript');
    request();
    main!.refresh();
    await vi.advanceTimersByTimeAsync(3000);
    expect(spy.mock.calls.map(([url]) => url)).toEqual([signed, panelUrl]);
  });

  it('P1-2: refunds a pending POST on disable, ignoring its late body after re-enable', async () => {
    tracks(signed);
    globals.ytInitialData = endpoint();
    let finish!: (payload: unknown) => void;
    let posts = 0;
    const spy = start(async (url) => {
      if (url !== panelUrl) return new Response('');
      if (++posts > 1) return json(modern());
      return { status: 200, json: () => new Promise((resolve) => { finish = resolve; }) } as Response;
    });
    request();
    await flush();
    trustedClick(button());
    expect(spy.mock.calls[1][1]?.signal?.aborted).toBe(true);
    trustedClick(button());
    request();
    await flush();
    finish({ contents: [marker(0, 'old body')] });
    await flush();
    expect(snapshot()[0]?.events[0].segs?.[0].utf8).toBe('こんにちは');
    expect(spy.mock.calls.map(([url]) => url)).toEqual([signed, panelUrl, panelUrl]);
  });

  it.each(['completed', 'timeout'])('P1-2: does not refund a %s panel failure on toggle', async (mode) => {
    tracks(signed);
    globals.ytInitialData = endpoint();
    const spy = start(async (url) => url !== panelUrl ? new Response('') : mode === 'completed'
      ? new Response('', { status: 503 }) : new Promise<Response>(() => {}));
    request();
    await vi.advanceTimersByTimeAsync(6100);
    trustedClick(button());
    trustedClick(button());
    request();
    await vi.advanceTimersByTimeAsync(2000);
    expect(spy.mock.calls.map(([url]) => url)).toEqual([signed, panelUrl]);
    expect(button().title).toContain('Unavailable');
  });

  it.each(['original', 'manual'])('P1-3: protects Japanese transcript from sticky ASR and permits %s selection', async (upgrade) => {
    globals.ytInitialData = endpoint();
    const english = signed.replace('lang=ja', 'lang=en&kind=asr');
    const corrected = signed.replace('pot=X', 'pot=corrected');
    const real = signed.replace('pot=X', 'pot=real');
    let jaUrl = signed;
    let active = { languageCode: 'ja', vss_id: '.ja', kind: '' };
    Object.assign(player, {
      getOption: (_mod: string, opt: string) => opt === 'track' ? active : null,
      getPlayerResponse: () => ({ videoDetails: { videoId: A }, captions: { playerCaptionsTracklistRenderer: {
        audioTracks: [{ audioTrackId: 'ja.4', defaultCaptionTrackIndex: 0 }], defaultAudioTrackIndex: 0,
        captionTracks: [
          { baseUrl: jaUrl, languageCode: 'ja', vssId: '.ja' },
          { baseUrl: english, languageCode: 'en', kind: 'asr', vssId: 'a.en' },
        ],
      } } }),
    });
    const spy = start(async (url) => {
      if (url === panelUrl) return json(modern());
      if (url === english) return json({ events: [event('English ASR')] });
      if (url === real) return json({ events: [event('日本語字幕')] });
      return new Response('');
    });
    isolated = createSubtitleIsolatedController({ loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {}, translateBatch: translateMock() });
    await isolated.start();
    request();
    await flush();
    expect(snapshot()[0]).toMatchObject({ langCode: 'ja', provisional: true, originalPrimaryLang: 'ja' });
    jaUrl = corrected;
    await window.fetch(english);
    await flush();
    // The failed original-language correction must not commit the sticky fallback.
    expect(spy.mock.calls.filter(([url]) => url === corrected)).toHaveLength(1);
    expect(snapshot()[0]?.provisional).toBe(true);
    // Independently exercise ISOLATED, even if a stale bridge capture slips through.
    bridge({ type: 'caption-track-captured', videoId: A, langCode: 'en-US', trackUrl: english,
      sourceKind: 'timedtext', events: [event('unsolicited')] });
    expect(isolated.getCues()[0]?.text).toBe('こんにちは');
    if (upgrade === 'manual') {
      const menu = document.createElement('div');
      menu.className = 'ytp-settings-menu';
      menu.innerHTML = '<button class="ytp-menuitem">English</button>';
      player.append(menu);
      const option = menu.querySelector('button')!;
      option.onclick = () => { active = { languageCode: 'en', vss_id: 'a.en', kind: 'asr' }; };
      option.click();
      await vi.advanceTimersByTimeAsync(400);
      expect(spy.mock.calls.filter(([url]) => url === english)).toHaveLength(1);
      expect(snapshot()[0]?.manualSelection).toBe(true);
    } else {
      await window.fetch(real);
      await flush();
    }
    expect(snapshot()[0]?.sourceKind).toBe('timedtext');
    expect(isolated.getCues()[0]?.text).toBe(upgrade === 'manual' ? 'English ASR' : '日本語字幕');
  });

  it('P1-4: rejects recycled ownerless legacy DOM and verifies explicit, raw and nested payload owners', () => {
    const watch = document.createElement('ytd-watch-flexy');
    watch.setAttribute('video-id', A);
    const panel = document.createElement('ytd-engagement-panel-section-list-renderer');
    panel.setAttribute('target-id', 'engagement-panel-searchable-transcript');
    watch.append(panel);
    document.body.append(watch);
    const read = (metadata: unknown) => {
      Object.assign(panel, { data: { ...legacy, metadata } });
      return readHydratedTranscriptFromDom(document, A);
    };
    expect(read({})).toBeNull();
    expect(read({ getTranscriptEndpoint: { params: btoa(`\n\x0b${B}`) } })).toBeNull();
    expect(read({ videoId: B, params })).toBeNull();
    expect(read({ videoId: A })?.videoId).toBe(A);
    const encoded = encodeURIComponent(btoa(`\n\x0b${A}`).replace(/\+/g, '-').replace(/\//g, '_'));
    expect(read({ getTranscriptEndpoint: { params: encoded } })?.videoId).toBe(A);
    expect(read({ continuation: btoa(`\x02${encoded}\x03`) })?.videoId).toBe(A);
    watch.setAttribute('video-id', B);
    expect(readHydratedTranscriptFromDom(document, B)).toBeNull();
  });

  it.each(['fetch', 'body', 'native', 'performance'])('P1-5: bounds hung %s at five seconds and releases the flight for new keys', async (mode) => {
    globals.ytInitialData = endpoint();
    tracks(reordered);
    if (mode === 'performance') performanceUrls(signed);
    const fresh = `${base}&pot=fresh`;
    let late!: () => void;
    const spy = start(async (url) => {
      if (url === panelUrl) return json(modern());
      if (url === fresh) return json({ events: [event('upgraded')] });
      const payload = { events: [event('too late')] };
      if (mode === 'body') return {
        ok: true, status: 200, url, text: () => new Promise((resolve) => { late = () => resolve(JSON.stringify(payload)); }),
      } as Response;
      return new Promise((resolve) => { late = () => resolve(json(payload)); });
    });
    if (mode === 'native') void window.fetch(signed);
    request();
    await vi.advanceTimersByTimeAsync(4999);
    expect(spy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(snapshot()[0]?.provisional).toBe(true);
    expect(spy.mock.calls[1][0]).toBe(panelUrl);
    if (mode === 'performance') expect(spy.mock.calls[0]).toEqual([signed, { credentials: 'include' }]);
    if (mode !== 'native') {
      late();
      await flush();
      expect(snapshot()[0]?.provisional).toBe(true);
    }
    request();
    await flush();
    expect(spy).toHaveBeenCalledTimes(2);
    tracks(fresh);
    request();
    await flush();
    expect(spy).toHaveBeenCalledTimes(3);
    expect(snapshot()[0]?.events[0].segs?.[0].utf8).toBe('upgraded');
  });

  it.each([['120', 120000], ['date', 120000], ['9999', 300000], ['invalid', 20000]] as const)(
    'P1-6: honors Retry-After %s until the bounded deadline', async (header, expectedDelay) => {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const value = header === 'date' ? new Date(Date.now() + expectedDelay).toUTCString() : header;
      const fresh = `${base}&pot=after`;
      tracks(signed);
      const spy = start(async (url) => url === fresh ? json({ events: [event('after')] })
        : new Response('', { status: 429, headers: { 'Retry-After': value } }));
      request();
      await flush();
      tracks(fresh);
      await vi.advanceTimersByTimeAsync(expectedDelay - 36);
      request();
      expect(spy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      request();
      await flush();
      expect(spy.mock.calls.map(([url]) => url)).toEqual([signed, fresh]);
    },
  );

  it('P1-7: discovers a genuinely new signed player URL on refresh after a signed failure', async () => {
    tracks(signed);
    const fresh = `${base}&pot=B`;
    const spy = start(async (url) => url === fresh ? json({ events: [event('new')] }) : new Response(''));
    request();
    await vi.advanceTimersByTimeAsync(1500);
    tracks(fresh);
    main!.refresh();
    await vi.advanceTimersByTimeAsync(1000);
    expect(spy.mock.calls.map(([url]) => url)).toEqual([signed, fresh]);
    expect(snapshot()[0]?.sourceKind).toBe('timedtext');
  });

  it('P1-7: caps distinct signed GETs at three across performance, player and derived tlang recovery', async () => {
    performanceUrls(signed);
    tracks(reordered);
    const spy = start(async (url) => url.includes('tlang=') ? json({ events: [event('中文')] }) : new Response(''));
    request();
    await flush();
    const second = `${base}&pot=B`;
    const third = `${base}&pot=C&fmt=json3`;
    tracks(second);
    request();
    await flush();
    await window.fetch(`${third}&tlang=zh-Hans`);
    await flush();
    performanceUrls(`${base}&pot=D`);
    tracks(`${base}&pot=E`);
    request();
    main!.refresh();
    await vi.advanceTimersByTimeAsync(2000);
    await window.fetch(`${base}&pot=F&tlang=zh-Hans`);
    await flush();
    expect(spy.mock.calls.map(([url]) => String(url)).filter((url) => !url.includes('tlang=')))
      .toEqual([signed, second, third]);
  });
});

describe('v2.4.0 timedtext de-amplification and recovery', () => {
  it('collapses reordered keys across Performance and playerResponse without rewriting the signed fetch', async () => {
    expect(buildCanonicalTimedTextKey(`${signed}#ignore`)).toBe(buildCanonicalTimedTextKey(reordered));
    performanceUrls(signed);
    tracks(reordered);
    const spy = start(async () => json({ events: [{ tStartMs: 0, wWinId: 1 }] }));
    request();
    await flush();
    request();
    await vi.advanceTimersByTimeAsync(3000);
    expect(spy.mock.calls).toEqual([[signed, { credentials: 'include' }]]);
    expect(button().title).toBe('Margin Bilingual Subtitles: YouTube Captions Unavailable');
    expect(snapshot()).toEqual([]);
  });

  it('does not replay a pending or empty native POT from performance, player metadata, or derived tlang', async () => {
    performanceUrls(reordered);
    tracks(reordered);
    let finish!: (r: Response) => void;
    const spy = start(async (url) => url.includes('tlang=') ? json({ events: [event('翻译')] })
      : new Promise((resolve) => { finish = resolve; }));
    const native = window.fetch(signed);
    request();
    expect(spy).toHaveBeenCalledTimes(1);
    finish(new Response(''));
    await native;
    await flush();
    await window.fetch(`${signed}&tlang=zh-Hans`);
    await flush();
    request();
    await vi.advanceTimersByTimeAsync(3000);
    expect(spy.mock.calls.map(([url]) => url)).toEqual([signed, `${signed}&tlang=zh-Hans`]);
    expect(snapshot()).toHaveLength(1);
  });

  it('shares an active request with concurrent derived base recovery', async () => {
    tracks(reordered);
    let finish!: (r: Response) => void;
    const spy = start(async (url) => url.includes('tlang=') ? json({ events: [event('中文')] })
      : new Promise((resolve) => { finish = resolve; }));
    request();
    await window.fetch(`${signed}&tlang=zh-Hans`);
    await flush();
    expect(spy).toHaveBeenCalledTimes(2);
    finish(json({ events: [event('日本語')] }));
    await flush();
    expect(snapshot().filter((r) => !r.trackUrl.includes('tlang='))).toHaveLength(1);
  });

  it('keeps early trackless responses eligible and bounds all-failure unsigned → hydrated signed attempts', async () => {
    tracks();
    const spy = start(async () => new Response(''));
    request();
    await flush();
    expect(spy).not.toHaveBeenCalled();
    tracks(base);
    request();
    await flush();
    Object.assign(player, { getAudioTrack: () => ({ id: 'ja.4', captionTracks: [
      { languageCode: 'ja', vssId: '.ja', url: `${base}&potc=1&pot=X` },
    ] }) });
    await vi.advanceTimersByTimeAsync(2500);
    request();
    main!.refresh();
    await vi.advanceTimersByTimeAsync(5000);
    expect(spy.mock.calls.map(([url]) => url)).toEqual([`${base}&fmt=json3`, `${base}&potc=1&pot=X`]);
  });

  it.each(['active', 'native'] as const)('suspends timedtext on %s 429 but permits anonymous fallback and later fresh URLs', async (mode) => {
    globals.ytInitialData = endpoint();
    const fresh = `${base}&pot=FRESH`;
    tracks(signed);
    const spy = start(async (url) => {
      if (url === panelUrl) return json(modern());
      if (url === fresh) return json({ events: [event('real')] });
      return new Response('', { status: 429, headers: { 'Retry-After': '28' } });
    });
    if (mode === 'native') await window.fetch(signed);
    else request();
    await flush();
    tracks(fresh);
    await vi.advanceTimersByTimeAsync(27000);
    request();
    await flush();
    expect(spy.mock.calls.map(([url]) => url)).toEqual([signed, panelUrl]);
    expect(snapshot()[0]?.provisional).toBe(true);
    await vi.advanceTimersByTimeAsync(1100);
    request();
    await flush();
    expect(spy.mock.calls.map(([url]) => url)).toEqual([signed, panelUrl, fresh]);
    expect(snapshot()[0]?.sourceKind).toBe('timedtext');
  });

  it('recovers 165 Japanese ASR segments with a single verified cookie-less POST, no clicks, and exact timing', async () => {
    globals.ytInitialData = { nested: [endpoint()] };
    globals.ytcfg = { get: () => '2.test' };
    const clicks = vi.fn();
    player.addEventListener('click', clicks);
    tracks(signed);
    const cues = [marker(0, '始まり'), marker(0.48, 'こんにちは'), marker(undefined, '声', A, '0:14'), marker(14.719, '風景'),
      ...Array.from({ length: 161 }, (_, i) => marker(40 + i * 4, `場面${i}`))];
    const spy = start(async (url) => url === panelUrl ? json({ contents: cues }) : new Response(''));
    request();
    await flush();
    request();
    await vi.advanceTimersByTimeAsync(8000);
    expect(spy).toHaveBeenCalledTimes(2);
    const [url, init] = spy.mock.calls[1];
    expect(url).toBe(panelUrl);
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', headers: { 'content-type': 'application/json' } });
    expect(JSON.parse(String(init?.body))).toEqual({ context: { client: { clientName: 'WEB', clientVersion: '2.test', hl: 'en', gl: 'US' } }, panelId, params });
    expect(clicks).not.toHaveBeenCalled();
    const [record] = snapshot();
    expect(record).toMatchObject({ videoId: A, langCode: 'ja', sourceKind: 'modern-transcript', provisional: true, timingMode: 'estimated' });
    expect(record.events).toHaveLength(165);
    expect(record.events.slice(0, 4).map((e) => e.tStartMs)).toEqual([0, 480, 14000, 14719]);
    expect(record.events[3].dDurationMs).toBe(1400);
    expect(button().getAttribute('aria-label')).toBe('Margin Bilingual Subtitles: On (Transcript Recovery)');
  });

  it('uses already hydrated transcript data for an unservable track before any POST', async () => {
    document.documentElement.lang = 'zh-CN';
    const panel = document.createElement('ytd-engagement-panel-section-list-renderer');
    panel.setAttribute('target-id', panelId);
    Object.assign(panel, { data: modern() });
    document.body.append(panel);
    Object.assign(player, { getOption: (_module: string, option: string) => option === 'serverDefaultTrack' ? { is_servable: false, languageCode: 'ja' } : null });
    const spy = start(async () => new Response(''));
    request();
    await flush();
    expect(spy).not.toHaveBeenCalled();
    expect(snapshot()[0]?.langCode).toBe('ja');
    expect(button().title).toBe('Margin 双语字幕：已开启（视频转录稿恢复）');
  });

  it('rechecks missing params once after 700ms and rejects a conflicting response', async () => {
    globals.ytInitialData = endpoint(btoa(B));
    tracks(signed);
    const spy = start(async (url) => url === panelUrl ? json(modern(B)) : new Response(''));
    request();
    await flush();
    globals.ytInitialData = endpoint();
    request();
    await vi.advanceTimersByTimeAsync(630);
    expect(spy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1200);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(snapshot()).toEqual([]);
    navigate(B);
    await window.fetch(signed.replace(A, B));
    await vi.advanceTimersByTimeAsync(2000);
    expect(spy.mock.calls.filter(([url]) => url === panelUrl)).toHaveLength(1);
  });

  it.each(['navigation', 'disable', 'destroy', 'timeout'])('aborts on %s and drops even an abort-insensitive late POST', async (reason) => {
    globals.ytInitialData = endpoint();
    tracks(signed);
    let finish!: (r: Response) => void;
    const spy = start(async (url) => url === panelUrl ? new Promise((resolve) => { finish = resolve; }) : new Response(''));
    request();
    await flush();
    const signal = spy.mock.calls[1][1]!.signal!;
    expect(signal.aborted).toBe(false);
    if (reason === 'navigation') navigate(B);
    if (reason === 'disable') trustedClick(button());
    if (reason === 'destroy') main!.destroy();
    if (reason === 'timeout') await vi.advanceTimersByTimeAsync(6000);
    expect(signal.aborted).toBe(true);
    finish(json(modern()));
    await flush();
    expect(snapshot()).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it.each([200, 429])('handles native XHR %i before resource timing, and permits real passive upgrades during cooldown', async (status) => {
    globals.ytInitialData = endpoint();
    performanceUrls(reordered);
    tracks(status === 429 ? `${base}&pot=OTHER` : reordered);
    vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(function (this: XMLHttpRequest) {
      Object.defineProperties(this, {
        status: { value: status }, responseType: { value: 'text' }, responseText: { value: '' },
        getResponseHeader: { value: () => '1' },
      });
      this.dispatchEvent(new Event('load'));
    });
    const spy = start(async (url) => url === panelUrl ? json(modern()) : json({ events: [event('player')] }));
    const xhr = new XMLHttpRequest();
    xhr.open('GET', signed);
    xhr.send();
    await vi.advanceTimersByTimeAsync(14000);
    request();
    await flush();
    expect(spy.mock.calls.map(([url]) => url)).toEqual([panelUrl]);
    expect(snapshot()[0]?.provisional).toBe(true);
    await window.fetch(signed);
    await flush();
    expect(snapshot()[0]).toMatchObject({ sourceKind: 'timedtext', events: [event('player')] });
  });

  it('passively observes exact same-origin panels, stashes SPA captures and accepts verified legacy XHR', async () => {
    start(async () => json(modern(B)));
    await window.fetch(panelUrl.replace(origin, 'https://elsewhere.example'));
    await window.fetch(panelUrl.replace('get_panel', 'get_panel_extra'));
    await flush();
    expect(snapshot()).toEqual([]);
    await window.fetch(panelUrl);
    await flush();
    expect(snapshot()[0]?.videoId).toBe(B);
    navigate(B);
    await flush();
    expect(button().title).toContain('Transcript Recovery');
    main!.destroy();
    navigate(A);
    vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(function (this: XMLHttpRequest) {
      Object.defineProperties(this, { status: { value: 200 }, responseType: { value: 'json' }, response: { value: legacy } });
      this.dispatchEvent(new Event('load'));
    });
    start(async () => new Response(''));
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${origin}/youtubei/v1/get_transcript`);
    xhr.send(JSON.stringify({ params }));
    expect(snapshot()[0]).toMatchObject({ videoId: A, sourceKind: 'legacy-transcript', provisional: true });
  });
});

describe('v2.4.0 isolated dispatch and upgrades', () => {
  it('releases suppression across silent B-roll, upgrades an in-flight real track and keeps paid translations', async () => {
    tracks(signed);
    let finish!: (r: Response) => void;
    start(async (url) => url === panelUrl ? json({ contents: [marker(0, 'こんにちは'), marker(25, '次の場面')] })
      : new Promise((resolve) => { finish = resolve; }));
    const translateBatch = translateMock();
    isolated = createSubtitleIsolatedController({ loadConfig: async () => createDefaultMarginConfig(), subscribeConfig: () => () => {}, translateBatch });
    await isolated.start();
    request();
    await window.fetch(panelUrl);
    await flush();
    tick(500);
    expect(isolated.getCues()[0]).toMatchObject({ text: 'こんにちは', trans: '大家好', dDurationMs: 1559 });
    expect(document.getElementById(NATIVE_YT_HIDE_STYLE_ID)).not.toBeNull();
    tick(5000);
    await vi.advanceTimersByTimeAsync(110);
    expect(document.getElementById(NATIVE_YT_HIDE_STYLE_ID)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(15);
    expect(document.getElementById(NATIVE_YT_HIDE_STYLE_ID)).toBeNull();
    const calls = translateBatch.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    finish(json({ events: [event('こんにちは', 400), event('次の場面', 25200)] }));
    await flush();
    expect(snapshot()).toHaveLength(1);
    expect(snapshot()[0]?.sourceKind).toBe('timedtext');
    expect(isolated.getCues()[0]).toMatchObject({ trans: '大家好', tStartMs: 400, dDurationMs: 3200 });
    expect(translateBatch).toHaveBeenCalledTimes(calls);
    await window.fetch(panelUrl);
    bridge({ type: 'caption-track-captured', videoId: A, trackUrl: panelUrl, provisional: true, transcriptSchemaVersion: 2, events: [event('late')] });
    await flush();
    expect(snapshot()[0]?.sourceKind).toBe('timedtext');
    expect(button().title).toBe('Margin Bilingual Subtitles: On');
    expect(isolated.getCues()[0]?.text).toBe('こんにちは');
  });

  it('does not carry translations across a target-language change while disabled', async () => {
    const translateBatch = translateMock();
    let change!: (config: MarginConfig) => void;
    isolated = createSubtitleIsolatedController({ translateBatch, loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: (fn) => { change = fn; return () => {}; },
    });
    await isolated.start();
    const capture = { type: 'caption-track-captured', videoId: A, events: [event('こんにちは')] };
    bridge({ ...capture, trackUrl: panelUrl, sourceKind: 'modern-transcript', transcriptSchemaVersion: 2 });
    await flush();
    expect(isolated.getCues()[0]?.trans).toBe('大家好');
    const disabled = createDefaultMarginConfig();
    disabled.subtitles.youtubeAutoEnable = false;
    change(disabled);
    bridge({ ...capture, trackUrl: base });
    translateBatch.mockClear();
    change({ ...createDefaultMarginConfig(), targetLang: 'fr' });
    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(translateBatch.mock.calls[0][0].toLang).toBe('fr');
  });

  it('never dispatches partial tlang work before config, on disabled load, after config disable or toggle-off', async () => {
    const translateBatch = translateMock();
    let load!: (config: MarginConfig) => void;
    let change!: (config: MarginConfig) => void;
    isolated = createSubtitleIsolatedController({ translateBatch, loadConfig: () => new Promise((resolve) => { load = resolve; }),
      subscribeConfig: (fn) => { change = fn; return () => {}; },
    });
    const starting = isolated.start();
    const source = { type: 'caption-track-captured', videoId: A, langCode: 'ja', trackUrl: base, events: [event('一'), event('二', 4000)] };
    const partial = { ...source, trackUrl: `${base}&tlang=zh-Hans`, events: [event('第一句')] };
    bridge(source);
    bridge(partial);
    await flush();
    expect(translateBatch).not.toHaveBeenCalled();
    const disabled = createDefaultMarginConfig();
    disabled.subtitles.youtubeAutoEnable = false;
    load(disabled);
    await starting;
    bridge(partial);
    await flush();
    expect(translateBatch).not.toHaveBeenCalled();
    change(createDefaultMarginConfig());
    expect(translateBatch).toHaveBeenCalledTimes(1);
    change(disabled);
    translateBatch.mockClear();
    bridge(partial);
    tick(4010);
    await flush();
    expect(translateBatch).not.toHaveBeenCalled();
    change(createDefaultMarginConfig());
    const toggle = document.createElement('button');
    toggle.id = SUBTITLE_TOGGLE_BUTTON_ID;
    player.querySelector('.ytp-right-controls')!.appendChild(toggle);
    trustedClick(toggle);
    translateBatch.mockClear();
    bridge(partial);
    bridge(source);
    tick(4010);
    await flush();
    expect(translateBatch).not.toHaveBeenCalled();
  });
});

describe('v2.4.1 subtitle track and renderer isolation', () => {
  const capture = (trackUrl: string, texts: string[], extra = {}) => bridge({
    type: 'caption-track-captured', videoId: A, trackUrl, langCode: 'ja',
    events: texts.map((text, i) => event(text, i * 4000)), ...extra,
  });
  const source = ['最高', '重慶到着'];
  const native = base + '&tlang=zh-Hans';

  it('hot-upgrades a v2.4.0 panel without F5 or surviving timedtext metadata, then reuses schema 2', async () => {
    const paragraph = '今からホテルまでタクシーで移動します。明日は朝から一人で街を歩きます。その後は美味しいものを食べに行きたいです。';
    const stale = { videoId: A, langCode: 'ja', trackUrl: panelUrl, provisional: true,
      events: [{ ...event(paragraph), dDurationMs: 6500 }] };
    const destroy = vi.fn();
    Object.defineProperty(window, MAIN_CONTROLLER_KEY, { configurable: true,
      value: { getCapturedTracksSnapshot: () => [stale], destroy } });
    globals.ytInitialData = endpoint();
    const fetcher = vi.fn(async (_url: RequestInfo | URL) => json({
      languageCode: 'ja', contents: [marker(0, paragraph), marker(12, '次の場面')],
    }));
    window.fetch = fetcher as typeof window.fetch;
    const translateBatch = translateMock();
    isolated = createSubtitleIsolatedController({ loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {}, translateBatch });
    await isolated.start();
    bridge({ type: 'caption-track-captured', ...stale });
    expect(isolated.getCues()).toHaveLength(0);
    main = bootYoutubeMainEntry(window);
    expect(destroy).toHaveBeenCalledOnce();
    expect(snapshot()).toHaveLength(0);
    await flush();
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([panelUrl]);
    const [fresh] = snapshot();
    expect(fresh).toMatchObject({ transcriptSchemaVersion: 2, provisional: true });
    expect(fresh.events).toHaveLength(4);
    expect(isolated.getCues()).toHaveLength(4);
    expect(isolated.getCues()[2].tStartMs).toBeGreaterThan(6500);
    bridge({ type: 'caption-track-captured', ...stale, transcriptSchemaVersion: 1 });
    expect(isolated.getCues()).toHaveLength(4);
    expect(translateBatch.mock.calls.flatMap(([req]) => req.items.map(i => i.text))).not.toContain(paragraph);
    main = bootYoutubeMainEntry(window);
    await flush();
    expect(snapshot()).toEqual([fresh]);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('keeps native timedtext when an inherited legacy transcript is obsolete', async () => {
    const track = { videoId: A, langCode: 'ja', trackUrl: base, events: [event('本物')] };
    globals.ytInitialData = endpoint();
    const fetcher = vi.fn();
    window.fetch = fetcher;
    main = createYoutubeMainController({ initialCapturedTracks: [
      { ...track, trackUrl: panelUrl, sourceKind: 'legacy-transcript' }, track,
    ] });
    main.start();
    request();
    await flush();
    expect(snapshot()).toEqual([track]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps tlang separate from panel timing, validates early and late native rows and ignores mismatched tracks', async () => {
    const translateBatch = translateMock();
    isolated = createSubtitleIsolatedController({ loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {}, translateBatch });
    await isolated.start();
    capture(native, ['最高！', '到了重庆']);
    capture(panelUrl, source, { provisional: true, transcriptSchemaVersion: 2 });
    await flush();
    expect(translateBatch.mock.calls[0][0].fromLang).toBe('ja');
    expect(isolated.getCues().map(c => c.trans)).toEqual(['下一幕', '下一幕']);
    capture(base, source);
    await flush();
    expect(isolated.getCues().map(c => c.trans)).toEqual(['下一幕', '到了重庆']);
    capture(native, ['最高です', '重慶に着いたよ']);
    capture(native.replace('lang=ja', 'lang=en'), ['错误轨道', '错误轨道']);
    capture(base + '&tlang=ja', ['混淆语种', '混淆语种']);
    capture(native, ['错误时轴', '错误时轴'], { sourceKind: 'modern-transcript', transcriptSchemaVersion: 2 });
    await flush();
    expect(isolated.getCues().map(c => c.trans)).toEqual(['下一幕', '到了重庆']);
    capture(native, ['太棒了', '重慶到着！']);
    await flush();
    expect(isolated.getCues().map(c => c.trans)).toEqual(['太棒了', '到了重庆']);
    expect(translateBatch).toHaveBeenCalledTimes(1);
  });

  it('batches interpolated sentences and only carries matching translations onto a real track', async () => {
    const translateBatch = translateMock();
    isolated = createSubtitleIsolatedController({ loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {}, translateBatch });
    await isolated.start();
    const parts = ['今からホテルまでタクシーで移動します。', '明日は朝から一人で街を歩きます。', 'その後は美味しいものを食べに行きたいです。'];
    const parsed = parseModernTranscriptPayload({ contents: [marker(0, parts.join('')), marker(12, '次の場面')] })!;
    capture(panelUrl, [], { ...parsed, langCode: 'ja', originalPrimaryLang: 'ja' });
    await flush();
    expect(translateBatch.mock.calls[0][0].items.map(i => i.text)).toEqual([...parts, '次の場面']);
    tick(11_900);
    expect(isolated.getActiveCue().original).toBe(parts[2]);
    capture(base.replace('lang=ja', 'lang=en'), ['Sticky source'], { langCode: 'en' });
    expect(isolated.getCues()[0].text).toBe(parts[0]);
    capture(base, [parts[0], '本当の二番目の文です。', parts[2]]);
    await flush();
    expect(translateBatch.mock.calls[1][0].items.map(i => i.text)).toEqual(['本当の二番目の文です。']);
    expect(isolated.getCues().map(c => c.tStartMs)).toEqual([0, 4000, 8000]);
  });

  it('preserves a single overlay during target-only webpage translation, SPA rescans and a native caption gap', async () => {
    const config = createDefaultMarginConfig();
    config.webpage.displayMode = 'target-only';
    const translateBatch = translateMock();
    isolated = createSubtitleIsolatedController({ loadConfig: async () => config,
      subscribeConfig: () => () => {}, translateBatch });
    await isolated.start();
    player.insertAdjacentHTML('beforeend', '<div class="ytp-caption-window-container"><span class="ytp-caption-segment">こんにちは</span></div><p>Player controls and captions</p>');
    document.body.insertAdjacentHTML('beforeend', '<p>This description outside the player should be translated.</p>');
    capture(panelUrl, ['こんにちは'], { provisional: true, transcriptSchemaVersion: 2 });
    tick(500);
    await flush();
    const host = document.getElementById('margin-subtitle-overlay-host')!;
    const root = host.shadowRoot!;
    const transport = translateMock();
    const renderer = new WebpageRenderer({ config, getUrl: () => window.location.href, transport });
    try {
      await renderer.translateWholePage();
      renderer.rescanSubtree(root);
      renderer.rescanSubtree(root.getElementById('margin-sub-original'));
      renderer.rescanSubtree(player.querySelector('p'));
      await vi.advanceTimersByTimeAsync(500);
      expect(transport.mock.calls.flatMap(([req]) => req.items.map(i => i.text)))
        .toEqual(['This description outside the player should be translated.']);
      expect(player.querySelectorAll('#margin-subtitle-overlay-host')).toHaveLength(1);
      expect(player.querySelector('.margin-trans-root')).toBeNull();
      expect(root.querySelector('.margin-trans-root')).toBeNull();
      expect(root.getElementById('margin-sub-original')!.textContent).toBe('こんにちは');
      expect(root.getElementById('margin-sub-translated')!.textContent).toBe('大家好');
      expect(document.getElementById(NATIVE_YT_HIDE_STYLE_ID)).not.toBeNull();
      tick(3600);
      await vi.advanceTimersByTimeAsync(100);
      expect(document.getElementById(NATIVE_YT_HIDE_STYLE_ID)).not.toBeNull();
      await vi.advanceTimersByTimeAsync(30);
      expect(root.getElementById('margin-sub-wrap')!.hidden).toBe(true);
      expect(document.getElementById(NATIVE_YT_HIDE_STYLE_ID)).toBeNull();
    } finally {
      renderer.destroy();
    }
  });
});
