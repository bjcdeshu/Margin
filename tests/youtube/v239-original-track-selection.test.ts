import { trustedClick, postFixture } from './bridge-fixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import type { MarginConfig, YoutubeMainBridgeMessage } from '@shared/types';
import {
  createSubtitleIsolatedController,
  ISOLATED_CONTROLLER_KEY,
  NATIVE_YT_HIDE_STYLE_ID,
  SUBTITLE_OVERLAY_HOST_ID,
} from '../../src/youtube/isolated-entry';
import {
  createYoutubeMainController,
  deriveBaseTimedTextUrlFromTlang,
  extractPrimaryYoutubeLang,
  MAIN_CONTROLLER_KEY,
  normalizeYoutubeLangTag,
  SUBTITLE_TOGGLE_BUTTON_ID,
} from '../../src/youtube/main-entry';
import type { PipCapableVideoElement } from '../../src/youtube/pip-player';

function createMockVideo(
  overrides: Partial<PipCapableVideoElement> = {},
): PipCapableVideoElement {
  const video = document.createElement('video') as PipCapableVideoElement;
  video.className = 'html5-main-video';
  Object.defineProperty(video, 'readyState', { value: 4, configurable: true });
  Object.defineProperty(video, 'videoWidth', { value: 1920, configurable: true });
  Object.defineProperty(video, 'videoHeight', { value: 1080, configurable: true });
  Object.defineProperty(video, 'duration', { value: 600, configurable: true });
  video.play = vi.fn().mockResolvedValue(undefined);
  video.pause = vi.fn();
  Object.assign(video, overrides);
  return video;
}

function setHappyUrl(url: string): void {
  const happyWin = window as unknown as {
    happyDOM?: { setURL: (targetUrl: string) => void };
  };
  if (happyWin.happyDOM?.setURL) {
    happyWin.happyDOM.setURL(url);
  } else {
    Object.defineProperty(window, 'location', {
      value: new URL(url),
      configurable: true,
    });
  }
}

function createMockTranslateFn(prefix = '译:') {
  return vi.fn(
    async (req: {
      requestId: string;
      items: Array<{ id: number; text: string }>;
    }) => ({
      ok: true,
      requestId: req.requestId,
      providerId: 'mock',
      model: 'mock',
      items: req.items.map((it) => ({
        id: it.id,
        trans: it.text === '上海に来ました' ? '我到上海了' : `${prefix}${it.text}`,
      })),
      diagnostic: {} as never,
    }),
  );
}

