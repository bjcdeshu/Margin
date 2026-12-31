import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import { createSubtitleIsolatedController } from '../../src/youtube/isolated-entry';
import { createYoutubeMainController, type YoutubeMainController } from '../../src/youtube/main-entry';
import { deliverFixture, trustedClick } from './bridge-fixture';

const origin = 'https://www.youtube.com';
const A = 'ltu6Yk5Hb0Q';
const B = 'abcdefghijk';
const nativeFetch = window.fetch;
const timed = (lang: string, video = A) => `${origin}/api/timedtext?v=${video}&lang=${lang}`;
const signed = (lang: string, token = 'live') => `${timed(lang)}&pot=${token}&potc=1`;
const rows = (utf8: string) => [{ tStartMs: 100, dDurationMs: 3100, segs: [{ utf8 }] }];
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
const caption = (languageCode: string, url = signed(languageCode)) => ({
  vssId: '.' + languageCode, languageCode, url,
});
let player: HTMLElement;
let main: YoutubeMainController;

function navigate(id: string) {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(`${origin}/watch?v=${id}`);
  window.dispatchEvent(new Event('yt-navigate-finish'));
}

function start(fetcher: (url: string) => Promise<Response> = async () => json({ events: rows('こんにちは') })) {
  const wire = vi.fn((input: RequestInfo | URL) => fetcher(String(input)));
  window.fetch = wire as typeof window.fetch;
  main = createYoutubeMainController();
  main.start();
  return wire;
}

function config(settings: object = {}) {
  deliverFixture({ source: BRAND.ytBridgeSourceIsolated, type: 'subtitle-config-update',
    settings: { youtubeAutoEnable: true, targetLang: 'en', ...settings } });
}

function replay() {
  deliverFixture({ source: BRAND.ytBridgeSourceIsolated, type: 'request-active-captions' });
}

function messages() {
  return vi.mocked(window.postMessage).mock.calls.map(([data]) => data)
    .filter(msg => ['caption-track-captured', 'official-track-result'].includes(msg.type));
}

function tracks(...captions: ReturnType<typeof caption>[]) {
  Object.assign(player, {
    getOption: () => captions[0],
    getPlayerResponse: () => ({
      videoDetails: { videoId: A },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: captions } },
    }),
  });
}

function audio() {
  const dub = {
    id: '251;' + btoa('lang=en&acont=dubbed-auto'),
    nested: { name: 'English', id: 'en.4', isDefault: true, isAutoDubbed: true },
    captionTracks: [] as ReturnType<typeof caption>[],
  };
  const original = {
    id: '251;' + btoa('lang=ja&acont=original'),
    nested: { name: '日本語', id: 'ja.4', isDefault: false, isAutoDubbed: false },
    captionTracks: [] as ReturnType<typeof caption>[],
  };
  const state = { active: dub, available: [dub, original], video: A };
  const setAudioTrack = vi.fn((raw: typeof dub) => { state.active = raw; return true; });
  const setOption = vi.fn();
  Object.assign(player, {
    getVideoData: () => ({ video_id: state.video }),
    getAudioTrack: () => state.active,
    getAvailableAudioTracks: () => state.available,
    setAudioTrack, setOption,
  });
  return { state, dub, original, setAudioTrack, setOption };
}

beforeEach(() => {
  vi.useFakeTimers();
  navigate(A);
  player = document.createElement('div');
  player.id = 'movie_player';
  const controls = document.createElement('div');
  controls.className = 'ytp-right-controls';
  player.append(controls);
  document.body.replaceChildren(player);
});

afterEach(() => {
  main?.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.fetch = nativeFetch;
  document.body.replaceChildren();
});

