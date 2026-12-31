import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import type { MarginConfig, TranslateBatchRequest, TranslateBatchResponse } from '@shared/types';
import { validYoutubeMessage } from '../../src/youtube/bridge';
import {
  createSubtitleIsolatedController, SUBTITLE_OVERLAY_HOST_ID, type SubtitleIsolatedController,
} from '../../src/youtube/isolated-entry';
import { deliverFixture } from './bridge-fixture';

const source = BRAND.ytBridgeSourceMain;
const videoId = 'd244Caption';
const origin = 'https://www.youtube.com';
const url = (lang: string, id = videoId) => origin + '/api/timedtext?v=' + id + '&lang=' + lang;
const events = (...lines: string[]) => lines.map((utf8, i) => ({
  tStartMs: i * 2000, dDurationMs: 2000, segs: [{ utf8 }],
}));
const capture = (langCode: string, lines: string[], extra = {}) => deliverFixture({
  source, type: 'caption-track-captured', videoId, langCode, trackUrl: url(langCode),
  events: events(...lines), ...extra,
});
const result = (targetLang: string, lines: string[], extra = {}) => deliverFixture({
  source, type: 'official-track-result', videoId, sourceTrackUrl: url('en'), targetLang,
  events: events(...lines), ...extra,
});
const setURL = (href: string) =>
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(href);

function response(req: TranslateBatchRequest, trans: string): TranslateBatchResponse {
  return { ok: true, requestId: req.requestId, providerId: 'mock', model: 'mock',
    items: req.items.map(({ id }) => ({ id, trans })), diagnostic: {} as never };
}

let controller: SubtitleIsolatedController;
let change: (config: MarginConfig) => void;
let config: MarginConfig;
function start(translateBatch: (req: TranslateBatchRequest, signal: AbortSignal) => Promise<TranslateBatchResponse>
  = async req => response(req, '人工智能翻译')) {
  controller = createSubtitleIsolatedController({
    loadConfig: async () => config,
    subscribeConfig: fn => { change = fn; return () => {}; },
    translateBatch,
  });
  return controller.start();
}