describe('v2.3.9 YouTube Smart Original-Audio Track Selection, POT Reuse & Recovery', () => {
  const originalFetch = window.fetch;
  const originalXhrOpen = XMLHttpRequest.prototype.open;
  const originalXhrSend = XMLHttpRequest.prototype.send;

  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    delete (window as unknown as Record<string, unknown>)[ISOLATED_CONTROLLER_KEY];
    delete (window as unknown as Record<string, unknown>)[MAIN_CONTROLLER_KEY];
  });

  afterEach(() => {
    vi.useRealTimers();
    window.fetch = originalFetch;
    XMLHttpRequest.prototype.open = originalXhrOpen;
    XMLHttpRequest.prototype.send = originalXhrSend;
    delete (window as unknown as Record<string, unknown>)[ISOLATED_CONTROLLER_KEY];
    delete (window as unknown as Record<string, unknown>)[MAIN_CONTROLLER_KEY];
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  it('normalizes YouTube language tags/audioTrackIds/vssIds and strips tlang while preserving pot', () => {
    expect(normalizeYoutubeLangTag('ja.4')).toBe('ja');
    expect(normalizeYoutubeLangTag('en-US.10')).toBe('en-us');
    expect(normalizeYoutubeLangTag('a.ja')).toBe('ja');
    expect(normalizeYoutubeLangTag('.en-GB.CC1')).toBe('en-gb');
    expect(normalizeYoutubeLangTag('zh_Hans')).toBe('zh-hans');
    expect(normalizeYoutubeLangTag('auto')).toBe('');

    expect(extractPrimaryYoutubeLang('en-US.10')).toBe('en');
    expect(extractPrimaryYoutubeLang('a.zh-Hans')).toBe('zh');

    const derived = deriveBaseTimedTextUrlFromTlang(
      'https://www.youtube.com/api/timedtext?v=abc123456&lang=en&kind=asr&tlang=zh-Hans&potc=1&pot=SIGNED_POT',
    );
    const parsed = new URL(derived);
    expect(parsed.searchParams.get('tlang')).toBeNull();
    expect(parsed.searchParams.get('lang')).toBe('en');
    expect(parsed.searchParams.get('pot')).toBe('SIGNED_POT');
    expect(parsed.searchParams.get('potc')).toBe('1');
    expect(parsed.searchParams.get('fmt')).toBe('json3');
  });

  it('prefers video original-audio language (a.ja) with signed pot= from getAudioTrack() over sticky Auto-dubbed a.en', async () => {
    setHappyUrl('https://www.youtube.com/watch?v=autoDubJa01');

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const video = createMockVideo({ currentTime: 0.5 });
    playerEl.append(video, rightControls);
    document.body.appendChild(playerEl);

    Object.assign(playerEl, {
      getOption: (mod: string, opt: string) => {
        if (mod === 'captions' && opt === 'track') {
          // Simulates YouTube `yt-player-caption-sticky-language: en-US` forcing `a.en`
          return { vss_id: 'a.en', languageCode: 'en', kind: 'asr' };
        }
        if (mod === 'captions' && opt === 'serverDefaultTrack') {
          return { vss_id: 'a.ja', languageCode: 'ja', kind: 'asr' };
        }
        return null;
      },
      getAudioTrack: () => ({
        id: '251;original_ja',
        meta: { name: 'Japanese original', id: 'ja.4', isDefault: true, isAutoDubbed: false },
        captionTracks: [
          {
            vssId: 'a.ja',
            languageCode: 'ja',
            kind: 'asr',
            url: 'https://www.youtube.com/api/timedtext?v=autoDubJa01&kind=asr&lang=ja&potc=1&pot=LIVE_SIGNED_JA',
          },
          {
            vssId: 'a.en',
            languageCode: 'en',
            kind: 'asr',
            url: 'https://www.youtube.com/api/timedtext?v=autoDubJa01&kind=asr&lang=en&potc=1&pot=LIVE_SIGNED_EN',
          },
        ],
      }),
      getPlayerResponse: () => ({
        videoDetails: { videoId: 'autoDubJa01' },
        streamingData: {
          adaptiveFormats: [
            {
              mimeType: 'audio/webm; codecs="opus"',
              xtags: 'acont=dubbed-auto:lang=en-US',
              audioTrack: { id: 'en-US.10', displayName: 'English (US)', audioIsDefault: false },
            },
            {
              mimeType: 'audio/webm; codecs="opus"',
              xtags: 'acont=original:lang=ja',
              audioTrack: { id: 'ja.4', displayName: 'Japanese original', audioIsDefault: true },
            },
          ],
        },
        captions: {
          playerCaptionsTracklistRenderer: {
            defaultAudioTrackIndex: 0,
            audioTracks: [
              { audioTrackId: 'ja.4', defaultCaptionTrackIndex: 1, captionTrackIndices: [1, 0] },
              { audioTrackId: 'en-US.10', defaultCaptionTrackIndex: 1, captionTrackIndices: [1, 0] },
            ],
            captionTracks: [
              {
                vssId: 'a.en',
                languageCode: 'en',
                kind: 'asr',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=autoDubJa01&kind=asr&lang=en',
              },
              {
                vssId: 'a.ja',
                languageCode: 'ja',
                kind: 'asr',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=autoDubJa01&kind=asr&lang=ja',
              },
            ],
          },
        },
      }),
    });

    const requestedUrls: string[] = [];
    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('lang=ja') && url.includes('pot=LIVE_SIGNED_JA')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: '上海に来ました' }] }],
          }),
          { status: 200 },
        );
      }
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    const mainCtrl = createYoutubeMainController();
    const isolatedCtrl = createSubtitleIsolatedController({
      loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {},
      translateBatch: createMockTranslateFn('中:'),
    });

    mainCtrl.start();
    await isolatedCtrl.start();

    await vi.waitFor(() => {
      expect(isolatedCtrl.getCues()[0]).toMatchObject({
        text: '上海に来ました',
        trans: '我到上海了',
      });
    });

    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('lang=ja');
    expect(requestedUrls[0]).toContain('pot=LIVE_SIGNED_JA');

    isolatedCtrl.destroy();
    mainCtrl.destroy();
  });

  it('auto-corrects sticky foreign track on new video, respects per-video manual menu selection, resets on next video, and falls back when original returns empty', async () => {
    setHappyUrl('https://www.youtube.com/watch?v=stickyVidJa');

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const settingsMenu = document.createElement('div');
    settingsMenu.className = 'ytp-settings-menu';
    const qualityMenuItem = document.createElement('div');
    qualityMenuItem.className = 'ytp-menuitem';
    qualityMenuItem.textContent = '2160p';
    const captionMenuItem = document.createElement('div');
    captionMenuItem.className = 'ytp-menuitem';
    captionMenuItem.textContent = 'English (auto-generated)';
    settingsMenu.append(qualityMenuItem, captionMenuItem);
    const video = createMockVideo({ currentTime: 0.4 });
    playerEl.append(video, rightControls, settingsMenu);
    document.body.appendChild(playerEl);

    let activeTrackOpt: { vss_id: string; languageCode: string; kind?: string } = {
      vss_id: 'a.en',
      languageCode: 'en',
      kind: 'asr',
    };
    let activeVideoId = 'stickyVidJa';
    let originalTrackReturnsEmpty = false;

    const responsesByVideo: Record<string, unknown> = {
      stickyVidJa: {
        videoDetails: { videoId: 'stickyVidJa' },
        streamingData: {
          adaptiveFormats: [
            {
              mimeType: 'audio/webm',
              xtags: 'acont=original:lang=ja',
              audioTrack: { id: 'ja.4', displayName: 'Japanese original', audioIsDefault: true },
            },
          ],
        },
        captions: {
          playerCaptionsTracklistRenderer: {
            defaultAudioTrackIndex: 0,
            audioTracks: [{ audioTrackId: 'ja.4', defaultCaptionTrackIndex: 1 }],
            captionTracks: [
              {
                vssId: 'a.en',
                languageCode: 'en',
                kind: 'asr',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=stickyVidJa&lang=en&kind=asr',
              },
              {
                vssId: 'a.ja',
                languageCode: 'ja',
                kind: 'asr',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=stickyVidJa&lang=ja&kind=asr',
              },
            ],
          },
        },
      },
      nextVidEn: {
        videoDetails: { videoId: 'nextVidEn' },
        streamingData: {
          adaptiveFormats: [
            {
              mimeType: 'audio/webm',
              xtags: 'acont=original:lang=en-US',
              audioTrack: { id: 'en-US.10', displayName: 'English original', audioIsDefault: true },
            },
          ],
        },
        captions: {
          playerCaptionsTracklistRenderer: {
            defaultAudioTrackIndex: 0,
            audioTracks: [{ audioTrackId: 'en-US.10', defaultCaptionTrackIndex: 2 }],
            captionTracks: [
              {
                vssId: 'a.ja',
                languageCode: 'ja',
                kind: 'asr',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=nextVidEn&lang=ja&kind=asr',
              },
              {
                vssId: 'a.en',
                languageCode: 'en',
                kind: 'asr',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=nextVidEn&lang=en&kind=asr',
              },
              {
                vssId: '.en',
                languageCode: 'en',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=nextVidEn&lang=en&vss_id=.en',
              },
            ],
          },
        },
      },
      fallbackVidJa: {
        videoDetails: { videoId: 'fallbackVidJa' },
        streamingData: {
          adaptiveFormats: [
            {
              mimeType: 'audio/webm',
              xtags: 'acont=original:lang=ja',
              audioTrack: { id: 'ja.4', displayName: 'Japanese original', audioIsDefault: true },
            },
          ],
        },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [
              {
                vssId: 'a.en',
                languageCode: 'en',
                kind: 'asr',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=fallbackVidJa&lang=en&kind=asr',
              },
              {
                vssId: 'a.ja',
                languageCode: 'ja',
                kind: 'asr',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=fallbackVidJa&lang=ja&kind=asr',
              },
            ],
          },
        },
      },
    };

    Object.assign(playerEl, {
      getOption: (mod: string, opt: string) =>
        mod === 'captions' && opt === 'track' ? activeTrackOpt : null,
      getPlayerResponse: () => responsesByVideo[activeVideoId],
    });

    const fetchedUrls: string[] = [];
    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('v=stickyVidJa') && url.includes('lang=ja')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: '原声日语字幕' }] }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('v=stickyVidJa') && url.includes('lang=en')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Dubbed English CC' }] }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('v=nextVidEn') && url.includes('vss_id=.en')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Creator Manual EN' }] }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('v=nextVidEn') && url.includes('lang=ja')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Sticky JA on EN video' }] }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('v=fallbackVidJa') && url.includes('lang=ja') && originalTrackReturnsEmpty) {
        return new Response('', { status: 200 });
      }
      if (url.includes('v=fallbackVidJa') && url.includes('lang=en')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Fallback EN survives' }] }],
          }),
          { status: 200 },
        );
      }
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    const mainCtrl = createYoutubeMainController();
    const isolatedCtrl = createSubtitleIsolatedController({
      loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {},
      translateBatch: createMockTranslateFn('译:'),
    });

    mainCtrl.start();
    await isolatedCtrl.start();

    // 1. User clicks unrelated Quality menu item (active caption option does NOT change)
    qualityMenuItem.click();

    // YouTube auto-fires sticky `a.en` on Japanese original video -> Margin borrows `pot=POT_STICKY_1` and upgrades to `a.ja`!
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=stickyVidJa&lang=en&kind=asr&pot=POT_STICKY_1&fmt=json3',
    );
    await vi.waitFor(() => {
      expect(isolatedCtrl.getCues()[0]?.text).toBe('原声日语字幕');
    });
    expect(
      fetchedUrls.some(
        (u) => u.includes('v=stickyVidJa') && u.includes('lang=ja') && u.includes('pot=POT_STICKY_1'),
      ),
    ).toBe(true);

    // 2. Now user manually clicks Subtitles/CC -> English (changing player's active caption track) -> respected for THIS video!
    activeTrackOpt = { vss_id: 'a.ja', languageCode: 'ja', kind: 'asr' };
    captionMenuItem.addEventListener(
      'click',
      () => {
        activeTrackOpt = { vss_id: 'a.en', languageCode: 'en', kind: 'asr' };
      },
      { once: true },
    );
    captionMenuItem.click();
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=stickyVidJa&lang=en&kind=asr&pot=POT_MANUAL&fmt=json3',
    );
    await vi.waitFor(() => {
      expect(isolatedCtrl.getCues()[0]?.text).toBe('Dubbed English CC');
    });

    // 3. Navigate to next video (`nextVidEn`, English original): manual override resets!
    // Even if YouTube sticky memory requests `a.ja`, Margin automatically picks manual `.en` over `a.en` & `a.ja`!
    activeVideoId = 'nextVidEn';
    activeTrackOpt = { vss_id: 'a.ja', languageCode: 'ja', kind: 'asr' };
    setHappyUrl('https://www.youtube.com/watch?v=nextVidEn');
    window.dispatchEvent(new Event('yt-navigate-finish'));

    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=nextVidEn&lang=ja&kind=asr&pot=POT_NEXT_EN&fmt=json3',
    );
    await vi.waitFor(() => {
      expect(isolatedCtrl.getCues()[0]?.text).toBe('Creator Manual EN');
    });
    expect(
      fetchedUrls.some(
        (u) => u.includes('v=nextVidEn') && u.includes('vss_id=.en') && u.includes('pot=POT_NEXT_EN'),
      ),
    ).toBe(true);

    // 4. Graceful fallback: if original `a.ja` returns empty 200, Margin falls back to captured `a.en`!
    activeVideoId = 'fallbackVidJa';
    originalTrackReturnsEmpty = true;
    activeTrackOpt = { vss_id: 'a.en', languageCode: 'en', kind: 'asr' };
    setHappyUrl('https://www.youtube.com/watch?v=fallbackVidJa');
    window.dispatchEvent(new Event('yt-navigate-finish'));

    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=fallbackVidJa&lang=en&kind=asr&pot=POT_FALLBACK&fmt=json3',
    );
    await vi.waitFor(() => {
      expect(isolatedCtrl.getCues()[0]?.text).toBe('Fallback EN survives');
    });

    isolatedCtrl.destroy();
    mainCtrl.destroy();
  });

  it('recovers base source track from a tlang-only timedtext request preserving pot= and merges with 0 LLM calls', async () => {
    setHappyUrl('https://www.youtube.com/watch?v=tlangOnly01');

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const video = createMockVideo({ currentTime: 0.5 });
    playerEl.append(video, rightControls);
    document.body.appendChild(playerEl);

    const fetchedUrls: string[] = [];
    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('tlang=zh-Hans')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: '原生中文自动翻译' }] }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('v=tlangOnly01') && url.includes('lang=en') && !url.includes('tlang=')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Base English from stripped tlang' }] }],
          }),
          { status: 200 },
        );
      }
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    const translateSpy = createMockTranslateFn('PaidLLM:');
    const mainCtrl = createYoutubeMainController();
    const isolatedCtrl = createSubtitleIsolatedController({
      loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {},
      translateBatch: translateSpy,
    });

    mainCtrl.start();
    await isolatedCtrl.start();

    // YouTube ONLY requests a `tlang=zh-Hans` URL (never directly fetching base `lang=en`)
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=tlangOnly01&lang=en&kind=asr&tlang=zh-Hans&pot=POT_TLANG_ONLY&fmt=json3',
    );

    await vi.waitFor(() => {
      expect(isolatedCtrl.getCues()[0]).toMatchObject({
        text: 'Base English from stripped tlang',
        trans: '原生中文自动翻译',
      });
    });

    // Derived base URL preserved `pot=POT_TLANG_ONLY` and removed `tlang`, and 0 paid LLM calls fired!
    expect(
      fetchedUrls.some(
        (u) =>
          u.includes('v=tlangOnly01') &&
          u.includes('pot=POT_TLANG_ONLY') &&
          !u.includes('tlang='),
      ),
    ).toBe(true);
    expect(translateSpy).toHaveBeenCalledTimes(0);

    isolatedCtrl.destroy();
    mainCtrl.destroy();
  });

  it('captures XHR document/arraybuffer responses and retries newly appeared pot= perf URL when Margin toggle or CC is clicked', async () => {
    setHappyUrl('https://www.youtube.com/watch?v=xhrAndRetry01');

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const video = createMockVideo({ currentTime: 0.4 });
    playerEl.append(video, rightControls);
    document.body.appendChild(playerEl);

    let perfEntries: Array<{ name: string }> = [
      { name: 'https://www.youtube.com/api/timedtext?v=xhrAndRetry01&lang=en&fmt=json3' },
    ];
    const perfSpy = vi
      .spyOn(window.performance, 'getEntriesByType')
      .mockImplementation(() => perfEntries as unknown as PerformanceEntryList);

    const fetchedUrls: string[] = [];
    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('pot=NEW_POT_AFTER_CC')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Recovered after retry' }] }],
          }),
          { status: 200 },
        );
      }
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    // 1. Test arraybuffer XHR capture
    const capturedMessages: YoutubeMainBridgeMessage[] = [];
    const onMsg = (ev: MessageEvent) => {
      if (
        ev.data?.source === BRAND.ytBridgeSourceMain &&
        ev.data?.type === 'caption-track-captured'
      ) {
        capturedMessages.push(ev.data as YoutubeMainBridgeMessage);
      }
    };
    window.addEventListener('message', onMsg);

    XMLHttpRequest.prototype.send = function mockArrayBufferSend(this: XMLHttpRequest) {
      const bytes = new TextEncoder().encode(
        JSON.stringify({
          events: [{ tStartMs: 0, dDurationMs: 2500, segs: [{ utf8: 'ArrayBuffer cue' }] }],
        }),
      );
      Object.defineProperty(this, 'responseType', { value: 'arraybuffer', configurable: true });
      Object.defineProperty(this, 'response', { value: bytes.buffer, configurable: true });
      this.dispatchEvent(new Event('load'));
    };

    const mainCtrl = createYoutubeMainController();
    mainCtrl.start();

    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'https://www.youtube.com/api/timedtext?v=xhrAndRetry01&lang=en&fmt=json3');
    xhr.send();

    await vi.waitFor(() => {
      expect(capturedMessages).toHaveLength(1);
    });
    expect(capturedMessages[0]).toMatchObject({
      videoId: 'xhrAndRetry01',
      events: [{ tStartMs: 0, dDurationMs: 2500, segs: [{ utf8: 'ArrayBuffer cue' }] }],
    });
    mainCtrl.destroy();
    window.removeEventListener('message', onMsg);

    // 2. Test retry when initial unsigned perf fails and later a new `pot=` URL appears before clicking toggle button ON
    XMLHttpRequest.prototype.send = originalXhrSend;
    setHappyUrl('https://www.youtube.com/watch?v=retryNewPot02');
    perfEntries = [
      { name: 'https://www.youtube.com/api/timedtext?v=retryNewPot02&lang=en&fmt=json3' },
    ];
    fetchedUrls.length = 0;

    const mainRetry = createYoutubeMainController();
    const isoRetry = createSubtitleIsolatedController({
      loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {},
      translateBatch: createMockTranslateFn('重:'),
    });
    mainRetry.start();
    await isoRetry.start();

    await vi.waitFor(() => {
      expect(fetchedUrls).toHaveLength(1);
    });
    expect(isoRetry.getCues()).toHaveLength(0);

    // Now YouTube loads a fresh signed `pot=` URL; user toggles Margin OFF -> ON (wait past cooldown or verify retry)
    perfEntries = [
      { name: 'https://www.youtube.com/api/timedtext?v=retryNewPot02&lang=en&fmt=json3' },
      {
        name: 'https://www.youtube.com/api/timedtext?v=retryNewPot02&lang=en&pot=NEW_POT_AFTER_CC&fmt=json3',
      },
    ];
    // Re-enable via button click after cooldown passes
    const subBtn = document.getElementById(SUBTITLE_TOGGLE_BUTTON_ID) as HTMLButtonElement;
    expect(subBtn).not.toBeNull();
    // Simulate elapsed cooldown by toggling after a mock Date.now shift
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);
    trustedClick(subBtn); // OFF
    trustedClick(subBtn); // ON -> retries new pot= URL without re-fetching old failed unsigned URL!
    await vi.waitFor(() => {
      expect(isoRetry.getCues()[0]?.text).toBe('Recovered after retry');
    });
    expect(fetchedUrls).toEqual([
      'https://www.youtube.com/api/timedtext?v=retryNewPot02&lang=en&fmt=json3',
      'https://www.youtube.com/api/timedtext?v=retryNewPot02&lang=en&pot=NEW_POT_AFTER_CC&fmt=json3',
    ]);

    nowSpy.mockRestore();
    perfSpy.mockRestore();
    isoRetry.destroy();
    mainRetry.destroy();
  });

  it('does not hide native YouTube captions in target-only mode when active cue translation fails/is missing', async () => {
    setHappyUrl('https://www.youtube.com/watch?v=targetOnlyGuard01');

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const video = createMockVideo({ currentTime: 0.5 });
    playerEl.appendChild(video);
    document.body.appendChild(playerEl);

    const cfg: MarginConfig = {
      ...createDefaultMarginConfig(),
      subtitles: {
        ...createDefaultMarginConfig().subtitles,
        displayMode: 'target-only',
      },
    };

    const isolated = createSubtitleIsolatedController({
      loadConfig: async () => cfg,
      subscribeConfig: () => () => {},
      translateBatch: vi.fn(async (req) => ({
        ok: false,
        requestId: req.requestId,
        providerId: 'mock',
        model: 'mock',
        items: [],
        error: { code: 'NETWORK', message: 'fail', retryable: true },
        diagnostic: {} as never,
      })),
    });
    await isolated.start();

    postFixture(
      {
        source: BRAND.ytBridgeSourceMain,
        type: 'caption-track-captured',
        videoId: 'targetOnlyGuard01',
        langCode: 'en',
        trackUrl: 'https://www.youtube.com/api/timedtext?v=targetOnlyGuard01&lang=en&fmt=json3',
        events: [{ tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'Speaker is talking' }] }],
      } satisfies YoutubeMainBridgeMessage,
      '*',
    );
    postFixture(
      {
        source: BRAND.ytBridgeSourceMain,
        type: 'playhead-tick',
        videoId: 'targetOnlyGuard01',
        currentTimeMs: 600,
        paused: false,
      } satisfies YoutubeMainBridgeMessage,
      '*',
    );

    await vi.waitFor(() => {
      expect(isolated.getCues()).toHaveLength(1);
      expect(document.getElementById(SUBTITLE_OVERLAY_HOST_ID)).not.toBeNull();
    });

    // Margin wrapper is hidden because target-only has no translation yet,
    // so native YouTube captions MUST NOT be suppressed!
    const wrap = document
      .getElementById(SUBTITLE_OVERLAY_HOST_ID)
      ?.shadowRoot?.getElementById('margin-sub-wrap');
    expect(wrap?.hidden).toBe(true);
    expect(document.getElementById(NATIVE_YT_HIDE_STYLE_ID)).toBeNull();

    isolated.destroy();
  });

  it('restores native captions immediately when target-only transitions from a translated cue to an untranslated cue (P1 #5)', async () => {
    setHappyUrl('https://www.youtube.com/watch?v=targetOnlyTransToFail');

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const video = createMockVideo({ currentTime: 0.5 });
    playerEl.appendChild(video);
    document.body.appendChild(playerEl);

    const cfg: MarginConfig = {
      ...createDefaultMarginConfig(),
      subtitles: {
        ...createDefaultMarginConfig().subtitles,
        displayMode: 'target-only',
        preTranslate: false,
      },
    };

    const isolated = createSubtitleIsolatedController({
      loadConfig: async () => cfg,
      subscribeConfig: () => () => {},
      translateBatch: vi.fn(
        async (req: {
          requestId: string;
          items: Array<{ id: number; text: string }>;
        }) => ({
          ok: true,
          requestId: req.requestId,
          providerId: 'mock',
          model: 'mock',
          // Only translate cue 1, omit cue 2 (simulating partial failure/untranslated cue)
          items: req.items
            .filter((it) => it.text === 'Translated cue one')
            .map((it) => ({ id: it.id, trans: '已翻译第一句' })),
          diagnostic: {} as never,
        }),
      ),
    });
    await isolated.start();

    postFixture(
      {
        source: BRAND.ytBridgeSourceMain,
        type: 'caption-track-captured',
        videoId: 'targetOnlyTransToFail',
        langCode: 'en',
        trackUrl: 'https://www.youtube.com/api/timedtext?v=targetOnlyTransToFail&lang=en&fmt=json3',
        events: [
          { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'Translated cue one' }] },
          { tStartMs: 60_000, dDurationMs: 4000, segs: [{ utf8: 'Untranslated cue two' }] },
        ],
      } satisfies YoutubeMainBridgeMessage,
      '*',
    );
    postFixture(
      {
        source: BRAND.ytBridgeSourceMain,
        type: 'playhead-tick',
        videoId: 'targetOnlyTransToFail',
        currentTimeMs: 500,
        paused: true,
      } satisfies YoutubeMainBridgeMessage,
      '*',
    );

    await vi.waitFor(() => {
      expect(document.getElementById(NATIVE_YT_HIDE_STYLE_ID)).not.toBeNull();
    });

    // Seek while paused directly into cue 2 (untranslated) -> must cancel clearTimer and unsuppress native captions
    postFixture(
      {
        source: BRAND.ytBridgeSourceMain,
        type: 'playhead-tick',
        videoId: 'targetOnlyTransToFail',
        currentTimeMs: 60_500,
        paused: true,
        seeked: true,
      },
      '*',
    );

    await new Promise((r) => setTimeout(r, 170));
    expect(document.getElementById(NATIVE_YT_HIDE_STYLE_ID)).toBeNull();

    // Seek into a timeline gap (20s, where Margin has no cue) in target-only mode -> native captions stay visible!
    postFixture(
      {
        source: BRAND.ytBridgeSourceMain,
        type: 'playhead-tick',
        videoId: 'targetOnlyTransToFail',
        currentTimeMs: 20_000,
        paused: true,
        seeked: true,
      },
      '*',
    );
    await new Promise((r) => setTimeout(r, 170));
    expect(document.getElementById(NATIVE_YT_HIDE_STYLE_ID)).toBeNull();

    isolated.destroy();
  });

  it('guards delayed res.text() races, locks original against repeat foreign captures, rejects off-origin POT targets, ignores metadata-only JSON3, and handles XHR abort/reuse (P1 #1-#4, P2 #6-#11)', async () => {
    setHappyUrl('https://www.youtube.com/watch?v=raceGuardVidA');

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const settingsMenu = document.createElement('div');
    settingsMenu.className = 'ytp-settings-menu';
    const menuItem = document.createElement('div');
    menuItem.className = 'ytp-menuitem';
    settingsMenu.appendChild(menuItem);
    const video = createMockVideo({ currentTime: 0.4 });
    playerEl.append(video, rightControls, settingsMenu);
    document.body.appendChild(playerEl);

    let activeOpt: { vss_id: string; languageCode: string; kind?: string } = {
      vss_id: 'a.en',
      languageCode: 'en',
      kind: 'asr',
    };
    let resolveDelayedOrigText!: (text: string) => void;
    let activeVid = 'raceGuardVidA';

    // Explicit original Japanese in getAvailableAudioTracks() must beat dubbed defaultAudioTrackIndex=0 (en-US.10),
    // and live signed URL in getAudioTrack() must be preferred over stale playerResponse URL, while off-origin URLs are rejected!
    Object.assign(playerEl, {
      getOption: (mod: string, opt: string) => {
        if (mod === 'captions' && opt === 'track') return activeOpt;
        if (mod === 'captions' && opt === 'serverDefaultTrack') {
          return { vss_id: 'a.en', languageCode: 'en', kind: 'asr' };
        }
        return null;
      },
      getAvailableAudioTracks: () =>
        activeVid === 'raceGuardVidA'
          ? [
              {
                id: '251;dub',
                meta: { id: 'en-US.10', name: 'English (US)', isDefault: true, isAutoDubbed: true },
                captionTracks: [],
              },
              {
                id: '251;orig',
                meta: { id: 'ja.4', name: 'Japanese original', isDefault: false, isAutoDubbed: false },
                captionTracks: [
                  {
                    vssId: 'a.ja',
                    languageCode: 'ja',
                    kind: 'asr',
                    url: 'https://www.youtube.com/api/timedtext?v=raceGuardVidA&lang=ja&kind=asr&pot=LIVE_JA_POT',
                  },
                  {
                    vssId: 'a.evil',
                    languageCode: 'ja',
                    url: 'https://evil.example/api/timedtext?v=raceGuardVidA&lang=ja',
                  },
                ],
              },
            ]
          : [],
      getPlayerResponse: () => {
        if (activeVid === 'raceGuardVidA') {
          return {
            videoDetails: { videoId: 'raceGuardVidA' },
            captions: {
              playerCaptionsTracklistRenderer: {
                defaultAudioTrackIndex: 0,
                audioTracks: [{ audioTrackId: 'en-US.10', defaultCaptionTrackIndex: 0 }],
                captionTracks: [
                  {
                    vssId: 'a.en',
                    languageCode: 'en',
                    kind: 'asr',
                    baseUrl: 'https://www.youtube.com/api/timedtext?v=raceGuardVidA&lang=en&kind=asr',
                  },
                  {
                    vssId: 'a.ja',
                    languageCode: 'ja',
                    kind: 'asr',
                    baseUrl: 'https://www.youtube.com/api/timedtext?v=raceGuardVidA&lang=ja&kind=asr&pot=STALE_PR_POT',
                  },
                ],
              },
            },
          };
        }
        if (activeVid === 'evilOriginVid') {
          return {
            videoDetails: { videoId: 'evilOriginVid' },
            streamingData: {
              adaptiveFormats: [
                {
                  mimeType: 'audio/webm',
                  xtags: 'acont=original:lang=ja',
                  audioTrack: { id: 'ja.4', displayName: 'Japanese original', audioIsDefault: true },
                },
              ],
            },
            captions: {
              playerCaptionsTracklistRenderer: {
                captionTracks: [
                  {
                    vssId: 'a.ja',
                    languageCode: 'ja',
                    kind: 'asr',
                    baseUrl: 'https://attacker.example/api/timedtext?v=evilOriginVid&lang=ja',
                  },
                ],
              },
            },
          };
        }
        return {
          videoDetails: { videoId: activeVid },
          captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } },
        };
      },
    });

    const fetchedUrls: string[] = [];
    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('pot=LIVE_JA_POT')) {
        // Hold res.text() open so we can verify delayed body resolution cannot overwrite manual override or new video!
        return {
          ok: true,
          status: 200,
          url,
          clone() { return this; },
          text: () => new Promise<string>((resolve) => { resolveDelayedOrigText = resolve; }),
        } as unknown as Response;
      }
      if (url.includes('v=raceGuardVidA') && url.includes('lang=en')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'English track A' }] }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('v=raceGuardVidA') && url.includes('pot=STALE_PR_POT')) {
        // Metadata-only JSON3 events (zero displayable cues) -> must NOT count as usable capture!
        return new Response(
          JSON.stringify({ events: [{ tStartMs: 0, wWinId: 1 }] }),
          { status: 200 },
        );
      }
      if (url.includes('v=evilOriginVid') && url.includes('lang=en')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Safe YT English' }] }],
          }),
          { status: 200 },
        );
      }
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    const mainCtrl = createYoutubeMainController();
    const isoCtrl = createSubtitleIsolatedController({
      loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {},
      translateBatch: createMockTranslateFn('护:'),
    });

    mainCtrl.start();
    await isoCtrl.start();

    // Trigger sticky English on raceGuardVidA -> starts LIVE_JA_POT fetch whose res.text() is held open
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=raceGuardVidA&lang=en&kind=asr&pot=INIT_EN_POT&fmt=json3',
    );
    await vi.waitFor(() => {
      expect(typeof resolveDelayedOrigText).toBe('function');
    });

    // User manually switches to English while delayed Japanese res.text() is still unresolved!
    menuItem.addEventListener(
      'click',
      () => {
        activeOpt = { vss_id: '.en', languageCode: 'en' };
      },
      { once: true },
    );
    menuItem.click();
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=raceGuardVidA&lang=en&vss_id=.en&fmt=json3',
    );
    await vi.waitFor(() => {
      expect(isoCtrl.getCues()[0]?.text).toBe('English track A');
    });

    // Now release the late Japanese body -> MUST NOT overwrite user's manual English choice!
    resolveDelayedOrigText(
      JSON.stringify({
        events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Late Japanese overwrite' }] }],
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(isoCtrl.getCues()[0]?.text).toBe('English track A');

    // Navigate to evilOriginVid -> off-origin caption URL MUST NEVER be fetched or receive POT!
    activeVid = 'evilOriginVid';
    setHappyUrl('https://www.youtube.com/watch?v=evilOriginVid');
    window.dispatchEvent(new Event('yt-navigate-finish'));
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=evilOriginVid&lang=en&pot=SECRET_POT_NEVER_LEAK&fmt=json3',
    );
    await vi.waitFor(() => {
      expect(isoCtrl.getCues()[0]?.text).toBe('Safe YT English');
    });
    expect(fetchedUrls.some((u) => u.includes('attacker.example') || u.includes('evil.example'))).toBe(false);

    isoCtrl.destroy();
    mainCtrl.destroy();

    // Verify XHR abort + reuse with XML `document` response labels strictly with the second URL (P2 #11)
    setHappyUrl('https://www.youtube.com/watch?v=xhrReuseVid');
    const capturedXhr: YoutubeMainBridgeMessage[] = [];
    const onXhrMsg = (ev: MessageEvent) => {
      if (
        ev.data?.source === BRAND.ytBridgeSourceMain &&
        ev.data?.type === 'caption-track-captured'
      ) {
        capturedXhr.push(ev.data as YoutubeMainBridgeMessage);
      }
    };
    window.addEventListener('message', onXhrMsg);

    let sendCount = 0;
    XMLHttpRequest.prototype.send = function mockReuseSend(this: XMLHttpRequest) {
      sendCount += 1;
      if (sendCount === 1) {
        // First request aborts without firing `load`
        this.dispatchEvent(new Event('abort'));
        this.dispatchEvent(new Event('loadend'));
        return;
      }
      // Second send on the SAME XHR instance returns SRV3 XML `document`
      const xmlDoc = new DOMParser().parseFromString(
        '<timedtext><body><p t="0" d="2500">Reused XML JA</p></body></timedtext>',
        'application/xml',
      );
      Object.defineProperty(this, 'responseType', { value: 'document', configurable: true });
      Object.defineProperty(this, 'responseXML', { value: xmlDoc, configurable: true });
      this.dispatchEvent(new Event('load'));
      this.dispatchEvent(new Event('loadend'));
    };

    const mainXhr = createYoutubeMainController();
    mainXhr.start();
    const reusedXhr = new XMLHttpRequest();
    reusedXhr.open('GET', 'https://www.youtube.com/api/timedtext?v=xhrReuseVid&lang=en&fmt=srv3');
    reusedXhr.send();
    reusedXhr.open('GET', 'https://www.youtube.com/api/timedtext?v=xhrReuseVid&lang=ja&fmt=srv3');
    reusedXhr.send();

    await vi.waitFor(() => {
      expect(capturedXhr).toHaveLength(1);
    });
    expect(capturedXhr[0]).toMatchObject({
      videoId: 'xhrReuseVid',
      langCode: 'ja',
      trackUrl: 'https://www.youtube.com/api/timedtext?v=xhrReuseVid&lang=ja&fmt=srv3',
    });

    mainXhr.destroy();
    window.removeEventListener('message', onXhrMsg);
  });

  it('keeps locked original language against repeat foreign captures and runs promoted early SPA tracks through correction (P1 #2, P2 #6)', async () => {
    setHappyUrl('https://www.youtube.com/watch?v=spaOriginA');

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const video = createMockVideo({ currentTime: 0.4 });
    playerEl.append(video, rightControls);
    document.body.appendChild(playerEl);

    Object.assign(playerEl, {
      getPlayerResponse: () => ({
        videoDetails: { videoId: 'spaTargetJaB' },
        streamingData: {
          adaptiveFormats: [
            {
              mimeType: 'audio/webm',
              xtags: 'acont=original:lang=ja',
              audioTrack: { id: 'ja.4', displayName: 'Japanese original', audioIsDefault: true },
            },
          ],
        },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [
              {
                vssId: 'a.en',
                languageCode: 'en',
                kind: 'asr',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=spaTargetJaB&lang=en&kind=asr',
              },
              {
                vssId: 'a.ja',
                languageCode: 'ja',
                kind: 'asr',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=spaTargetJaB&lang=ja&kind=asr',
              },
            ],
          },
        },
      }),
    });

    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('v=spaTargetJaB') && url.includes('lang=ja')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: '早到SPA纠偏后日语' }] }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('v=spaTargetJaB') && url.includes('lang=en')) {
        return new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Sticky English repeat' }] }],
          }),
          { status: 200 },
        );
      }
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    const mainCtrl = createYoutubeMainController();
    const isoCtrl = createSubtitleIsolatedController({
      loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {},
      translateBatch: createMockTranslateFn('锁:'),
    });
    mainCtrl.start();
    await isoCtrl.start();

    // Early SPA sticky English arrives for spaTargetJaB BEFORE URL navigates from spaOriginA -> stashed!
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=spaTargetJaB&lang=en&kind=asr&pot=SPA_POT&fmt=json3',
    );
    expect(isoCtrl.getCues()).toHaveLength(0);

    // Navigate to spaTargetJaB -> promoted stashed English runs through original-language correction -> Japanese!
    setHappyUrl('https://www.youtube.com/watch?v=spaTargetJaB');
    window.dispatchEvent(new Event('yt-navigate-finish'));

    await vi.waitFor(() => {
      expect(isoCtrl.getCues()[0]?.text).toBe('早到SPA纠偏后日语');
    });

    // A second automatic sticky English capture arrives later without any user menu click -> MUST NOT overwrite locked Japanese!
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=spaTargetJaB&lang=en&kind=asr&pot=SPA_POT_2&fmt=json3',
    );
    await new Promise((r) => setTimeout(r, 35));
    expect(isoCtrl.getCues()[0]?.text).toBe('早到SPA纠偏后日语');

    isoCtrl.destroy();
    mainCtrl.destroy();
  });

  it('blocks late native response after manual selection, fetches cached same-language a.en -> .en manual switch, and merges missing-vssId live signed URLs (Round-2 P1/P2)', async () => {
    setHappyUrl('https://www.youtube.com/watch?v=r2EdgeVid');

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const settingsMenu = document.createElement('div');
    settingsMenu.className = 'ytp-settings-menu';
    const switchMenuItem = document.createElement('div');
    switchMenuItem.className = 'ytp-menuitem';
    settingsMenu.appendChild(switchMenuItem);
    const video = createMockVideo({ currentTime: 0.4 });
    playerEl.append(video, rightControls, settingsMenu);
    document.body.appendChild(playerEl);

    let activeOpt: { vss_id: string; languageCode: string; kind?: string } = {
      vss_id: 'a.en',
      languageCode: 'en',
      kind: 'asr',
    };

    Object.assign(playerEl, {
      getOption: (mod: string, opt: string) =>
        mod === 'captions' && opt === 'track' ? activeOpt : null,
      getAudioTrack: () => ({
        id: '251;en',
        meta: { id: 'en-US.10', name: 'English original', isDefault: true, isAutoDubbed: false },
        captionTracks: [
          // Intentionally omit `vssId` here so `mergePlayerCaptionTracks` must match by `lang|kind|name`!
          {
            languageCode: 'en',
            kind: '',
            url: 'https://www.youtube.com/api/timedtext?v=r2EdgeVid&lang=en&pot=LIVE_MANUAL_EN_POT',
          },
        ],
      }),
      getPlayerResponse: () => ({
        videoDetails: { videoId: 'r2EdgeVid' },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [
              {
                vssId: 'a.en',
                languageCode: 'en',
                kind: 'asr',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=r2EdgeVid&lang=en&kind=asr',
              },
              {
                vssId: '.en',
                languageCode: 'en',
                baseUrl: 'https://www.youtube.com/api/timedtext?v=r2EdgeVid&lang=en&vss_id=.en&pot=STALE_POT',
              },
            ],
          },
        },
      }),
    });

    let resolveLateAsr!: (res: Response) => void;
    window.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('late_asr=1')) {
        return new Promise<Response>((resolve) => {
          resolveLateAsr = resolve;
        });
      }
      if (url.includes('pot=LIVE_MANUAL_EN_POT')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Creator Manual EN Live POT' }] }],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Initial ASR EN' }] }],
          }),
          { status: 200 },
        ),
      );
    }) as unknown as typeof fetch;

    const mainCtrl = createYoutubeMainController();
    const isoCtrl = createSubtitleIsolatedController({
      loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {},
      translateBatch: createMockTranslateFn('二审:'),
    });

    mainCtrl.start();
    await isoCtrl.start();

    // Load initial ASR English track
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=r2EdgeVid&lang=en&kind=asr&fmt=json3',
    );
    await vi.waitFor(() => {
      expect(isoCtrl.getCues()[0]?.text).toBe('Initial ASR EN');
    });

    // Start a slow native ASR request before user clicks manual switch
    const pendingLateAsr = window.fetch(
      'https://www.youtube.com/api/timedtext?v=r2EdgeVid&lang=en&kind=asr&late_asr=1&fmt=json3',
    );

    // User switches cached same-language track `a.en` -> `.en` in settings menu (YouTube fires NO network fetch)
    switchMenuItem.addEventListener(
      'click',
      () => {
        activeOpt = { vss_id: '.en', languageCode: 'en' };
      },
      { once: true },
    );
    switchMenuItem.click();

    // Delayed cached manual switch check fetches merged live-signed `.en` URL (even though primary language stayed `en`!)
    await vi.waitFor(
      () => {
        expect(isoCtrl.getCues()[0]?.text).toBe('Creator Manual EN Live POT');
      },
      { timeout: 1500 },
    );

    // Release the late native ASR response now -> MUST NOT overwrite user's manual `.en` choice!
    resolveLateAsr(
      new Response(
        JSON.stringify({
          events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Late Stale ASR Overwrite' }] }],
        }),
        { status: 200 },
      ),
    );
    await pendingLateAsr;
    await new Promise((r) => setTimeout(r, 35));
    expect(isoCtrl.getCues()[0]?.text).toBe('Creator Manual EN Live POT');

    isoCtrl.destroy();
    mainCtrl.destroy();
  });

  it('upgrades from an early F5 unsigned ytInitialPlayerResponse empty body once movie_player hydrates a signed pot= URL, and stays bounded if signed URL also fails', async () => {
    setHappyUrl('https://www.youtube.com/watch?v=f5PotHydrateVid');

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const video = createMockVideo({ currentTime: 0.4 });
    playerEl.append(video, rightControls);
    document.body.appendChild(playerEl);

    const unsignedJaUrl =
      'https://www.youtube.com/api/timedtext?v=f5PotHydrateVid&kind=asr&lang=ja&variant=unified';
    const signedJaUrl =
      'https://www.youtube.com/api/timedtext?v=f5PotHydrateVid&kind=asr&lang=ja&variant=unified&potc=1&pot=HydratedFreshPot999';

    let audioHydrated = false;
    (window as unknown as Record<string, unknown>).ytInitialPlayerResponse = {
      videoDetails: { videoId: 'f5PotHydrateVid' },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              vssId: 'a.ja',
              languageCode: 'ja',
              kind: 'asr',
              baseUrl: unsignedJaUrl,
            },
          ],
          audioTracks: [{ audioTrackId: 'ja.4', defaultCaptionTrackIndex: 0 }],
          defaultAudioTrackIndex: 0,
        },
      },
    };
    Object.assign(playerEl, {
      getAudioTrack: () =>
        audioHydrated
          ? {
              Xb: { id: 'ja.4', name: 'Japanese original', isDefault: true, isAutoDubbed: false },
              captionTracks: [
                {
                  vssId: 'a.ja',
                  languageCode: 'ja',
                  kind: 'asr',
                  url: signedJaUrl,
                },
              ],
            }
          : null,
    });

    const fetchedUrls: string[] = [];
    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('pot=HydratedFreshPot999')) {
        return new Response(
          JSON.stringify({
            events: [
              { tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'リロード後にpotで復帰' }] },
            ],
          }),
          { status: 200 },
        );
      }
      // Early unsigned fetch returns 200 + 0 bytes (matching live YouTube behavior)
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    const mainCtrl = createYoutubeMainController();
    const isoCtrl = createSubtitleIsolatedController({
      loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {},
      translateBatch: createMockTranslateFn('F5修复:'),
    });

    mainCtrl.start();
    await isoCtrl.start();

    // Wait for early unsigned fetch to complete with empty body
    await vi.waitFor(() => {
      expect(fetchedUrls.length).toBe(1);
    });
    expect(fetchedUrls[0]).not.toContain('pot=');
    expect(isoCtrl.getCues()).toHaveLength(0);

    // Simulate movie_player hydrating signed pot= track ~200ms after early F5 boot
    audioHydrated = true;

    // One-shot post-hydration check must automatically pick up the newly hydrated signed pot= URL
    await vi.waitFor(
      () => {
        expect(isoCtrl.getCues()[0]?.text).toBe('リロード後にpotで復帰');
      },
      { timeout: 2500 },
    );
    expect(fetchedUrls.filter((u) => u.includes('pot=HydratedFreshPot999'))).toHaveLength(1);
    expect(fetchedUrls).toHaveLength(2);

    // Cleanup global ytInitialPlayerResponse
    delete (window as unknown as Record<string, unknown>).ytInitialPlayerResponse;
    isoCtrl.destroy();
    mainCtrl.destroy();
  });
});