describe('v2.4.4 original audio handoff', () => {
  it('waits for config, switches the exact raw object with subtitles off, then yields until SPA hydration', async () => {
    const { state, dub, original, setAudioTrack, setOption } = audio();
    const wire = start();
    await vi.advanceTimersByTimeAsync(100);
    expect(setAudioTrack).not.toHaveBeenCalled();
    config({ youtubeAutoEnable: false });
    expect(setAudioTrack.mock.calls[0][0]).toBe(original);
    state.active = dub;
    config({ youtubeAutoEnable: false });
    await vi.advanceTimersByTimeAsync(2600);
    expect(setAudioTrack).toHaveBeenCalledTimes(1);
    navigate(B);
    expect(setAudioTrack).toHaveBeenCalledTimes(1);
    state.video = B;
    await vi.advanceTimersByTimeAsync(300);
    expect(setAudioTrack).toHaveBeenCalledTimes(2);
    expect(setOption).not.toHaveBeenCalled();
    expect(wire).not.toHaveBeenCalled();
  });

  it('requires explicit dub and unique original, consumes even a rejected switch, and honors opt-out', async () => {
    const { state, dub, original, setAudioTrack } = audio();
    start();
    config({ youtubeAutoEnable: false, lockOriginalAudio: false });
    await vi.advanceTimersByTimeAsync(2600);
    expect(setAudioTrack).not.toHaveBeenCalled();
    const neutral = { ...original, id: '251;unknown', nested: { ...original.nested, isDefault: true } };
    state.active = neutral;
    config({ youtubeAutoEnable: false });
    expect(setAudioTrack).not.toHaveBeenCalled();
    // Start a new video to test late metadata without a manual ID change.
    state.video = B;
    state.active = dub;
    state.available = [dub, neutral];
    navigate(B);
    state.available = [dub, original, { ...original, id: '252;' + btoa('acont=original') }];
    await vi.advanceTimersByTimeAsync(999);
    expect(setAudioTrack).not.toHaveBeenCalled();
    state.available = [dub, original];
    setAudioTrack.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(setAudioTrack).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(3500);
    expect(setAudioTrack).toHaveBeenCalledOnce();
  });

  it.each([false, true])('cedes on a changed opaque ID with identical language metadata (menu before config = %s)', async menu => {
    const { state, dub, original, setAudioTrack } = audio();
    state.available = [];
    start();
    await vi.advanceTimersByTimeAsync(50);
    if (menu) {
      const panel = document.createElement('div');
      panel.className = 'ytp-settings-menu';
      const button = document.createElement('button');
      button.className = 'ytp-menuitem';
      panel.append(button);
      player.append(panel);
      trustedClick(button);
    } else config({ youtubeAutoEnable: false });
    state.active = { ...dub, id: '252;' + btoa('acont=dubbed-auto') };
    state.available = [state.active, original];
    if (menu) config({ youtubeAutoEnable: false });
    await vi.advanceTimersByTimeAsync(3000);
    expect(setAudioTrack).not.toHaveBeenCalled();
  });

  it('retains pre-switch signed URLs behind refreshed ones without touching CC', async () => {
    const { state, dub, original, setAudioTrack, setOption } = audio();
    dub.captionTracks = [caption('ja', signed('ja', 'before'))];
    setAudioTrack.mockImplementation(() => {
      state.available = [];
      state.active = { ...original, captionTracks: [caption('ja', signed('ja', 'after'))] };
      return true;
    });
    const wire = start(async url => url.includes('after') ? new Response('', { status: 403 }) : json({ events: rows('原音') }));
    config({ youtubeAutoEnable: false });
    config();
    await vi.advanceTimersByTimeAsync(50);
    expect(wire.mock.calls.map(([url]) => url)).toEqual([signed('ja', 'after'), signed('ja', 'before')]);
    expect(setOption).not.toHaveBeenCalled();
  });

  it.each([false, true])('ignores unconfirmed audio metadata without retrying (accepted = %s)', async accepted => {
    const { state, original, setAudioTrack } = audio();
    setAudioTrack.mockImplementation(() => {
      state.available = [];
      state.active = {
        ...original, id: accepted ? '252;' + btoa('acont=original') : original.id,
        captionTracks: [caption('ja', signed('ja', 'unconfirmed'))],
      };
      return accepted;
    });
    const wire = start();
    config({ youtubeAutoEnable: false });
    state.active.captionTracks = [];
    config();
    await vi.advanceTimersByTimeAsync(2600);
    expect(setAudioTrack).toHaveBeenCalledOnce();
    expect(wire).not.toHaveBeenCalled();
  });

  it('takes the last hydration probe at 2500 ms and cancels stale probes', async () => {
    const { state, dub, original, setAudioTrack } = audio();
    state.available = [];
    start();
    config({ youtubeAutoEnable: false });
    await vi.advanceTimersByTimeAsync(200);
    state.video = B;
    navigate(B);
    await vi.advanceTimersByTimeAsync(1100);
    state.available = [dub, original];
    await vi.advanceTimersByTimeAsync(1399);
    expect(setAudioTrack).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(setAudioTrack).toHaveBeenCalledOnce();
  });
});

