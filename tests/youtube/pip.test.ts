import { trustedClick, postFixture } from './bridge-fixture';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import type { MarginConfig, YoutubeMainBridgeMessage } from '@shared/types';
import { createSubtitleIsolatedController, SUBTITLE_OVERLAY_HOST_ID } from '../../src/youtube/isolated-entry';
import {
  createYoutubeMainController,
  shouldAutoBootMainEntry,
  SUBTITLE_TOGGLE_BUTTON_ID,
  YOUTUBE_CONTROLS_STYLE_ID,
} from '../../src/youtube/main-entry';
import {
  clampSeekTime,
  cleanPipCueText,
  computePipDimensions,
  normalizeActiveCueState,
  PIP_BUTTON_ID,
  PIP_NOTICE_HOST_ID,
  YoutubePipPlayer,
  type PipCapableVideoElement,
} from '../../src/youtube/pip-player';
import {
  buildSourceTrackFingerprint,
  normalizeSubtitleTargetLang,
  parseYoutubeNativeCaptionSettings,
  resolveEffectiveNativeThemeVariables,
  resolveSubtitleCjkFallbackForLang,
  resolveSubtitleTargetDir,
  YOUTUBE_CAPTION_STORAGE_KEY,
} from '../../src/youtube/shared';

function createMockVideo(overrides: Partial<PipCapableVideoElement> = {}): PipCapableVideoElement {
  const video = document.createElement('video') as PipCapableVideoElement;
  video.className = 'html5-main-video';
  Object.defineProperty(video, 'readyState', { value: 4, configurable: true });
  Object.defineProperty(video, 'videoWidth', { value: 1920, configurable: true });
  Object.defineProperty(video, 'videoHeight', { value: 1080, configurable: true });
  Object.defineProperty(video, 'duration', { value: 120, configurable: true });
  video.play = vi.fn().mockResolvedValue(undefined);
  video.pause = vi.fn();
  Object.assign(video, overrides);
  return video;
}

