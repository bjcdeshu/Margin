import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import type { TranslateBatchRequest } from '@shared/types';
import {
  createSubtitleIsolatedController, NATIVE_YT_HIDE_STYLE_ID, SUBTITLE_OVERLAY_HOST_ID,
  type SubtitleIsolatedController,
} from '../../src/youtube/isolated-entry';
import { createYoutubeMainController, type YoutubeMainController } from '../../src/youtube/main-entry';
import { PIP_BUTTON_ID, SUBTITLE_TOGGLE_BUTTON_ID, YOUTUBE_CONTROLS_STYLE_ID } from '../../src/youtube/shared';
import { deliverFixture, trustedClick } from './bridge-fixture';

const origin = 'https://www.youtube.com';
const id = 'margin245yt';
const watch = '/watch?v=' + id;
const source = BRAND.ytBridgeSourceMain;
const host = () => document.getElementById(SUBTITLE_OVERLAY_HOST_ID);
const suppression = () => document.getElementById(NATIVE_YT_HIDE_STYLE_ID);
let player: HTMLElement;
let video: HTMLVideoElement;
let isolated: SubtitleIsolatedController;
let main: YoutubeMainController | undefined;

function navigate(path: string) {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(origin + path);
  window.dispatchEvent(new Event('yt-navigate-finish'));
}

function capture(videoId = id, extra = {}) {
  deliverFixture({
    source, type: 'caption-track-captured', videoId, langCode: 'en',
    trackUrl: origin + '/api/timedtext?v=' + videoId + '&lang=en',
    events: [{ tStartMs: 0, dDurationMs: 6000, segs: [{ utf8: 'Same line' }] }],
    ...extra,
  });
}

function advance() {
  video.currentTime += 0.1;
  vi.advanceTimersByTime(100);
}

const translate = vi.fn((_request: TranslateBatchRequest, _signal: AbortSignal) => new Promise<never>(() => {}));

beforeEach(async () => {
  vi.useFakeTimers();
  translate.mockClear();
  navigate(watch);
  player = document.createElement('div');
  player.id = 'movie_player';
  player.className = 'html5-video-player';
  video = document.createElement('video');
  video.className = 'html5-main-video';
  Object.defineProperties(video, { paused: { value: false }, readyState: { value: 4 } });
  const controls = document.createElement('div');
  controls.className = 'ytp-right-controls';
  player.append(video, controls);
  document.body.replaceChildren(player);
  isolated = createSubtitleIsolatedController({
    loadConfig: async () => createDefaultMarginConfig(),
    subscribeConfig: () => () => {},
    translateBatch: translate,
  });
  await isolated.start();
});