beforeEach(() => {
  vi.useFakeTimers();
  setURL(origin + '/watch?v=' + videoId);
  const player = document.createElement('div');
  player.id = 'movie_player';
  player.className = 'html5-video-player';
  document.body.replaceChildren(player);
  config = createDefaultMarginConfig();
  config.subtitles.youtubeAutoEnable = true;
});
afterEach(() => {
  controller?.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('learning bridge and effective translation identity', () => {
  it('sends the global target to MAIN and rejects malformed learning and official messages', async () => {
    config.subtitles.youtubeAutoEnable = false;
    await start();
    const message = vi.mocked(window.postMessage).mock.calls.find(([m]) => m.type === 'subtitle-config-update')![0];
    const { settings, nonce } = message;
    expect(settings).toMatchObject({ targetLang: 'zh-CN', lockOriginalAudio: true,
      nativeVideoLearning: true, secondaryTargetLang: 'en', youtubeAutoEnable: false });
    const valid = (data: { source: string; [key: string]: unknown }) => validYoutubeMessage(new MessageEvent('message', {
      source: window, origin, data: { nonce, ...data },
    }), window, data.source, nonce);
    expect(valid(message)).toBe(true);
    for (const bad of [{ targetLang: [] }, { nativeVideoLearning: 1 }, { secondaryTargetLang: 'x'.repeat(256) },
      { lockOriginalAudio: 'true' }, { secondaryTargetLang: 'en\nzh' }]) {
      expect(valid({ ...message, settings: { ...settings, ...bad } })).toBe(false);
    }
    const reply = { source, type: 'official-track-result', videoId,
      sourceTrackUrl: url('en'), targetLang: 'zh-CN', events: [] };
    expect(valid(reply)).toBe(true);
    for (const bad of [{ nonce: 'wrong' }, { events: [{ segs: [true] }] }, { targetLang: null },
      { sourceTrackUrl: '' }, { sourceTrackUrl: 'x'.repeat(32769) }, { videoId: [] }, { extra: true }]) {
      expect(valid({ ...reply, ...bad })).toBe(false);
    }
    const cue = { original: '你好', translated: 'Hello', reversed: true, targetLang: 'en', sourceLang: 'zh-CN' };
    const update = { source: BRAND.ytBridgeSourceIsolated, type: 'active-cue-update', cue };
    expect(valid(update)).toBe(true);
    for (const bad of [{ reversed: 1 }, { sourceLang: {} }, { targetLang: 'en<script>' }]) {
      expect(valid({ ...update, cue: { ...cue, ...bad } })).toBe(false);
    }
    const primary = { source, type: 'caption-track-captured', videoId, langCode: 'zh',
      trackUrl: url('zh'), events: events('你好'), officialTarget: 'en' };
    expect(valid(primary)).toBe(true);
    expect(valid({ ...primary, officialTarget: 42 })).toBe(false);
  });

  it('renders reversed slots immediately, uses both language stacks and keeps semantic display modes', async () => {
    config.subtitles.secondaryTargetLang = 'ja';
    config.subtitles.stylePreset = 'youtube-native';
    const translate = vi.fn(async (req: TranslateBatchRequest) => response(req, 'おはようございます'));
    await start(translate);
    capture('zh-Hant', ['早安'], { trackUrl: url('zh-Hant') + '&tlang=ja' });
    capture('zh-Hant', ['早安']);
    expect(translate.mock.calls[0][0]).toMatchObject({ fromLang: 'zh-TW', toLang: 'ja' });
    const shadow = document.getElementById(SUBTITLE_OVERLAY_HOST_ID)!.shadowRoot!;
    const wrap = shadow.getElementById('margin-sub-wrap')!;
    const upper = shadow.getElementById('margin-sub-original')!;
    const lower = shadow.getElementById('margin-sub-translated')!;
    expect(lower.textContent).toBe('早安');
    expect(upper.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getActiveCue()).toMatchObject({ original: '早安', translated: 'おはようございます',
      targetLang: 'ja', sourceLang: 'zh-TW', reversed: true });
    expect([upper.textContent, upper.lang, upper.dir]).toEqual(['おはようございます', 'ja', 'ltr']);
    expect([lower.textContent, lower.lang, lower.dir]).toEqual(['早安', 'zh-TW', 'ltr']);
    expect(wrap.style.getPropertyValue('--margin-yt-font-family')).toContain('Meiryo');
    expect(wrap.style.getPropertyValue('--margin-yt-trans-font-family')).toContain('PingFang TC');
    expect(wrap.style.getPropertyValue('--margin-sub-orig-font-family')).toContain('Meiryo');
    capture('zh-Hant', ['別の字幕'], { trackUrl: url('zh-Hant') + '&tlang=ja' });
    expect(upper.textContent).toBe('おはようございます');
    change({ ...config, subtitles: { ...config.subtitles, displayMode: 'source-only' } });
    expect([upper.hidden, lower.hidden]).toEqual([true, false]);
    change({ ...config, subtitles: { ...config.subtitles, displayMode: 'target-only' } });
    expect([upper.hidden, lower.hidden]).toEqual([false, true]);
    expect(translate).toHaveBeenCalledOnce();
    expect(vi.mocked(window.postMessage).mock.calls.at(-1)?.[0].cue).toMatchObject({
      sourceLang: 'zh-TW', targetLang: 'ja', reversed: true,
    });
  });

  it('isolates the HTML5 memo across track languages without switching into learning mode', async () => {
    setURL('https://x.com/home');
    const cues = [{ startTime: 0, endTime: 5, text: '旅行' }];
    const track = Object.assign(new EventTarget(), {
      language: 'ja-JP', mode: 'showing', kind: 'subtitles', cues, activeCues: cues,
    });
    const list = Object.assign(new EventTarget(), { 0: track, length: 1 });
    const video = document.createElement('video');
    Object.defineProperties(video, {
      paused: { value: false }, muted: { value: false }, readyState: { value: 4 },
      currentTime: { value: 1 }, textTracks: { value: list }, videoWidth: { value: 640 },
      videoHeight: { value: 360 }, currentSrc: { value: 'blob:https://x.com/video' },
    });
    video.getBoundingClientRect = () => new DOMRect(10, 10, 640, 360);
    document.body.replaceChildren(video);
    const translate = vi.fn(async (req: TranslateBatchRequest) =>
      response(req, req.fromLang === 'ja' ? '日语译文' : '中文译文'));
    await start(translate);
    await vi.advanceTimersByTimeAsync(65);
    expect(controller.getCues()[0]?.trans).toBe('日语译文');
    track.language = 'zh-CN';
    list.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(0);
    expect(translate.mock.calls.map(([req]) => [req.fromLang, req.toLang]))
      .toEqual([['ja', 'zh-CN'], ['auto', 'zh-CN']]);
    expect(controller.getActiveCue()).toMatchObject({ translated: '中文译文', reversed: false });
  });

  it('retires old requests and translations when source, secondary target or provider changes', async () => {
    const finish: Array<(text: string) => void> = [];
    const translate = vi.fn((req: TranslateBatchRequest, _signal: AbortSignal) =>
      new Promise<TranslateBatchResponse>(resolve => finish.push(text => resolve(response(req, text)))));
    await start(translate);
    capture('zh', ['你好']);
    expect(translate.mock.calls[0][0].toLang).toBe('en');
    config.subtitles.secondaryTargetLang = 'ar';
    change(config);
    expect(translate.mock.calls[0][1].aborted).toBe(true);
    expect(translate.mock.calls[1][0].toLang).toBe('ar');
    finish[1]('مرحبا');
    finish[0]('Stale');
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getActiveCue().translated).toBe('مرحبا');
    const shadow = document.getElementById(SUBTITLE_OVERLAY_HOST_ID)!.shadowRoot!;
    expect(shadow.getElementById('margin-sub-original')!.dir).toBe('rtl');
    expect(shadow.getElementById('margin-sub-translated')!.dir).toBe('ltr');
    config.providers.second = { ...config.providers['google-free'], id: 'second' };
    config.routing.subtitle = 'second';
    change(config);
    expect(controller.getActiveCue().translated).toBe('');
    expect(translate.mock.calls[2][0].providerId).toBe('second');
    capture('fr', ['Bonjour']);
    expect(translate.mock.calls[2][1].aborted).toBe(true);
    expect(translate.mock.calls[3][0]).toMatchObject({ fromLang: 'fr', toLang: 'zh-CN' });
    finish[3]('你好');
    await vi.advanceTimersByTimeAsync(0);
    capture('en', ['Bonjour']);
    expect(translate.mock.calls[4][0]).toMatchObject({ fromLang: 'en', toLang: 'zh-CN' });
    expect(controller.getActiveCue()).toMatchObject({ translated: '', reversed: false, sourceLang: 'en' });
  });
});

describe('official subtitles', () => {
  const primary = ['First', 'Second', 'Third', 'Fourth'];
  const translated = ['第一句', '第二句', '第三句'];
  const marker = { officialTarget: 'zh-CN' };
  function switchProvider() {
    config.providers.second = { ...config.providers['google-free'], id: 'second' };
    config.routing.subtitle = 'second';
    change(config);
  }
  const tlang = () => capture('en', ['自动一', '自动二', '自动三', '自动四'], {
    trackUrl: url('en') + '&tlang=zh-CN',
  });

  it('shows the source during the hold and dispatches only gaps, excluding early and late tlang', async () => {
    const translate = vi.fn(async (req: TranslateBatchRequest) => response(req, '补译'));
    await start(translate);
    tlang();
    capture('en', primary, marker);
    expect(controller.getActiveCue()).toMatchObject({ original: 'First', translated: '' });
    expect(document.getElementById(SUBTITLE_OVERLAY_HOST_ID)!.shadowRoot!
      .getElementById('margin-sub-original')!.textContent).toBe('First');
    tlang();
    result('ja', translated);
    result('zh-CN', translated, { sourceTrackUrl: url('en') + '&other=1' });
    result('zh-CN', translated, { videoId: 'other' });
    await vi.advanceTimersByTimeAsync(799);
    expect(translate).not.toHaveBeenCalled();
    result('zh-CN', translated);
    expect(translate.mock.calls[0][0].items.map(item => item.text)).toEqual(['Fourth']);
    await vi.advanceTimersByTimeAsync(1);
    tlang();
    capture('en', primary, marker);
    result('zh-CN', ['重复一', '重复二', '重复三', '重复四']);
    expect(controller.getCues().map(c => c.trans)).toEqual([...translated, '补译']);
    expect(translate).toHaveBeenCalledOnce();
  });

  it.each(['partial', 'full', 'late'])('restores only official rows on provider change (%s coverage)', async coverage => {
    const translate = vi.fn(async (req: TranslateBatchRequest) =>
      response(req, req.providerId === 'second' ? '新补译' : '旧补译'));
    await start(translate);
    capture('en', primary, marker);
    if (coverage === 'late') await vi.advanceTimersByTimeAsync(800);
    const official = coverage === 'full' ? [...translated, '第四句'] : translated;
    result('zh-CN', official);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getCues().map(c => c.trans)).toEqual(coverage === 'late' ? primary.map(() => '旧补译')
      : coverage === 'full' ? official : [...translated, '旧补译']);
    expect(translate).toHaveBeenCalledTimes(coverage === 'full' ? 0 : 1);
    translate.mockClear();
    switchProvider();
    await vi.advanceTimersByTimeAsync(1000);
    expect(translate.mock.calls.map(([req]) => [req.providerId, ...req.items.map(item => item.text)]))
      .toEqual(coverage === 'full' ? [] : [['second', 'Fourth']]);
    expect(controller.getCues().map(c => c.trans)).toEqual(coverage === 'full' ? official : [...translated, '新补译']);
    change({ ...config, targetLang: 'fr' });
    expect(translate.mock.calls.at(-1)?.[0].items.map(item => item.text)).toEqual(primary);
  });

  it('preserves the original official deadline across a provider change', async () => {
    const translate = vi.fn(async (req: TranslateBatchRequest) => response(req, '补译'));
    await start(translate);
    capture('en', primary, marker);
    await vi.advanceTimersByTimeAsync(500);
    switchProvider();
    await vi.advanceTimersByTimeAsync(299);
    expect(translate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(translate).toHaveBeenCalledOnce();
    expect(translate.mock.calls[0][0].providerId).toBe('second');
  });

  it('does not restart the grace period on replay or cancel in-flight gap translations', async () => {
    let release!: () => void;
    const translate = vi.fn((req: TranslateBatchRequest, signal: AbortSignal) =>
      new Promise<TranslateBatchResponse>(resolve => {
        release = () => { expect(signal.aborted).toBe(false); resolve(response(req, '补译')); };
      }));
    await start(translate);
    capture('en', primary, marker);
    await vi.advanceTimersByTimeAsync(500);
    capture('en', primary, marker);
    change({ ...config, subtitles: { ...config.subtitles, translationScalePercent: 82 } });
    await vi.advanceTimersByTimeAsync(299);
    expect(translate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(translate).toHaveBeenCalledOnce();
    result('zh-CN', translated);
    expect(controller.getCues().map(c => c.trans)).toEqual([...translated, undefined]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getCues().map(c => c.trans)).toEqual([...translated, '补译']);
    expect(translate).toHaveBeenCalledOnce();
  });

  it('never overwrites completed AI and resumes immediately on empty official events', async () => {
    const translate = vi.fn(async (req: TranslateBatchRequest) => response(req, '已完成'));
    await start(translate);
    capture('en', primary, marker);
    await vi.advanceTimersByTimeAsync(800);
    result('zh-CN', translated);
    expect(controller.getCues().map(c => c.trans)).toEqual(primary.map(() => '已完成'));
    capture('en', ['New track'], marker);
    expect(translate).toHaveBeenCalledOnce();
    result('zh-CN', []);
    expect(translate).toHaveBeenCalledTimes(2);
  });

  it('keeps the original deadline across renewed signatures and only accepts the current signed URL', async () => {
    const translate = vi.fn(async (req: TranslateBatchRequest) => response(req, '补译'));
    const signed = url('en') + '&sig=renewed';
    await start(translate);
    capture('en', primary, marker);
    await vi.advanceTimersByTimeAsync(600);
    capture('en', primary, { ...marker, trackUrl: signed });
    result('zh-CN', translated);
    expect(controller.getActiveCue().translated).toBe('');
    expect(translate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(translate).toHaveBeenCalledOnce();
    expect(translate.mock.calls[0][0].items).toHaveLength(4);
    capture('en', ['New source'], { ...marker, trackUrl: signed });
    result('zh-CN', ['旧签名']);
    result('zh-CN', ['新签名'], { sourceTrackUrl: signed });
    capture('en', ['New source'], { trackUrl: url('en') + '&sig=latest' });
    capture('en', ['自动翻译'], { trackUrl: url('en') + '&tlang=zh-CN' });
    expect(controller.getActiveCue().translated).toBe('新签名');
    expect(translate).toHaveBeenCalledOnce();
  });

  it('pairs early results with the stashed source before re-enabling reversed playback', async () => {
    config.subtitles.youtubeAutoEnable = false;
    const translate = vi.fn(async (req: TranslateBatchRequest) => response(req, 'Unexpected'));
    await start(translate);
    capture('zh', ['早上好'], { officialTarget: 'en' });
    result('en', ['Good morning'], { sourceTrackUrl: url('zh') });
    expect(controller.getCues()).toHaveLength(0);
    config.subtitles.youtubeAutoEnable = true;
    change(config);
    expect(controller.getActiveCue()).toMatchObject({
      original: '早上好', translated: 'Good morning', reversed: true, targetLang: 'en',
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(translate).not.toHaveBeenCalled();
  });

  it('drops obsolete results on config changes, SPA navigation and destroy', async () => {
    const translate = vi.fn(async (req: TranslateBatchRequest) => response(req, 'Bonjour'));
    await start(translate);
    capture('en', primary, marker);
    change({ ...config, targetLang: 'fr' });
    result('zh-CN', translated);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getActiveCue()).toMatchObject({ translated: 'Bonjour', targetLang: 'fr' });
    capture('en', ['Next'], { officialTarget: 'fr' });
    setURL(origin + '/watch?v=nextVideoId');
    window.dispatchEvent(new Event('yt-navigate-finish'));
    result('fr', ['Obsolete']);
    expect(controller.getCues()).toHaveLength(0);
    capture('en', ['Other'], { videoId: 'nextVideoId', trackUrl: url('en', 'nextVideoId'), officialTarget: 'fr' });
    result('fr', ['Obsolete']);
    expect(controller.getActiveCue().translated).toBe('');
    controller.destroy();
    await vi.advanceTimersByTimeAsync(1000);
    expect(translate).toHaveBeenCalledOnce();
  });
});