describe('YouTube Bilingual Document PiP & Guardrail 2 Fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.documentElement.removeAttribute('lang');
    document.documentElement.removeAttribute('dir');
    document.body.innerHTML = '';
    delete window.documentPictureInPicture;
  });

  afterEach(() => {
    vi.useRealTimers();
    document.documentElement.removeAttribute('lang');
    document.documentElement.removeAttribute('dir');
    document.body.innerHTML = '';
    delete window.documentPictureInPicture;
  });

  it('clamps PiP dimensions proportionally to [320, 720] and clamps seek targets safely', () => {
    expect(computePipDimensions(1920, 1080, 560)).toEqual({
      width: 560,
      height: 315,
    });
    expect(computePipDimensions(0, 0, 100)).toEqual({
      width: 320,
      height: 240,
    });
    expect(computePipDimensions(1080, 1920, 900)).toEqual({
      width: 720,
      height: 720,
    });

    expect(clampSeekTime(4, -10, 100)).toBe(0);
    expect(clampSeekTime(95, 10, 100)).toBe(100);
    expect(clampSeekTime(12, 5, Number.POSITIVE_INFINITY)).toBe(17);
  });

  it('suppresses duplicate translated === original cues and debounces empty cue gaps by 120ms', async () => {
    expect(
      normalizeActiveCueState({
        original: 'LLM',
        translated: 'LLM',
        mode: 'bilingual',
      }),
    ).toMatchObject({
      original: 'LLM',
      translated: '',
    });

    const pipDoc = document.implementation.createHTMLDocument('pip');
    const pipWin = {
      document: pipDoc,
      closed: false,
      close: vi.fn(function (this: { closed: boolean }) {
        this.closed = true;
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as Window;

    window.documentPictureInPicture = {
      requestWindow: vi.fn().mockResolvedValue(pipWin),
    };

    const mockTrack = { stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() };
    const video = createMockVideo({
      captureStream: () =>
        ({
          getVideoTracks: () => [mockTrack],
          getTracks: () => [mockTrack],
        }) as unknown as MediaStream,
    });
    document.body.appendChild(video);

    const player = new YoutubePipPlayer();
    const mode = await player.open();
    expect(mode).toBe('document-pip-stream');

    const pipMirror = pipDoc.getElementById('margin-pip-video') as HTMLVideoElement | null;
    expect(pipMirror?.muted).toBe(true);

    // Push Cue 1
    player.updateCue({
      original: 'First line',
      translated: '第一行',
      mode: 'bilingual',
      fontSizePercent: 84,
      position: 'top',
    });

    const container = pipDoc.getElementById('margin-pip-subtitles')!;
    const origEl = pipDoc.getElementById('margin-pip-original')!;
    const transEl = pipDoc.getElementById('margin-pip-translated')!;

    expect(container.hidden).toBe(false);
    expect(container.dataset.position).toBe('top');
    expect(origEl.textContent).toBe('First line');
    expect(transEl.textContent).toBe('第一行');

    // Push empty gap -> after 80ms (< 120ms), Cue 1 MUST remain visible without flicker!
    player.updateCue({ original: '', translated: '' });
    vi.advanceTimersByTime(80);
    expect(container.hidden).toBe(false);
    expect(transEl.textContent).toBe('第一行');

    // Cue 2 arrives at +80ms -> seamlessly replaces Cue 1 and cancels clear timer!
    player.updateCue({ original: 'Second line', translated: '第二行' });
    vi.advanceTimersByTime(100);
    expect(container.hidden).toBe(false);
    expect(transEl.textContent).toBe('第二行');

    // Empty gap lasting >= 120ms -> cleanly clears overlay
    player.updateCue({ original: '', translated: '' });
    vi.advanceTimersByTime(125);
    expect(container.hidden).toBe(true);
    expect(origEl.hidden).toBe(true);
    expect(transEl.hidden).toBe(true);

    await player.close();
    expect(mockTrack.stop).toHaveBeenCalled();
  });

  it('falls back to moving <video> when captureStream is unavailable and restores exact placeholder & styles on close', async () => {
    const pipDoc = document.implementation.createHTMLDocument('pip-moved');
    let pageHideHandler: (() => void) | undefined;
    const pipWin = {
      document: pipDoc,
      closed: false,
      close: vi.fn(function (this: { closed: boolean }) {
        this.closed = true;
      }),
      addEventListener: vi.fn((evt: string, cb: () => void) => {
        if (evt === 'pagehide') pageHideHandler = cb;
      }),
      removeEventListener: vi.fn(),
    } as unknown as Window;

    window.documentPictureInPicture = {
      requestWindow: vi.fn().mockResolvedValue(pipWin),
    };

    const wrapper = document.createElement('div');
    const beforeSibling = document.createElement('span');
    const video = createMockVideo({ captureStream: undefined });
    video.setAttribute('style', 'width: 640px; height: 360px;');
    const afterSibling = document.createElement('span');
    wrapper.append(beforeSibling, video, afterSibling);
    document.body.appendChild(wrapper);

    const player = new YoutubePipPlayer();
    const mode = await player.open();
    expect(mode).toBe('document-pip-moved');
    expect(pipDoc.getElementById('margin-pip-root')?.contains(video)).toBe(true);
    expect(wrapper.contains(video)).toBe(false);

    // Simulate PiP window pagehide -> restores video between beforeSibling and afterSibling with original style
    pageHideHandler?.();
    expect(wrapper.contains(video)).toBe(true);
    expect(video.previousSibling).toBe(beforeSibling);
    expect(video.nextSibling).toBe(afterSibling);
    expect(video.getAttribute('style')).toBe('width: 640px; height: 360px;');
  });

  it('enforces Guardrail 2: calls video.requestPictureInPicture() and shows Quiet Paper notice when Document PiP is unavailable', async () => {
    delete window.documentPictureInPicture;
    const video = createMockVideo();
    const requestNativePip = vi.fn().mockResolvedValue({});
    video.requestPictureInPicture = requestNativePip;
    document.body.appendChild(video);

    const player = new YoutubePipPlayer();
    const mode = await player.open();

    expect(mode).toBe('native-video-pip');
    expect(requestNativePip).toHaveBeenCalledTimes(1);

    const noticeHost = document.getElementById(PIP_NOTICE_HOST_ID);
    expect(noticeHost).not.toBeNull();
    const noticeText = noticeHost?.shadowRoot?.textContent ?? '';
    expect(noticeText.toLowerCase()).toContain('native');
    expect(noticeText.toLowerCase()).toContain('bilingual');

    player.destroy();
  });

  it('bridges MAIN timedtext capture -> ISOLATED translator -> in-player Shadow overlay & PiP cue bus', async () => {
    vi.useRealTimers();
    const happyWin = window as unknown as {
      happyDOM?: { setURL: (url: string) => void };
    };
    if (happyWin.happyDOM?.setURL) {
      happyWin.happyDOM.setURL('https://www.youtube.com/watch?v=testVid123');
    } else {
      Object.defineProperty(window, 'location', {
        value: new URL('https://www.youtube.com/watch?v=testVid123'),
        configurable: true,
      });
    }

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const video = createMockVideo();
    video.currentTime = 0.5;
    playerEl.append(video, rightControls);
    document.body.appendChild(playerEl);

    const baseFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          events: [
            { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Good morning' }] },
          ],
        }),
        { status: 200 },
      ),
    );
    window.fetch = baseFetch;

    const cfg = createDefaultMarginConfig();
    const mainCtrl = createYoutubeMainController();
    const isolatedCtrl = createSubtitleIsolatedController({
      loadConfig: async () => cfg,
      subscribeConfig: () => () => {},
      translateBatch: async (req) => ({
        ok: true,
        requestId: req.requestId,
        providerId: 'google-free',
        model: 'gtx',
        items: req.items.map((item) => ({ id: item.id, trans: '早上好' })),
        diagnostic: {
          schemaVersion: 1,
          product: BRAND.name,
          version: BRAND.version,
          time: new Date().toISOString(),
          scene: 'subtitle',
          codec: 'single-text',
          provider: {
            id: 'google-free',
            preset: 'google-free',
            protocol: 'google-web',
            endpointOrigin: 'https://translate.googleapis.com',
            endpointPath: '/translate_a/single',
            model: 'gtx',
          },
          parameters: {
            temperatureTrace: 'omitted-default',
            thinkingMode: 'provider-default',
            stream: false,
          },
          kind: 'ok',
          retryable: false,
          attempts: 1,
          latencyMs: 50,
        },
      }),
    });

    mainCtrl.start();
    await isolatedCtrl.start();

    // Wait a microtask/rAF for player button scan
    await new Promise((r) => setTimeout(r, 30));
    expect(document.getElementById(PIP_BUTTON_ID)).not.toBeNull();
    expect(document.getElementById(SUBTITLE_TOGGLE_BUTTON_ID)).not.toBeNull();

    // Trigger hooked fetch for `/api/timedtext`
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=testVid123&lang=en&fmt=json3',
    );
    // Simulate playhead tick at 500ms
    const tickMsg: YoutubeMainBridgeMessage = {
      source: BRAND.ytBridgeSourceMain,
      type: 'playhead-tick',
      videoId: 'testVid123',
      currentTimeMs: 500,
      paused: false,
    };
    postFixture(tickMsg, '*');

    await new Promise((r) => setTimeout(r, 50));

    // Verify Shadow-isolated in-player overlay rendered bilingual cue AND synced to PiP state bus!
    const overlayHost = document.getElementById(SUBTITLE_OVERLAY_HOST_ID);
    expect(overlayHost).not.toBeNull();
    expect(
      overlayHost?.shadowRoot?.getElementById('margin-sub-original')?.textContent,
    ).toBe('Good morning');
    expect(
      overlayHost?.shadowRoot?.getElementById('margin-sub-translated')?.textContent,
    ).toBe('早上好');

    expect(mainCtrl.getPipPlayer().getCueState()).toMatchObject({
      original: 'Good morning',
      translated: '早上好',
      mode: 'bilingual',
    });

    // Clicking subtitle toggle button turns bilingual overlay off & clears active cue
    const toggleBtn = document.getElementById(SUBTITLE_TOGGLE_BUTTON_ID) as HTMLButtonElement;
    trustedClick(toggleBtn);
    await new Promise((r) => setTimeout(r, 30));
    expect(document.getElementById(SUBTITLE_OVERLAY_HOST_ID)).toBeNull();
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');

    isolatedCtrl.destroy();
    mainCtrl.destroy();
  });

  it('handles PiP transport bar buttons, keyboard shortcuts (Space/K/Arrows/M/Esc), and display modes', async () => {
    const pipDoc = document.implementation.createHTMLDocument('pip-keys');
    const keyListeners: Array<(ev: KeyboardEvent) => void> = [];
    const pipWin = {
      document: pipDoc,
      closed: false,
      close: vi.fn(function (this: { closed: boolean }) {
        this.closed = true;
      }),
      addEventListener: vi.fn((evt: string, cb: (ev: KeyboardEvent) => void) => {
        if (evt === 'keydown') keyListeners.push(cb);
      }),
      removeEventListener: vi.fn(),
    } as unknown as Window;

    window.documentPictureInPicture = {
      requestWindow: vi.fn().mockResolvedValue(pipWin),
    };

    let isPaused = true;
    const video = createMockVideo({
      captureStream: () =>
        ({
          getVideoTracks: () => [{ stop: vi.fn() }],
          getTracks: () => [{ stop: vi.fn() }],
        }) as unknown as MediaStream,
    });
    Object.defineProperty(video, 'paused', {
      get: () => isPaused,
      configurable: true,
    });
    video.play = vi.fn().mockImplementation(async () => {
      isPaused = false;
    });
    video.pause = vi.fn().mockImplementation(() => {
      isPaused = true;
    });
    video.currentTime = 30;
    document.body.appendChild(video);

    const player = new YoutubePipPlayer();
    await player.open();

    // Target-only & Source-only display modes
    player.updateCue({
      original: 'Hello',
      translated: '你好',
      mode: 'target-only',
    });
    expect(pipDoc.getElementById('margin-pip-original')?.hidden).toBe(true);
    expect(pipDoc.getElementById('margin-pip-translated')?.textContent).toBe('你好');

    player.updateSettings({
      displayMode: 'source-only',
      fontSizePercent: 90,
      position: 'bottom',
    });
    expect(pipDoc.getElementById('margin-pip-original')?.hidden).toBe(false);
    expect(pipDoc.getElementById('margin-pip-translated')?.hidden).toBe(true);

    // Transport buttons: +10s, -10s, mute
    (pipDoc.querySelector('[data-action="forward"]') as HTMLButtonElement).click();
    expect(video.currentTime).toBe(40);
    (pipDoc.querySelector('[data-action="rewind"]') as HTMLButtonElement).click();
    expect(video.currentTime).toBe(30);
    (pipDoc.querySelector('[data-action="mute"]') as HTMLButtonElement).click();
    expect(video.muted).toBe(true);

    // Keyboard shortcuts: K (play), ArrowRight (+5s), ArrowLeft (-5s), M (unmute), Escape (close)
    const dispatchPipKey = (key: string) => {
      const ev = new KeyboardEvent('keydown', { key, cancelable: true });
      keyListeners.forEach((fn) => fn(ev));
    };

    dispatchPipKey('k');
    expect(video.play).toHaveBeenCalledTimes(1);
    dispatchPipKey('ArrowRight');
    expect(video.currentTime).toBe(35);
    dispatchPipKey('ArrowLeft');
    expect(video.currentTime).toBe(30);
    dispatchPipKey('m');
    expect(video.muted).toBe(false);
    dispatchPipKey('Escape');
    expect(player.isActive()).toBe(false);
  });

  it('supports generic HTML5 <video><track> bilingual captions on non-YouTube sites', async () => {
    vi.useRealTimers();
    const happyWin = window as unknown as {
      happyDOM?: { setURL: (url: string) => void };
    };
    happyWin.happyDOM?.setURL('https://courses.example.edu/lecture-1');

    const container = document.createElement('div');
    const video = createMockVideo();
    Object.defineProperty(video, 'paused', { value: false });
    video.currentTime = 1.5;
    Object.defineProperty(video, 'textTracks', {
      value: [
        {
          kind: 'subtitles',
          mode: 'showing',
          cues: [{ startTime: 1.0, endTime: 3.0, text: 'Welcome students' }],
        },
      ],
      configurable: true,
    });
    container.appendChild(video);
    document.body.appendChild(container);

    const cfg = createDefaultMarginConfig();
    const isolated = createSubtitleIsolatedController({
      loadConfig: async () => cfg,
      subscribeConfig: () => () => {},
      translateBatch: async (req) => ({
        ok: true,
        requestId: req.requestId,
        providerId: 'google-free',
        model: 'gtx',
        items: req.items.map((i) => ({ id: i.id, trans: '欢迎同学们' })),
        diagnostic: {
          schemaVersion: 1,
          product: BRAND.name,
          version: BRAND.version,
          time: new Date().toISOString(),
          scene: 'subtitle',
          codec: 'single-text',
          provider: {
            id: 'google-free',
            preset: 'google-free',
            protocol: 'google-web',
            endpointOrigin: 'https://translate.googleapis.com',
            endpointPath: '/translate_a/single',
            model: 'gtx',
          },
          parameters: {
            temperatureTrace: 'omitted-default',
            thinkingMode: 'provider-default',
            stream: false,
          },
          kind: 'ok',
          retryable: false,
          attempts: 1,
          latencyMs: 20,
        },
      }),
    });

    await isolated.start();
    await new Promise((r) => setTimeout(r, 40));

    const overlayHost = document.getElementById(SUBTITLE_OVERLAY_HOST_ID);
    expect(overlayHost).not.toBeNull();
    expect(
      overlayHost?.shadowRoot?.getElementById('margin-sub-original')?.textContent,
    ).toBe('Welcome students');
    expect(
      overlayHost?.shadowRoot?.getElementById('margin-sub-translated')?.textContent,
    ).toBe('欢迎同学们');

    isolated.destroy();
  });

  it('intercepts XMLHttpRequest /api/timedtext responses and resets cleanly on yt-navigate-finish', async () => {
    vi.useRealTimers();
    const happyWin = window as unknown as {
      happyDOM?: { setURL: (url: string) => void };
    };
    happyWin.happyDOM?.setURL('https://www.youtube.com/watch?v=xhrVid001');

    const capturedMessages: YoutubeMainBridgeMessage[] = [];
    const onMsg = (ev: MessageEvent) => {
      if (ev.data?.source === BRAND.ytBridgeSourceMain && ev.data?.type === 'caption-track-captured') {
        capturedMessages.push(ev.data as YoutubeMainBridgeMessage);
      }
    };
    window.addEventListener('message', onMsg);

    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function mockUnderlyingSend(this: XMLHttpRequest) {
      Object.defineProperty(this, 'responseText', {
        value: JSON.stringify({
          events: [{ tStartMs: 200, dDurationMs: 1800, segs: [{ utf8: 'XHR cue' }] }],
        }),
        configurable: true,
      });
      this.dispatchEvent(new Event('load'));
    };

    const mainCtrl = createYoutubeMainController();
    mainCtrl.start();

    const xhr = new XMLHttpRequest();
    xhr.open('GET', 'https://www.youtube.com/api/timedtext?v=xhrVid001&lang=en&fmt=json3');
    xhr.send();

    await new Promise((r) => setTimeout(r, 20));
    expect(capturedMessages).toHaveLength(1);
    expect(capturedMessages[0]).toMatchObject({
      type: 'caption-track-captured',
      videoId: 'xhrVid001',
      langCode: 'en',
    });

    // Simulate SPA navigation to a new video -> clears PiP cue immediately
    mainCtrl.getPipPlayer().updateCue({ original: 'XHR cue', translated: 'XHR 字幕' });
    happyWin.happyDOM?.setURL('https://www.youtube.com/watch?v=xhrVid002');
    window.dispatchEvent(new Event('yt-navigate-finish'));
    expect(mainCtrl.getPipPlayer().getCueState().original).toBe('');

    mainCtrl.destroy();
    XMLHttpRequest.prototype.send = origSend;
    window.removeEventListener('message', onMsg);
  });

  it('prevents cross-world YoutubeMainController auto-boot in ISOLATED world and keeps isolated-entry import graph pure (Defect 1)', () => {
    const happyWin = window as unknown as {
      happyDOM?: { setURL: (url: string) => void };
    };
    happyWin.happyDOM?.setURL('https://www.youtube.com/watch?v=guardTest');

    // In MAIN world on YouTube (no chrome.runtime.id) -> true
    expect(shouldAutoBootMainEntry(window, undefined)).toBe(true);
    expect(shouldAutoBootMainEntry(window, { runtime: {} })).toBe(true);

    // In ISOLATED content-script world (chrome.runtime.id present) -> strictly false!
    expect(
      shouldAutoBootMainEntry(window, {
        runtime: { id: BRAND.pinnedExtensionId },
      }),
    ).toBe(false);

    // Static dependency graph check: isolated-entry (subtitles.js) and its imports never pull in main-entry or pip-player
    const here = path.dirname(fileURLToPath(import.meta.url));
    const youtubeSrcDir = path.resolve(here, '../../src/youtube');
    for (const file of ['isolated-entry.ts', 'shared.ts', 'batching.ts', 'timeline.ts']) {
      const source = fs.readFileSync(path.join(youtubeSrcDir, file), 'utf8');
      expect(source).not.toMatch(/from\s+['"]\.\/main-entry['"]/);
      expect(source).not.toMatch(/from\s+['"]\.\/pip-player['"]/);
    }
  });

  it('preserves translated cues and avoids duplicate LLM batches when subtitle-config-update replays caption-track-captured (Defect 2)', async () => {
    vi.useRealTimers();
    const happyWin = window as unknown as {
      happyDOM?: { setURL: (url: string) => void };
    };
    happyWin.happyDOM?.setURL('https://www.youtube.com/watch?v=replaySafe01');

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const video = createMockVideo();
    video.currentTime = 0.5;
    playerEl.append(video, rightControls);
    document.body.appendChild(playerEl);

    window.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          events: [
            { tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Stay curious' }] },
          ],
        }),
        { status: 200 },
      ),
    );

    let currentCfg: MarginConfig = createDefaultMarginConfig();
    const cfgListeners: Array<(cfg: MarginConfig) => void> = [];
    const translateSpy = vi.fn(async (req: { requestId: string; items: Array<{ id: number }> }) => ({
      ok: true,
      requestId: req.requestId,
      providerId: 'google-free',
      model: 'gtx',
      items: req.items.map((item) => ({ id: item.id, trans: '保持好奇' })),
      diagnostic: {
        schemaVersion: 1 as const,
        product: BRAND.name,
        version: BRAND.version,
        time: new Date().toISOString(),
        scene: 'subtitle' as const,
        codec: 'single-text' as const,
        provider: {
          id: 'google-free',
          preset: 'google-free' as const,
          protocol: 'google-web' as const,
          endpointOrigin: 'https://translate.googleapis.com',
          endpointPath: '/translate_a/single',
          model: 'gtx',
        },
        parameters: {
          temperatureTrace: 'omitted-default' as const,
          thinkingMode: 'provider-default' as const,
          stream: false,
        },
        kind: 'ok' as const,
        retryable: false,
        attempts: 1,
        latencyMs: 25,
      },
    }));

    const mainCtrl = createYoutubeMainController();
    const isolatedCtrl = createSubtitleIsolatedController({
      loadConfig: async () => currentCfg,
      subscribeConfig: (listener) => {
        cfgListeners.push(listener);
        return () => {
          const idx = cfgListeners.indexOf(listener);
          if (idx >= 0) cfgListeners.splice(idx, 1);
        };
      },
      translateBatch: translateSpy,
    });

    mainCtrl.start();
    await isolatedCtrl.start();
    await new Promise((r) => setTimeout(r, 25));

    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=replaySafe01&lang=en&fmt=json3',
    );
    postFixture(
      {
        source: BRAND.ytBridgeSourceMain,
        type: 'playhead-tick',
        videoId: 'replaySafe01',
        currentTimeMs: 500,
        paused: false,
      } satisfies YoutubeMainBridgeMessage,
      '*',
    );
    await new Promise((r) => setTimeout(r, 40));

    expect(translateSpy).toHaveBeenCalledTimes(1);
    expect(isolatedCtrl.getCues()[0]?.trans).toBe('保持好奇');

    // 1. Change UI/subtitle style settings -> triggers subtitle-config-update -> caption-track-captured replay
    currentCfg = {
      ...currentCfg,
      uiColorMode: 'night',
      subtitles: {
        ...currentCfg.subtitles,
        fontSizePercent: 85,
        displayMode: 'target-only',
      },
    };
    cfgListeners.forEach((fn) => fn(currentCfg));
    await new Promise((r) => setTimeout(r, 40));

    expect(translateSpy).toHaveBeenCalledTimes(1);
    expect(isolatedCtrl.getCues()[0]?.trans).toBe('保持好奇');
    expect(mainCtrl.getPipPlayer().getCueState()).toMatchObject({
      translated: '保持好奇',
      mode: 'target-only',
      fontSizePercent: 85,
    });

    // 2. Toggle player subtitle button OFF then ON -> preserves translated cue without duplicate LLM calls!
    const toggleBtn = document.getElementById(SUBTITLE_TOGGLE_BUTTON_ID) as HTMLButtonElement;
    trustedClick(toggleBtn); // OFF
    await new Promise((r) => setTimeout(r, 25));
    trustedClick(toggleBtn); // ON
    await new Promise((r) => setTimeout(r, 40));

    expect(translateSpy).toHaveBeenCalledTimes(1);
    expect(isolatedCtrl.getCues()[0]?.trans).toBe('保持好奇');

    // Verify YouTube Native default preset (100% original / 70% translation) & native-style 48px/28px control buttons with #ff0033 active underline
    const overlayHost = document.getElementById(SUBTITLE_OVERLAY_HOST_ID);
    const wrap = overlayHost?.shadowRoot?.getElementById('margin-sub-wrap');
    expect(wrap?.dataset.stylePreset).toBe('youtube-native');
    expect(wrap?.style.getPropertyValue('--margin-sub-orig-scale')).toBe('1.000');

    const controlsStyle = document.getElementById(YOUTUBE_CONTROLS_STYLE_ID);
    expect(controlsStyle?.textContent).toContain('.ytp-delhi-modern');
    expect(controlsStyle?.textContent).toContain('padding: 0 !important');

    expect(
      toggleBtn.querySelector('[data-margin-active-bar="true"]')?.getAttribute('fill'),
    ).toBe('#ff0033');

    const pipBtn = document.getElementById(PIP_BUTTON_ID) as HTMLButtonElement;
    expect(pipBtn.style.width).toBe('48px');
    expect(pipBtn.querySelector('svg')?.style.width).toBe('28px');
    expect(pipBtn.querySelector('svg')?.style.padding).toBe('0px');
    expect(pipBtn.querySelector('[data-margin-active-bar="true"]')).toBeNull();

    isolatedCtrl.destroy();
    mainCtrl.destroy();
  });

  it('parses YouTube native caption settings (including 0% opacity, #ff0 yellow, edge styles, small-caps & font scale)', () => {
    const parsedFromStorage = parseYoutubeNativeCaptionSettings(
      JSON.stringify({
        data: JSON.stringify({
          color: '#ff0',
          textOpacity: 0.75,
          background: '#080808',
          backgroundOpacity: 0,
          windowColor: '#0000ff',
          windowOpacity: 0.25,
          charEdgeStyle: 4,
          fontFamily: 7,
          fontSizeIncrement: 1,
        }),
        expiration: Date.now() + 86400000,
      }),
    );

    expect(parsedFromStorage.textColorCss).toBe('rgba(255, 255, 0, 0.75)');
    expect(parsedFromStorage.bgColorCss).toBe('rgba(8, 8, 8, 0)');
    expect(parsedFromStorage.windowBgCss).toBe('rgba(0, 0, 255, 0.25)');
    expect(parsedFromStorage.textShadowCss).toContain('-1.2px -1.2px 0');
    expect(parsedFromStorage.fontVariantCss).toBe('small-caps');
    expect(parsedFromStorage.fontScaleMultiplier).toBe(1.5);

    // Override background opacity and translation tint in Margin Studio
    const resolvedVars = resolveEffectiveNativeThemeVariables(parsedFromStorage, {
      bgOpacityPercent: 50,
      translationTint: 'amber',
    });
    expect(resolvedVars.fgCss).toBe('rgba(255, 255, 0, 0.75)');
    expect(resolvedVars.bgCss).toBe('rgba(8, 8, 8, 0.5)');
    expect(resolvedVars.transFgCss).toBe('rgba(255, 217, 125, 0.98)');
  });

  it('syncs YouTube native caption options live while video is paused AND auto-lifts above visible control bar', async () => {
    vi.useRealTimers();
    window.location.href = 'https://www.youtube.com/watch?v=hybridSync01';
    window.localStorage.removeItem(YOUTUBE_CAPTION_STORAGE_KEY);

    let livePlayerCaptionSettings: Record<string, unknown> = {
      color: '#ffffff',
      textOpacity: 1,
      background: '#080808',
      backgroundOpacity: 0.75,
      charEdgeStyle: 0,
      fontSizeIncrement: 0,
    };

    document.body.innerHTML = `
      <div id="movie_player" class="html5-video-player ytp-delhi-modern">
        <video class="html5-main-video"></video>
        <div class="ytp-chrome-bottom">
          <div class="ytp-progress-bar-container"></div>
          <div class="ytp-chrome-controls">
            <div class="ytp-right-controls">
              <div class="ytp-right-controls-left"></div>
            </div>
          </div>
        </div>
        <div class="ytp-popup ytp-settings-menu">
          <button id="yt-mock-yellow-option" type="button">Yellow</button>
        </div>
      </div>
    `;

    const moviePlayer = document.getElementById('movie_player') as HTMLElement & {
      getSubtitlesUserSettings?: () => unknown;
    };
    moviePlayer.getSubtitlesUserSettings = () => livePlayerCaptionSettings;

    // Mock player height = 500px, progress bar top = 440px (60px from bottom)
    vi.spyOn(moviePlayer, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 500,
      left: 0,
      right: 888,
      width: 888,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const progressEl = moviePlayer.querySelector('.ytp-progress-bar-container') as HTMLElement;
    vi.spyOn(progressEl, 'getBoundingClientRect').mockReturnValue({
      top: 440,
      bottom: 444,
      left: 12,
      right: 876,
      width: 864,
      height: 4,
      x: 12,
      y: 440,
      toJSON: () => ({}),
    });

    const videoEl = moviePlayer.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(videoEl, 'paused', { value: true, configurable: true });
    Object.defineProperty(videoEl, 'currentTime', { value: 1.0, configurable: true });

    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/timedtext')) {
        return new Response(
          JSON.stringify({
            events: [
              {
                tStartMs: 0,
                dDurationMs: 4000,
                segs: [{ utf8: 'While I explore.' }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });

    const mainCtrl = createYoutubeMainController();
    const isolatedCtrl = createSubtitleIsolatedController({
      loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {},
      translateBatch: async (req) => ({
        ok: true,
        requestId: req.requestId,
        providerId: 'mock',
        model: 'mock',
        items: req.items.map((it) => ({ id: it.id, trans: '还有活火山。' })),
        diagnostic: {} as never,
      }),
    });

    mainCtrl.start();
    await isolatedCtrl.start();
    await new Promise((r) => setTimeout(r, 25));

    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=hybridSync01&lang=en&fmt=json3',
    );
    postFixture(
      {
        source: BRAND.ytBridgeSourceMain,
        type: 'playhead-tick',
        videoId: 'hybridSync01',
        currentTimeMs: 1000,
        paused: true,
      } satisfies YoutubeMainBridgeMessage,
      '*',
    );
    await new Promise((r) => setTimeout(r, 40));

    const overlayHost = document.getElementById(SUBTITLE_OVERLAY_HOST_ID);
    const wrap = overlayHost?.shadowRoot?.getElementById('margin-sub-wrap') as HTMLElement;
    expect(wrap).toBeTruthy();

    // Controls visible (`!ytp-autohide`): bottom offset lifted above 60px scrub bar (`60 + 14 = 74px`)
    expect(wrap.style.getPropertyValue('--margin-sub-bottom-px')).toBe('74px');

    // Auto-hide controls (`ytp-autohide` added while video is paused): glides down to `round(500 * 0.048) = 24px`
    moviePlayer.classList.add('ytp-autohide');
    await new Promise((r) => setTimeout(r, 20));
    expect(wrap.style.getPropertyValue('--margin-sub-bottom-px')).toBe('24px');

    // User pauses & clicks "Yellow + 25% background" inside `.ytp-settings-menu` -> updates paused overlay & PiP live!
    livePlayerCaptionSettings = {
      color: '#ff0',
      textOpacity: 1,
      background: '#080808',
      backgroundOpacity: 0.25,
      charEdgeStyle: 1,
      fontSizeIncrement: 1,
    };
    (document.getElementById('yt-mock-yellow-option') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 85));

    expect(wrap.style.getPropertyValue('--margin-yt-fg')).toBe('rgba(255, 255, 0, 1)');
    expect(wrap.style.getPropertyValue('--margin-yt-bg')).toBe('rgba(8, 8, 8, 0.25)');
    expect(wrap.style.getPropertyValue('--margin-yt-scale-mult')).toBe('1.500');
    expect(mainCtrl.getPipPlayer().getCueState().nativeTheme?.textColorCss).toBe(
      'rgba(255, 255, 0, 1)',
    );

    isolatedCtrl.destroy();
    mainCtrl.destroy();
  });

  it('normalizes subtitle target locales, text direction, and locale-pure CJK font fallbacks without host Meiryo/Malgun contamination', () => {
    expect(normalizeSubtitleTargetLang(undefined)).toBe('zh-CN');
    expect(normalizeSubtitleTargetLang('zh_cn')).toBe('zh-CN');
    expect(normalizeSubtitleTargetLang('zh-Hant')).toBe('zh-TW');
    expect(normalizeSubtitleTargetLang('zh-HK')).toBe('zh-TW');
    expect(normalizeSubtitleTargetLang('jp')).toBe('ja');
    expect(normalizeSubtitleTargetLang('kr')).toBe('ko');
    expect(normalizeSubtitleTargetLang('pt_br')).toBe('pt-BR');
    expect(normalizeSubtitleTargetLang('auto')).toBe('');
    expect(normalizeSubtitleTargetLang('')).toBe('');

    expect(resolveSubtitleTargetDir('ar')).toBe('rtl');
    expect(resolveSubtitleTargetDir('he-IL')).toBe('rtl');
    expect(resolveSubtitleTargetDir('fa')).toBe('rtl');
    expect(resolveSubtitleTargetDir('ur')).toBe('rtl');
    expect(resolveSubtitleTargetDir('zh-CN')).toBe('ltr');
    expect(resolveSubtitleTargetDir('ja')).toBe('ltr');

    expect(resolveSubtitleCjkFallbackForLang('zh-CN')).toContain('"PingFang SC"');
    expect(resolveSubtitleCjkFallbackForLang('zh-CN')).toContain('"Microsoft YaHei UI"');
    expect(resolveSubtitleCjkFallbackForLang('zh-TW')).toContain('"PingFang TC"');
    expect(resolveSubtitleCjkFallbackForLang('zh-TW')).toContain('"Microsoft JhengHei UI"');
    expect(resolveSubtitleCjkFallbackForLang('ja')).toContain('"Hiragino Sans"');
    expect(resolveSubtitleCjkFallbackForLang('ja')).toContain('"Meiryo"');
    expect(resolveSubtitleCjkFallbackForLang('ko')).toContain('"Malgun Gothic"');

    const jaDomTheme = parseYoutubeNativeCaptionSettings(null, {
      fontFamily: '"YouTube Noto", Roboto, Meiryo, "メイリオ", "Malgun Gothic", sans-serif',
    });

    const scVars = resolveEffectiveNativeThemeVariables(jaDomTheme, null, 'zh-CN');
    expect(scVars.fontCss).toContain('Meiryo');
    expect(scVars.transFontCss).toContain('"PingFang SC"');
    expect(scVars.transFontCss).toContain('"Microsoft YaHei"');
    expect(scVars.transFontCss).not.toContain('Meiryo');
    expect(scVars.transFontCss).not.toContain('メイリオ');
    expect(scVars.transFontCss).not.toContain('Malgun Gothic');

    const tcVars = resolveEffectiveNativeThemeVariables(jaDomTheme, null, 'zh-TW');
    expect(tcVars.transFontCss).toContain('"PingFang TC"');
    expect(tcVars.transFontCss).toContain('"Microsoft JhengHei"');
    expect(tcVars.transFontCss).not.toContain('Meiryo');
    expect(tcVars.transFontCss).not.toContain('Malgun Gothic');
    expect(tcVars.transFontCss).not.toContain('Microsoft YaHei');
  });

  it('stamps target lang, dir, and locale-pure --margin-yt-trans-font-family on <html lang="ja"> watch page Shadow overlay and Document PiP across dynamic targetLang switches', async () => {
    vi.useRealTimers();
    document.documentElement.lang = 'ja';
    window.localStorage.removeItem(YOUTUBE_CAPTION_STORAGE_KEY);

    const happyWin = window as unknown as {
      happyDOM?: { setURL: (url: string) => void };
    };
    if (happyWin.happyDOM?.setURL) {
      happyWin.happyDOM.setURL('https://www.youtube.com/watch?v=jaCjkFix01');
    } else {
      window.location.href = 'https://www.youtube.com/watch?v=jaCjkFix01';
    }

    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const nativeCaptionSeg = document.createElement('span');
    nativeCaptionSeg.className = 'ytp-caption-segment';
    nativeCaptionSeg.style.fontFamily =
      '"YouTube Noto", Roboto, Meiryo, "Malgun Gothic", sans-serif';

    const mockTrack = {
      stop: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const video = createMockVideo({
      captureStream: () =>
        ({
          getVideoTracks: () => [mockTrack],
          getTracks: () => [mockTrack],
        }) as unknown as MediaStream,
    });
    video.currentTime = 1.0;
    playerEl.append(video, nativeCaptionSeg, rightControls);
    document.body.appendChild(playerEl);

    const pipDoc = document.implementation.createHTMLDocument('pip-ja-cjk');
    const pipWin = {
      document: pipDoc,
      closed: false,
      close: vi.fn(function (this: { closed: boolean }) {
        this.closed = true;
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as Window;
    window.documentPictureInPicture = {
      requestWindow: vi.fn().mockResolvedValue(pipWin),
    };

    window.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          events: [
            {
              tStartMs: 0,
              dDurationMs: 4000,
              segs: [{ utf8: '誰が今卒業論文を書いていますか' }],
            },
          ],
        }),
        { status: 200 },
      ),
    );

    let currentCfg: MarginConfig = {
      ...createDefaultMarginConfig(),
      targetLang: 'zh-CN',
    };
    const cfgListeners: Array<(cfg: MarginConfig) => void> = [];

    const translationsByLang: Record<string, string> = {
      'zh-CN': '现在谁在写毕业论文',
      'zh-TW': '現在誰在寫畢業論文',
      ja: '今誰が卒業論文を書いていますか',
      ar: 'من يكتب أطروحة التخرج الآن',
    };

    const mainCtrl = createYoutubeMainController();
    const isolatedCtrl = createSubtitleIsolatedController({
      loadConfig: async () => currentCfg,
      subscribeConfig: (listener) => {
        cfgListeners.push(listener);
        return () => {
          const idx = cfgListeners.indexOf(listener);
          if (idx >= 0) cfgListeners.splice(idx, 1);
        };
      },
      translateBatch: async (req) => ({
        ok: true,
        requestId: req.requestId,
        providerId: 'mock',
        model: 'mock',
        items: req.items.map((it) => ({
          id: it.id,
          trans: translationsByLang[req.toLang] ?? '译文',
        })),
        diagnostic: {} as never,
      }),
    });

    mainCtrl.start();
    await isolatedCtrl.start();
    await new Promise((r) => setTimeout(r, 25));

    const pipMode = await mainCtrl.getPipPlayer().open();
    expect(pipMode).toBe('document-pip-stream');

    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=jaCjkFix01&lang=ja&fmt=json3',
    );
    postFixture(
      {
        source: BRAND.ytBridgeSourceMain,
        type: 'playhead-tick',
        videoId: 'jaCjkFix01',
        currentTimeMs: 1000,
        paused: false,
      } satisfies YoutubeMainBridgeMessage,
      '*',
    );
    await new Promise((r) => setTimeout(r, 50));

    const overlayHost = document.getElementById(SUBTITLE_OVERLAY_HOST_ID)!;
    const shadowWrap = overlayHost.shadowRoot!.getElementById('margin-sub-wrap')!;
    const shadowTrans = overlayHost.shadowRoot!.querySelector<HTMLElement>(
      '.margin-sub-line--trans',
    )!;
    const pipSubtitles = pipDoc.getElementById('margin-pip-subtitles')!;
    const pipTrans = pipDoc.querySelector<HTMLElement>('.cue-trans')!;

    expect(shadowTrans).not.toBeNull();
    expect(pipTrans).not.toBeNull();
    expect(shadowTrans.textContent).toBe('现在谁在写毕业论文');
    expect(pipTrans.textContent).toBe('现在谁在写毕业论文');

    // 1. Default zh-CN on <html lang="ja">: explicit lang="zh-CN" dir="ltr" + YaHei/PingFang SC without Meiryo
    expect(shadowTrans.getAttribute('lang')).toBe('zh-CN');
    expect(shadowTrans.getAttribute('dir')).toBe('ltr');
    expect(pipTrans.getAttribute('lang')).toBe('zh-CN');
    expect(pipTrans.getAttribute('dir')).toBe('ltr');

    const scOverlayTransFont = shadowWrap.style.getPropertyValue(
      '--margin-yt-trans-font-family',
    );
    const scPipTransFont = pipSubtitles.style.getPropertyValue(
      '--margin-yt-trans-font-family',
    );
    expect(scOverlayTransFont).toContain('PingFang SC');
    expect(scOverlayTransFont).toContain('Microsoft YaHei');
    expect(scOverlayTransFont).not.toContain('Meiryo');
    expect(scOverlayTransFont).not.toContain('Malgun Gothic');
    expect(scPipTransFont).toBe(scOverlayTransFont);
    expect(shadowWrap.style.getPropertyValue('--margin-yt-font-family')).toContain(
      'Meiryo',
    );

    // 2. Dynamically switch config.targetLang -> 'zh-TW'
    currentCfg = { ...currentCfg, targetLang: 'zh-TW' };
    cfgListeners.forEach((fn) => fn(currentCfg));
    await new Promise((r) => setTimeout(r, 50));

    expect(shadowTrans.getAttribute('lang')).toBe('zh-TW');
    expect(shadowTrans.getAttribute('dir')).toBe('ltr');
    expect(pipTrans.getAttribute('lang')).toBe('zh-TW');
    expect(pipTrans.getAttribute('dir')).toBe('ltr');
    expect(shadowTrans.textContent).toBe('現在誰在寫畢業論文');
    expect(pipTrans.textContent).toBe('現在誰在寫畢業論文');

    const tcOverlayTransFont = shadowWrap.style.getPropertyValue(
      '--margin-yt-trans-font-family',
    );
    expect(tcOverlayTransFont).toContain('PingFang TC');
    expect(tcOverlayTransFont).toContain('Microsoft JhengHei');
    expect(tcOverlayTransFont).not.toContain('Meiryo');
    expect(tcOverlayTransFont).not.toContain('Microsoft YaHei');
    expect(
      pipSubtitles.style.getPropertyValue('--margin-yt-trans-font-family'),
    ).toBe(tcOverlayTransFont);

    // 3. Dynamically switch config.targetLang -> 'ja' (same as source cue text gets suppressed if identical, so use distinct text or check lang/font)
    currentCfg = { ...currentCfg, targetLang: 'ja' };
    cfgListeners.forEach((fn) => fn(currentCfg));
    await new Promise((r) => setTimeout(r, 50));

    expect(shadowTrans.getAttribute('lang')).toBe('ja');
    expect(shadowTrans.getAttribute('dir')).toBe('ltr');
    expect(pipTrans.getAttribute('lang')).toBe('ja');
    expect(pipTrans.getAttribute('dir')).toBe('ltr');
    const jaOverlayTransFont = shadowWrap.style.getPropertyValue(
      '--margin-yt-trans-font-family',
    );
    expect(jaOverlayTransFont).toContain('Hiragino Sans');
    expect(jaOverlayTransFont).toContain('Meiryo');

    // 4. Dynamically switch config.targetLang -> 'ar' (RTL)
    currentCfg = { ...currentCfg, targetLang: 'ar' };
    cfgListeners.forEach((fn) => fn(currentCfg));
    await new Promise((r) => setTimeout(r, 50));

    expect(shadowTrans.getAttribute('lang')).toBe('ar');
    expect(shadowTrans.getAttribute('dir')).toBe('rtl');
    expect(pipTrans.getAttribute('lang')).toBe('ar');
    expect(pipTrans.getAttribute('dir')).toBe('rtl');

    isolatedCtrl.destroy();
    mainCtrl.destroy();
  });

  it('sanitizes subtitle markup in cleanPipCueText & normalizeActiveCueState while preserving intentional line breaks and code angle brackets', () => {
    expect(cleanPipCueText('<b>结果我们错了</b>\n<i>而且错得很离谱</i>')).toBe(
      '结果我们错了\n而且错得很离谱',
    );
    expect(cleanPipCueText('Hello<br>World')).toBe('Hello\nWorld');
    expect(cleanPipCueText('{\\an8}<font color="#ff0">Top line</font><br/>Second line')).toBe(
      'Top line\nSecond line',
    );
    expect(
      cleanPipCueText('<ruby>漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby>\nvector<int> && a < b && c > d'),
    ).toBe('漢字\nvector<int> && a < b && c > d');

    expect(
      normalizeActiveCueState({
        original: '<b>vector<int></b>',
        translated: 'vector<int>',
        mode: 'bilingual',
      }),
    ).toMatchObject({
      original: 'vector<int>',
      translated: '',
    });
  });

  it('ignores late previous-video timedtext responses and only merges matching tlang tracks (Finding #8) + disambiguates same-language tracks (Finding #14b)', async () => {
    vi.useRealTimers();
    const happyWin = window as unknown as {
      happyDOM?: { setURL: (url: string) => void };
    };
    const setPageUrl = (url: string) => {
      if (happyWin.happyDOM?.setURL) {
        happyWin.happyDOM.setURL(url);
      } else {
        window.location.href = url;
      }
    };

    // Fingerprint disambiguates same-language tracks even with identical timestamps/length
    const autoCues = [{ tStartMs: 0, dDurationMs: 2000, text: 'we were wrong' }];
    const creatorCues = [{ tStartMs: 0, dDurationMs: 2000, text: 'We were wrong.' }];
    expect(
      buildSourceTrackFingerprint(
        'vidB',
        'en',
        autoCues,
        'https://www.youtube.com/api/timedtext?v=vidB&lang=en&kind=asr&vss_id=a.en',
      ),
    ).not.toBe(
      buildSourceTrackFingerprint(
        'vidB',
        'en',
        creatorCues,
        'https://www.youtube.com/api/timedtext?v=vidB&lang=en&name=CC1&vss_id=.en-US',
      ),
    );

    setPageUrl('https://www.youtube.com/watch?v=vidA');
    const playerEl = document.createElement('div');
    playerEl.id = 'movie_player';
    playerEl.className = 'html5-video-player';
    const rightControls = document.createElement('div');
    rightControls.className = 'ytp-right-controls';
    const video = createMockVideo();
    video.currentTime = 0.5;
    playerEl.append(video, rightControls);
    document.body.appendChild(playerEl);

    let resolveLateVidAFetch!: (res: Response) => void;
    window.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('v=vidA')) {
        return new Promise<Response>((resolve) => {
          resolveLateVidAFetch = resolve;
        });
      }
      if (url.includes('tlang=es')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Estábamos equivocados' }] }],
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes('tlang=zh-Hans')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: '官方中文字幕' }] }],
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes('vss_id=.en-US')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Creator English' }] }],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Auto English' }] }],
          }),
          { status: 200 },
        ),
      );
    });

    const cfg: MarginConfig = { ...createDefaultMarginConfig(), targetLang: 'zh-CN' };
    const mainCtrl = createYoutubeMainController();
    const isolatedCtrl = createSubtitleIsolatedController({
      loadConfig: async () => cfg,
      subscribeConfig: () => () => {},
      translateBatch: async (req) => ({
        ok: true,
        requestId: req.requestId,
        providerId: 'mock',
        model: 'mock',
        items: req.items.map((it) => ({ id: it.id, trans: `AI译:${it.text}` })),
        diagnostic: {} as never,
      }),
    });

    mainCtrl.start();
    await isolatedCtrl.start();
    await new Promise((r) => setTimeout(r, 25));

    // Start slow vidA timedtext fetch, then navigate SPA to vidB before vidA responds
    const pendingVidA = window.fetch(
      'https://www.youtube.com/api/timedtext?v=vidA&lang=en&fmt=json3',
    );
    setPageUrl('https://www.youtube.com/watch?v=vidB');
    window.dispatchEvent(new Event('yt-navigate-finish'));

    // Capture vidB auto-generated English track
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=vidB&lang=en&kind=asr&vss_id=a.en&fmt=json3',
    );
    postFixture(
      {
        source: BRAND.ytBridgeSourceMain,
        type: 'playhead-tick',
        videoId: 'vidB',
        currentTimeMs: 500,
        paused: false,
      } satisfies YoutubeMainBridgeMessage,
      '*',
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(isolatedCtrl.getCues()[0]).toMatchObject({
      text: 'Auto English',
      trans: 'AI译:Auto English',
    });

    // Late vidA timedtext response resolves now -> MUST NOT clobber vidB!
    resolveLateVidAFetch(
      new Response(
        JSON.stringify({
          events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'Stale Video A' }] }],
        }),
        { status: 200 },
      ),
    );
    await pendingVidA;
    postFixture(
      {
        source: BRAND.ytBridgeSourceMain,
        type: 'playhead-tick',
        videoId: 'vidB',
        currentTimeMs: 600,
        paused: false,
      } satisfies YoutubeMainBridgeMessage,
      '*',
    );
    await new Promise((r) => setTimeout(r, 35));
    expect(isolatedCtrl.getCues()[0]).toMatchObject({
      text: 'Auto English',
      trans: 'AI译:Auto English',
    });

    // Switch same-language track on vidB from auto-generated to creator-uploaded English (US)
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=vidB&lang=en&name=CC1&vss_id=.en-US&fmt=json3',
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(isolatedCtrl.getCues()[0]).toMatchObject({
      text: 'Creator English',
      trans: 'AI译:Creator English',
    });

    // Mismatched tlang=es arrives -> MUST be ignored (keeps zh-CN translation!)
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=vidB&lang=en&tlang=es&fmt=json3',
    );
    await new Promise((r) => setTimeout(r, 35));
    expect(isolatedCtrl.getCues()[0]?.trans).toBe('AI译:Creator English');

    // Matching tlang=zh-Hans arrives -> normalized 'zh-CN' matches config.targetLang -> merges!
    await window.fetch(
      'https://www.youtube.com/api/timedtext?v=vidB&lang=en&tlang=zh-Hans&fmt=json3',
    );
    await new Promise((r) => setTimeout(r, 35));
    expect(isolatedCtrl.getCues()[0]?.trans).toBe('官方中文字幕');

    isolatedCtrl.destroy();
    mainCtrl.destroy();
  });

  it('prefers showing HTML5 TextTrack without forcing unrelated disabled tracks and reloads on track change or loadedmetadata (Finding #14c)', async () => {
    vi.useRealTimers();
    const happyWin = window as unknown as {
      happyDOM?: { setURL: (url: string) => void };
    };
    happyWin.happyDOM?.setURL('https://academy.example.org/lesson');

    const trackListeners = new Map<string, Set<() => void>>();
    const frDisabledTrack = {
      id: 't-fr',
      kind: 'subtitles',
      language: 'fr',
      label: 'Français',
      mode: 'disabled' as TextTrackMode,
      cues: [{ startTime: 0, endTime: 4, text: 'Bonjour' }],
    };
    const enShowingTrack = {
      id: 't-en',
      kind: 'subtitles',
      language: 'en',
      label: 'English',
      mode: 'showing' as TextTrackMode,
      cues: [{ startTime: 0, endTime: 4, text: 'Hello class' }],
    };
    const deTrack = {
      id: 't-de',
      kind: 'subtitles',
      language: 'de',
      label: 'Deutsch',
      mode: 'disabled' as TextTrackMode,
      cues: [{ startTime: 0, endTime: 4, text: 'Hallo Kurs' }],
    };

    const mockTextTracks = Object.assign([frDisabledTrack, enShowingTrack, deTrack], {
      addEventListener: (evt: string, cb: () => void) => {
        if (!trackListeners.has(evt)) trackListeners.set(evt, new Set());
        trackListeners.get(evt)!.add(cb);
      },
      removeEventListener: (evt: string, cb: () => void) => {
        trackListeners.get(evt)?.delete(cb);
      },
    });

    const video = createMockVideo();
    Object.defineProperty(video, 'paused', { value: false });
    let activeSrc = 'https://academy.example.org/video-1.mp4';
    Object.defineProperty(video, 'currentSrc', {
      get: () => activeSrc,
      configurable: true,
    });
    video.currentTime = 1.0;
    Object.defineProperty(video, 'textTracks', {
      value: mockTextTracks,
      configurable: true,
    });
    document.body.appendChild(video);

    const isolated = createSubtitleIsolatedController({
      loadConfig: async () => createDefaultMarginConfig(),
      subscribeConfig: () => () => {},
      translateBatch: async (req) => ({
        ok: true,
        requestId: req.requestId,
        providerId: 'mock',
        model: 'mock',
        items: req.items.map((i) => ({ id: i.id, trans: `译:${i.text}` })),
        diagnostic: {} as never,
      }),
    });

    await isolated.start();
    await new Promise((r) => setTimeout(r, 40));

    // 1. Selects `showing` English track, leaving unrelated French/German tracks `disabled`!
    expect(frDisabledTrack.mode).toBe('disabled');
    expect(deTrack.mode).toBe('disabled');
    expect(isolated.getCues()[0]).toMatchObject({
      text: 'Hello class',
      trans: '译:Hello class',
    });

    // 2. User switches track to German (`showing`) -> `change` event reloads new track
    enShowingTrack.mode = 'disabled';
    deTrack.mode = 'showing';
    trackListeners.get('change')?.forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 40));
    expect(isolated.getCues()[0]).toMatchObject({
      text: 'Hallo Kurs',
      trans: '译:Hallo Kurs',
    });

    // 3. Playlist swaps `currentSrc` and dispatches `loadedmetadata` -> reloads updated cues
    activeSrc = 'https://academy.example.org/video-2.mp4';
    deTrack.cues = [{ startTime: 0, endTime: 4, text: 'Zweite Lektion' }];
    video.dispatchEvent(new Event('loadedmetadata'));
    await new Promise((r) => setTimeout(r, 40));
    expect(isolated.getCues()[0]).toMatchObject({
      text: 'Zweite Lektion',
      trans: '译:Zweite Lektion',
    });

    isolated.destroy();
  });

  it('replays only the active base source track after switching captions A -> B -> A in YoutubeMainController', async () => {
    vi.useRealTimers();
    const happyWin = window as unknown as {
      happyDOM?: { setURL: (url: string) => void };
    };
    happyWin.happyDOM?.setURL('https://www.youtube.com/watch?v=switchABAVid');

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

    const origFetch = window.fetch;
    window.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const lang = url.includes('lang=ja') ? 'ja' : 'en';
      return new Response(
        JSON.stringify({
          events: [
            {
              tStartMs: 500,
              dDurationMs: 2000,
              segs: [{ utf8: lang === 'ja' ? '日本語字幕' : 'English caption' }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const mainCtrl = createYoutubeMainController();
    mainCtrl.start();

    try {
      // User selects EN -> switches to JA -> switches back to EN
      await window.fetch(
        'https://www.youtube.com/api/timedtext?v=switchABAVid&lang=en&fmt=json3',
      );
      await window.fetch(
        'https://www.youtube.com/api/timedtext?v=switchABAVid&lang=ja&fmt=json3',
      );
      await window.fetch(
        'https://www.youtube.com/api/timedtext?v=switchABAVid&lang=en&fmt=json3',
      );
      await new Promise((r) => setTimeout(r, 25));

      capturedMessages.length = 0;

      // Trigger `subtitle-config-update` from ISOLATED world -> must replay ONLY the active EN base track!
      postFixture(
        {
          source: BRAND.ytBridgeSourceIsolated,
          type: 'subtitle-config-update',
          settings: createDefaultMarginConfig().subtitles,
        },
        '*',
      );
      await new Promise((r) => setTimeout(r, 25));

      expect(capturedMessages).toHaveLength(1);
      expect(capturedMessages[0]).toMatchObject({
        type: 'caption-track-captured',
        videoId: 'switchABAVid',
        langCode: 'en',
      });
    } finally {
      mainCtrl.destroy();
      window.fetch = origFetch;
      window.removeEventListener('message', onMsg);
    }
  });
});