afterEach(() => {
  isolated.destroy();
  main?.destroy();
  main = undefined;
  document.body.replaceChildren();
  document.documentElement.removeAttribute('lang');
  delete window.documentPictureInPicture;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('YouTube playback lifecycle', () => {
  it('skips writes and geometry reads on stable polls, still resizes, repairs and remounts', () => {
    let resize!: () => void;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    const height = vi.fn(() => 500);
    Object.defineProperty(player, 'clientHeight', { get: height });
    const rect = vi.spyOn(player, 'getBoundingClientRect');
    capture();
    const original = host()!;
    const wrapper = original.shadowRoot!.getElementById('margin-sub-wrap')!;
    expect(wrapper.style.getPropertyValue('--margin-sub-base-px')).toBe('21px');
    height.mockClear();
    rect.mockClear();
    const mutations = vi.fn();
    const observer = new MutationObserver(mutations);
    const options = { attributes: true, childList: true, characterData: true, subtree: true };
    observer.observe(original, options);
    observer.observe(original.shadowRoot!, options);
    for (let i = 0; i < 10; i++) advance();
    expect(observer.takeRecords()).toEqual([]);
    expect(mutations).not.toHaveBeenCalled();
    observer.disconnect();
    expect(height).not.toHaveBeenCalled();
    expect(rect).not.toHaveBeenCalled();
    height.mockReturnValue(700);
    resize();
    expect(wrapper.style.getPropertyValue('--margin-sub-base-px')).toBe('29px');
    suppression()!.remove();
    advance();
    expect(suppression()).not.toBeNull();
    original.remove();
    advance();
    expect(host()).not.toBe(original);
    const replacement = player.cloneNode(false) as HTMLElement;
    replacement.append(video);
    player.replaceWith(replacement);
    advance();
    expect(host()?.parentElement).toBe(replacement);
    expect(host()?.shadowRoot?.getElementById('margin-sub-original')?.textContent).toBe('Same line');
    // An SPA may move both the video and the overlay, leaving observers on the old player.
    player.append(video, host()!);
    replacement.replaceWith(player);
    advance();
    height.mockReturnValue(600);
    resize();
    expect(host()?.shadowRoot?.getElementById('margin-sub-wrap')?.style.getPropertyValue('--margin-sub-base-px')).toBe('25px');
  });

  it('aborts and empties the old session despite a stale watch tree, ignores late messages and resumes', () => {
    const stale = document.createElement('ytd-watch-flexy');
    stale.setAttribute('video-id', id);
    document.body.append(stale);
    capture();
    const signal = translate.mock.calls[0][1];
    capture('otherVideo1');
    expect(suppression()).not.toBeNull();
    navigate('/results?search_query=margin');
    expect(signal.aborted).toBe(true);
    expect(isolated.getCues()).toEqual([]);
    expect(isolated.getActiveCue().original).toBe('');
    expect(host()).toBeNull();
    expect(suppression()).toBeNull();
    capture();
    deliverFixture({ source, type: 'playhead-tick', videoId: id, currentTimeMs: 500, paused: false });
    advance();
    expect(host()).toBeNull();
    navigate('/watch?v=otherVideo1');
    expect(isolated.getCues()).toEqual([]);
    expect(translate).toHaveBeenCalledOnce();
    capture('otherVideo1');
    expect(translate).toHaveBeenCalledTimes(2);
    expect(suppression()).not.toBeNull();
  });

  it('cancels the official wait and delayed clear even without a navigation event', () => {
    capture(id, { officialTarget: 'zh-CN' });
    deliverFixture({ source, type: 'playhead-tick', videoId: id, currentTimeMs: 7000, paused: false });
    expect(suppression()).not.toBeNull();
    window.history.pushState({}, '', '/feed/subscriptions');
    vi.advanceTimersByTime(1000);
    expect(translate).not.toHaveBeenCalled();
    expect(isolated.getCues()).toEqual([]);
    expect(host()).toBeNull();
    expect(suppression()).toBeNull();
  });

  it('preserves a minimized player until it exits on a browse page', () => {
    capture();
    const original = host();
    player.classList.add('ytp-player-minimized');
    navigate('/');
    advance();
    expect(host()).toBe(original);
    expect(translate.mock.calls[0][1].aborted).toBe(false);
    player.classList.remove('ytp-player-minimized');
    advance();
    expect(translate.mock.calls[0][1].aborted).toBe(true);
    expect(suppression()).toBeNull();
  });
});

describe('YouTube controls and Document PiP', () => {
  function startMain() {
    vi.spyOn(window, 'fetch').mockResolvedValue(new Response('{}'));
    main = createYoutubeMainController();
    main.start();
    vi.advanceTimersByTime(40);
    return main.getPipPlayer();
  }

  it('exposes focus rings and repairs missing toggle semantics without replacing icons', () => {
    document.documentElement.lang = 'en';
    startMain();
    const sub = document.getElementById(SUBTITLE_TOGGLE_BUTTON_ID)!;
    const pip = document.getElementById(PIP_BUTTON_ID)!;
    const css = document.getElementById(YOUTUBE_CONTROLS_STYLE_ID)!.textContent;
    const icon = pip.firstChild;
    for (const button of [sub, pip]) {
      expect(css).toContain('#' + button.id + '.ytp-button:focus-visible');
      expect(button.style.outline).not.toBe('none');
      button.removeAttribute('aria-label');
      button.removeAttribute('aria-pressed');
    }
    window.dispatchEvent(new Event('yt-page-data-updated'));
    vi.advanceTimersByTime(40);
    expect(sub.getAttribute('aria-label')).toBe('Margin Bilingual Subtitles: On');
    expect(sub.getAttribute('aria-pressed')).toBe('true');
    expect(pip.getAttribute('aria-pressed')).toBe('false');
    expect(pip.getAttribute('aria-label')).toBe('Open Margin Bilingual PiP');
    document.documentElement.lang = 'zh-CN';
    trustedClick(sub);
    expect(sub.getAttribute('aria-pressed')).toBe('false');
    expect(pip.getAttribute('aria-label')).toBe('开启 Margin 双语画中画');
    expect(pip.firstChild).toBe(icon);
  });

  it.each([
    ['zh-TW', 'zh-CN', 'Margin 双语画中画', 'moved'],
    ['fr', 'en', 'Margin Bilingual Picture-in-Picture', 'stream'],
  ])('keeps native button activation, localized metadata and active PiP across browse navigation (%s)', async (hint, lang, title, mode) => {
    document.documentElement.lang = hint;
    const pip = startMain();
    const doc = document.implementation.createHTMLDocument('old');
    const pipWin = Object.assign(new EventTarget(), {
      document: doc, closed: false, close() { this.closed = true; },
    });
    const win = pipWin as unknown as Window;
    window.documentPictureInPicture = { requestWindow: async () => win, window: win };
    if (mode === 'stream') {
      const track = new EventTarget();
      Object.assign(video, { captureStream: () => ({ getVideoTracks: () => [track], getTracks: () => [] }) });
    }
    expect(await pip.open()).toBe('document-pip-' + mode);
    expect(doc.documentElement.lang).toBe(lang);
    expect(doc.title).toBe(title);
    const button = doc.querySelector<HTMLButtonElement>('[data-action="mute"]')!;
    const pause = vi.spyOn(video, 'pause').mockImplementation(() => {});
    button.focus();
    expect(doc.activeElement).toBe(button);
    for (const key of [' ', 'Enter']) {
      const event = new KeyboardEvent('keydown', { key, cancelable: true });
      pipWin.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(pause).not.toHaveBeenCalled();
    button.blur();
    pipWin.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', cancelable: true }));
    expect(pause).toHaveBeenCalledOnce();
    capture();
    navigate('/feed/subscriptions');
    const preview = document.createElement('video');
    preview.className = 'html5-main-video';
    Object.defineProperties(preview, { paused: { value: false }, readyState: { value: 4 } });
    preview.currentTime = 12;
    document.body.prepend(preview);
    vi.advanceTimersByTime(150);
    expect(pip.isActive()).toBe(true);
    expect(pip.getCueState().original).toBe('Same line');
    expect(isolated.getActiveCue().original).toBe('Same line');
    video.currentTime = 7;
    video.dispatchEvent(new Event('timeupdate'));
    vi.advanceTimersByTime(150);
    expect(isolated.getActiveCue().original).toBe('');
    expect(document.getElementById(PIP_BUTTON_ID)?.getAttribute('aria-pressed')).toBe('true');
    await pip.close();
    vi.advanceTimersByTime(100);
    expect(isolated.getCues()).toEqual([]);
    expect(suppression()).toBeNull();
  });
});