describe('v2.4.4 official track acquisition', () => {
  async function choose(target: ReturnType<typeof caption>) {
    const panel = document.createElement('div');
    panel.className = 'ytp-settings-menu';
    const button = document.createElement('button');
    button.className = 'ytp-menuitem';
    panel.append(button);
    player.append(panel);
    trustedClick(button);
    Object.assign(player, { getOption: () => target });
    await vi.advanceTimersByTimeAsync(350);
  }

  it.each([false, true])('uses the selected official track only after a manual switch (pending = %s)', async pending => {
    const source = caption('ja');
    const target = caption('en');
    tracks(source, target);
    let finish!: (response: Response) => void;
    const wire = start(async url => url === source.url ? json({ events: rows('こんにちは') })
      : new Promise<Response>(resolve => { finish = resolve; }));
    config();
    await vi.advanceTimersByTimeAsync(30);
    if (!pending) finish(json({ events: rows('Hello') }));
    await vi.advanceTimersByTimeAsync(30);
    expect(main.getCapturedTracksSnapshot().map(t => t.trackUrl)).toEqual([source.url]);

    await choose(target);
    if (pending) finish(json({ events: rows('Hello') }));
    await vi.advanceTimersByTimeAsync(50);
    expect(messages().at(-1)).toMatchObject({
      type: 'caption-track-captured', manualSelection: true, trackUrl: target.url, events: rows('Hello'),
    });
    expect(wire.mock.calls.map(([url]) => url)).toEqual([source.url, target.url]);
  });

  it('retains the active PiP cue language when global settings update its position', () => {
    start();
    config();
    const cue = { original: 'こんにちは', translated: 'Hello', sourceLang: 'ja', targetLang: 'en', reversed: false };
    deliverFixture({ source: BRAND.ytBridgeSourceIsolated, type: 'active-cue-update', cue });
    const pip = main.getPipPlayer();
    expect(pip.getCueState()).toMatchObject(cue);
    config({ targetLang: 'zh-CN', position: 'top' });
    expect(pip.getCueState()).toMatchObject({ ...cue, position: 'top' });
  });

  it('hands a native source and official learning line across the real bridge before AI dispatch', async () => {
    tracks(caption('zh-Hans'), caption('en'));
    const wire = start(async url => json({ events: rows(url === signed('en') ? 'Good morning' : '早上好') }));
    const settings = createDefaultMarginConfig();
    settings.targetLang = 'zh-CN';
    settings.subtitles.youtubeAutoEnable = true;
    const translateBatch = vi.fn(async () => { throw new Error('Unexpected translation'); });
    const isolated = createSubtitleIsolatedController({
      loadConfig: async () => settings, subscribeConfig: () => () => {}, translateBatch,
    });
    try {
      await isolated.start();
      await vi.advanceTimersByTimeAsync(1100);
      expect(wire.mock.calls.map(([url]) => url)).toEqual([signed('zh-Hans'), signed('en')]);
      expect(isolated.getCues()[0]).toMatchObject({ text: '早上好', trans: 'Good morning' });
      expect(translateBatch).not.toHaveBeenCalled();
    } finally {
      isolated.destroy();
    }
  });

  it('finds a signed effective target for native-language learning and replays source first without refetch', async () => {
    tracks(caption('ja'), caption('en', timed('en')));
    const wire = start(async url => json({ events: rows(url.includes('lang=en') ? 'Hello' : 'こんにちは') }));
    config({ targetLang: 'ja', secondaryTargetLang: 'en' });
    await vi.advanceTimersByTimeAsync(50);
    expect(wire.mock.calls.map(([url]) => url)).toEqual([signed('ja'), signed('en')]);
    const expected = [
      expect.objectContaining({ type: 'caption-track-captured', trackUrl: signed('ja'), officialTarget: 'en' }),
      expect.objectContaining({ type: 'official-track-result', videoId: A, sourceTrackUrl: signed('ja'),
        targetLang: 'en', events: rows('Hello') }),
    ];
    expect(messages()).toEqual(expected);
    replay();
    expect(messages()).toEqual([...expected, ...expected]);
    expect(wire).toHaveBeenCalledTimes(2);
    expect(main.getCapturedTracksSnapshot().map(t => t.trackUrl)).toEqual([signed('ja')]);
  });

  it.each([200, 429, 500])('closes the pending marker on secondary HTTP %i without panel or retries', async status => {
    tracks(caption('ja'), caption('en'));
    const wire = start(async url => url === signed('ja') ? json({ events: rows('原文') }) : new Response('', { status }));
    config();
    await vi.advanceTimersByTimeAsync(6000);
    replay();
    expect(messages().map(m => m.type)).toEqual(['caption-track-captured', 'official-track-result',
      'caption-track-captured', 'official-track-result']);
    expect(messages()[1].events).toEqual([]);
    expect(wire.mock.calls.map(([url]) => url)).toEqual([signed('ja'), signed('en')]);
    expect(main.getCapturedTracksSnapshot()).toHaveLength(1);
  });

  it('never advertises an unsigned, ASR, or machine-translated secondary', async () => {
    tracks(caption('ja', timed('ja')), caption('en', timed('en')),
      { ...caption('en', timed('en') + '&kind=asr'), vssId: 'a.en' }, caption('en', timed('ja') + '&tlang=en'));
    const wire = start();
    config();
    await vi.advanceTimersByTimeAsync(100);
    expect(wire).toHaveBeenCalledOnce();
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).not.toHaveProperty('officialTarget');
  });

  it('joins a pending native target without promoting it to source', async () => {
    let finish!: (value: Response) => void;
    tracks(caption('ja'), caption('en'));
    const wire = start(async url => url === signed('ja') ? json({ events: rows('原文') })
      : new Promise<Response>(done => { finish = done; }));
    const native = window.fetch(signed('en'));
    config();
    await vi.advanceTimersByTimeAsync(30);
    expect(messages()[0]).toMatchObject({ trackUrl: signed('ja'), officialTarget: 'en' });
    finish(json({ events: rows('Hello') }));
    await native;
    await vi.advanceTimersByTimeAsync(30);
    expect(wire).toHaveBeenCalledTimes(2);
    expect(messages()[1]).toMatchObject({ type: 'official-track-result', events: rows('Hello') });
    expect(main.getCapturedTracksSnapshot().map(t => t.trackUrl)).toEqual([signed('ja')]);
  });

  it('allows the single official request even after all three signed primary attempts', async () => {
    const wire = start(async url => url === signed('ja', 'third') ? json({ events: rows('原文') }) : new Response(''));
    for (const token of ['first', 'second', 'third']) {
      tracks(caption('ja', signed('ja', token)), caption('en'));
      config();
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(wire.mock.calls.map(([url]) => url)).toEqual([
      signed('ja', 'first'), signed('ja', 'second'), signed('ja', 'third'), signed('en'),
    ]);
    expect(messages()[0]).toMatchObject({ trackUrl: signed('ja', 'third'), officialTarget: 'en' });
    expect(messages()[1]).toMatchObject({ type: 'official-track-result', events: [] });
  });

  it.each(['empty', 'timeout', '429', 'native empty'])(
    'lets manual selection retry the exact official URL after %s and still enforces three primaries', async failure => {
      const [ja, en, fr, de] = ['ja', 'en', 'fr', 'de'].map(lang => caption(lang));
      tracks(ja, en, fr, de);
      let first = true;
      let release!: (value: Response) => void;
      const wire = start(async url => {
        if (url === en.url && first) {
          first = false;
          if (failure === 'timeout' || failure === 'native empty') return new Promise<Response>(done => { release = done; });
          return new Response('', { status: failure === '429' ? 429 : 200, headers: { 'Retry-After': '18' } });
        }
        return json({ events: rows(url === en.url ? 'Manual' : '原文') });
      });
      const native = failure === 'native empty' ? window.fetch(en.url) : undefined;
      config();
      await vi.advanceTimersByTimeAsync(40);
      if (native) {
        release(new Response(''));
        await native;
      }
      await vi.advanceTimersByTimeAsync(failure === 'timeout' ? 5100 : 40);
      expect(messages()[1]).toMatchObject({ type: 'official-track-result', events: [] });
      if (failure === '429') {
        await choose(fr);
        expect(wire).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(18_000);
      }
      await choose(en);
      expect(messages().at(-1)).toMatchObject({ trackUrl: en.url, manualSelection: true, events: rows('Manual') });
      await choose(fr);
      await choose(de);
      expect(wire.mock.calls.map(([url]) => url)).toEqual([
        ...(native ? [en.url, ja.url] : [ja.url, en.url]), en.url, fr.url,
      ]);
      expect(messages().at(-1)).toMatchObject({ trackUrl: fr.url, manualSelection: true });
    },
  );

  it.each(['', '&name=other', '&kind=asr', '&track_id=2', '&vssId=.ja.2'])(
    'binds a pending official result only to a refreshed signature of the same source (%s)', async difference => {
      const source = signed('ja', 'old') + '&sig=first&vss_id=.ja';
      const renewed = signed('ja', 'new') + '&sig=second' + (difference.startsWith('&vssId') ? difference : '&vssId=.ja' + difference);
      tracks(caption('ja', source), caption('en'));
      let finish!: (value: Response) => void;
      const wire = start(async url => url.includes('lang=en') ? new Promise<Response>(done => { finish = done; })
        : json({ events: rows('原文') }));
      config();
      await vi.advanceTimersByTimeAsync(30);
      await window.fetch(renewed);
      await vi.advanceTimersByTimeAsync(30);
      expect(messages()[1].trackUrl).toBe(renewed);
      expect(messages()[1].officialTarget).toBe(difference ? undefined : 'en');
      finish(json({ events: rows('Hello') }));
      await vi.advanceTimersByTimeAsync(30);
      expect(messages().filter(m => m.type === 'official-track-result')).toEqual(difference ? [] : [
        expect.objectContaining({ sourceTrackUrl: renewed, targetLang: 'en', events: rows('Hello') }),
      ]);
      expect(wire).toHaveBeenCalledTimes(3);
    },
  );

  it('respects a primary 429 cooldown when a passive source succeeds', async () => {
    tracks(caption('ja'), caption('en'));
    const wire = start(async url => url === signed('ja') ? new Response('', { status: 429 }) : json({ events: rows('原文') }));
    config();
    await vi.advanceTimersByTimeAsync(30);
    await window.fetch(signed('ja', 'native'));
    await vi.advanceTimersByTimeAsync(50);
    expect(messages()[0]).toMatchObject({ trackUrl: signed('ja', 'native') });
    expect(messages()[0]).not.toHaveProperty('officialTarget');
    expect(wire).toHaveBeenCalledTimes(2);
  });

  it('times out a hung official flight without a panel request or late publication', async () => {
    let finish!: (value: Response) => void;
    tracks(caption('ja'), caption('en'));
    const wire = start(async url => url === signed('ja') ? json({ events: rows('原文') })
      : new Promise<Response>(done => { finish = done; }));
    config();
    await vi.advanceTimersByTimeAsync(5100);
    expect(messages()[1]).toMatchObject({ type: 'official-track-result', events: [] });
    finish(json({ events: rows('late') }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(wire).toHaveBeenCalledTimes(2);
    expect(messages()).toHaveLength(2);
  });

  it('skips official work for a provisional get_panel response', async () => {
    const wire = start(async () => json({ panelId: 'PAmodern_transcript_view', contents: [
      { macroMarkersPanelItemViewModel: { panelId: 'PAmodern_transcript_view',
        onTap: { innertubeCommand: { watchEndpoint: { videoId: A, startTimeSeconds: 0 } } },
        item: { timelineItemViewModel: { contentItems: [{ transcriptSegmentViewModel: { simpleText: '原文' } }] } },
      } },
    ] }));
    config();
    tracks(caption('ja'), caption('en'));
    await window.fetch(origin + '/youtubei/v1/get_panel');
    await vi.advanceTimersByTimeAsync(50);
    expect(messages()[0]).toMatchObject({ provisional: true });
    expect(messages()[0]).not.toHaveProperty('officialTarget');
    expect(wire).toHaveBeenCalledOnce();
  });

  it('suppresses late results after SPA navigation even with a pending replay', async () => {
    let resolve!: (value: Response) => void;
    tracks(caption('ja'), caption('en'));
    const wire = start(async url => url === signed('ja') ? json({ events: rows('原文') })
      : new Promise<Response>(done => { resolve = done; }));
    config();
    await vi.advanceTimersByTimeAsync(30);
    replay();
    expect(messages().map(m => m.officialTarget)).toEqual(['en', 'en']);
    navigate(B);
    resolve(json({ events: rows('late') }));
    await vi.advanceTimersByTimeAsync(50);
    expect(wire).toHaveBeenCalledTimes(2);
    expect(messages()).toHaveLength(2);
    expect(main.getCapturedTracksSnapshot()).toHaveLength(0);
  });

  it('keeps a pending result tied to its source and effective target across config changes', async () => {
    let finish!: (value: Response) => void;
    tracks(caption('ja'), caption('en'), caption('fr'));
    const wire = start(async url => url === signed('ja') ? json({ events: rows('原文') })
      : new Promise<Response>(done => { finish = done; }));
    config();
    await vi.advanceTimersByTimeAsync(30);
    config({ targetLang: 'fr' });
    finish(json({ events: rows('Hello') }));
    await vi.advanceTimersByTimeAsync(30);
    expect(messages().map(m => m.officialTarget)).toEqual(['en', undefined]);
    expect(messages().every(m => m.type === 'caption-track-captured')).toBe(true);
    config();
    expect(messages().at(-1)).toMatchObject({ type: 'official-track-result', targetLang: 'en', events: rows('Hello') });
    expect(wire).toHaveBeenCalledTimes(2);
  });
});
