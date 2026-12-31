import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLearningPlan } from '../../src/youtube/learning-plan';
import { PIP_NOTICE_HOST_ID, YoutubePipPlayer } from '../../src/youtube/pip-player';
import {
  applyNativeThemeVariablesToElement,
  DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME,
  isUsableSubtitleTranslation,
  normalizeActiveCueState,
  resolveRenderedCueLines,
  resolveSlotLanguages,
} from '../../src/youtube/shared';

describe('YouTube learning direction and presentation', () => {
  it.each([
    ['a.zh-Hant.1', 'zh-CN', 'zh-TW', 'en', true],
    ['zh_CN', 'zh-TW', 'ja', 'ja', true],
    ['en-US', 'en', 'ko', 'ko', true],
    ['en', 'en-US', 'en', 'zh-CN', true],
    ['en', 'en', 'unknown', 'zh-CN', true],
    ['ja-JP', 'ja', 'auto', 'en', true],
    ['ja', 'ja', 'invalid!', 'en', true],
    ['ja', 'zh-TW', 'en', 'zh-TW', false],
    ['auto', 'en', 'ja', 'en', false],
    ['und', 'auto', 'en', 'auto', false],
  ] as const)('resolves %s → %s with secondary %s', (source, native, secondaryTargetLang, effectiveTarget, reversed) => {
    expect(resolveLearningPlan(source, native, { secondaryTargetLang })).toEqual({ effectiveTarget, reversed });
  });

  it('defaults to learning English and respects a disabled learning preference', () => {
    expect(resolveLearningPlan('zh', 'zh-CN', {})).toEqual({ effectiveTarget: 'en', reversed: true });
    expect(resolveLearningPlan('zh', 'zh-CN', { nativeVideoLearning: false }))
      .toEqual({ effectiveTarget: 'zh-CN', reversed: false });
  });

  it.each([
    ['zh-Hant', 'zh-TW', '你好', 'Hello', 'en'],
    ['en-US', 'en-US', 'Hello', 'こんにちは', 'ja'],
    ['ja-JP', 'ja', 'こんにちは', '你好', 'zh-CN'],
  ])('filters by source and target before assigning slots for %s', (raw, sourceLang, original, translated, targetLang) => {
    for (const reversed of [false, true]) {
      for (const mode of ['bilingual', 'source-only', 'target-only'] as const) {
        const cue = normalizeActiveCueState({ sourceLang: raw, targetLang, reversed, original, translated, mode });
        expect(cue).toMatchObject({ sourceLang, targetLang, reversed, original, translated });
        expect(resolveSlotLanguages(cue)).toEqual(reversed
          ? { upper: targetLang, lower: sourceLang }
          : { upper: sourceLang, lower: targetLang });
        const source = mode === 'target-only' ? '' : original;
        const target = mode === 'source-only' ? '' : translated;
        expect(resolveRenderedCueLines(cue)).toEqual(reversed
          ? { originalLine: target, translatedLine: source }
          : { originalLine: source, translatedLine: target });
      }
    }
  });
});

describe('subtitle translation validation', () => {
  it.each([
    ['今天天气真好', '今天 天气真好！', 'ja'],
    ['今天天气真好', '今天的天气很不错。', 'en-US'],
    ['今天天气真好', 'Today the weather is 很不错的天气', 'en'],
    ['How are you?', '<i>ＨＯＷ</i> are YOU！', 'fr'],
    ['こんにちは', 'こ んにちは。', 'en'],
  ])('rejects %s → %s for %s', (original, translated, targetLang) => {
    expect(isUsableSubtitleTranslation(original, translated, targetLang)).toBe(false);
    expect(normalizeActiveCueState({ original, translated, targetLang }).translated).toBe('');
  });

  it.each(['1,234.50', '2026', '(2026)', 'OK!', 'OpenAI', 'New York', '“New York!”', 'NASA', 'https://example.org/视频', '…?!'])(
    'accepts unchanged %s as a legitimate non-Chinese result', value => {
      expect(isUsableSubtitleTranslation(value, value, 'en')).toBe(true);
      expect(isUsableSubtitleTranslation(value, value, 'ja')).toBe(true);
    },
  );

  it('keeps English with a quoted name and Japanese with Han characters', () => {
    expect(isUsableSubtitleTranslation('我在北京', 'I am in 北京.', 'en')).toBe(true);
    expect(isUsableSubtitleTranslation('我在北京大学学习。', 'I study at 北京大学.', 'en')).toBe(true);
    expect(isUsableSubtitleTranslation('我在北京', '北京にいます。', 'ja')).toBe(true);
    expect(isUsableSubtitleTranslation('今天下雨了', '오늘은 비가 온다.', 'ko')).toBe(true);
  });

  it.each(['en', 'fr'])('rejects rewritten CJK prose and normalized echoes for %s', target => {
    for (const text of ['今天下雨啦', '今 天 下 雨 了！', '今天下雨啦 OK']) {
      expect(isUsableSubtitleTranslation('今天下雨了', text, target)).toBe(false);
    }
    expect(isUsableSubtitleTranslation('今日は雨です', '今日は雨だよ。', target)).toBe(false);
    expect(isUsableSubtitleTranslation('今天下雨了', 'Il pleut à 北京大学.', target)).toBe(true);
    expect(isUsableSubtitleTranslation('How are you?', '(ＨＯＷ are YOU!)', target)).toBe(false);
    const link = '(https://x.co/这是一条很长很长的测试链接)';
    expect(isUsableSubtitleTranslation(link, link, target)).toBe(true);
  });

  it('shows invariant translations exactly once, including in target-only mode', () => {
    const cue = normalizeActiveCueState({
      original: 'OpenAI', translated: 'OpenAI', targetLang: 'en', sourceLang: 'zh-CN', reversed: true,
    });
    expect(resolveRenderedCueLines(cue)).toEqual({ originalLine: '', translatedLine: 'OpenAI' });
    expect(resolveRenderedCueLines({ ...cue, mode: 'target-only' }))
      .toEqual({ originalLine: 'OpenAI', translatedLine: '' });
  });
});

function pipWindow() {
  return {
    document: document.implementation.createHTMLDocument('pip'),
    closed: false,
    close: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as Window;
}

function fixture() {
  const video = document.createElement('video');
  document.body.append(video);
  const win = pipWindow();
  const requestWindow = vi.fn<() => Promise<Window>>().mockResolvedValue(win);
  const host = { location: { href: 'https://www.youtube.com/watch?v=first' }, documentPictureInPicture: { requestWindow } };
  const onActiveChange = vi.fn();
  const player = new YoutubePipPlayer({ hostWindow: host as unknown as Window, onActiveChange, findVideo: () => document.querySelector('video') });
  return { video, host, win, requestWindow, onActiveChange, player };
}

function pendingWindow<T = Window>() {
  let resolve!: (win: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { resolve, reject, promise };
}

function nativeFixture() {
  const doc = document.implementation.createHTMLDocument('native');
  const video = doc.createElement('video');
  doc.body.append(video);
  const host = { location: { href: 'https://www.youtube.com/watch?v=first' } };
  const exit = vi.fn(async () => {});
  Object.defineProperties(doc, {
    pictureInPictureElement: { value: video, writable: true },
    exitPictureInPicture: { value: exit },
  });
  const pending = pendingWindow<PictureInPictureWindow>();
  const request = vi.fn<() => Promise<PictureInPictureWindow>>().mockReturnValueOnce(pending.promise);
  video.requestPictureInPicture = request;
  const listeners = vi.spyOn(video, 'addEventListener');
  const onActiveChange = vi.fn();
  const createPlayer = () => new YoutubePipPlayer({ hostWindow: host as unknown as Window, hostDocument: doc,
    findVideo: () => video, onActiveChange });
  return { player: createPlayer(), createPlayer, host, doc, request, pending, exit, listeners, onActiveChange };
}

describe('native PiP synchronization', () => {
  it.each(['destroy', 'navigate', 'reject', 'other element'])('discards a stale native request after %s', async action => {
    const { player, host, doc, pending, exit, listeners, onActiveChange } = nativeFixture();
    const opening = player.open();
    expect(player.isActive()).toBe(true);
    if (action === 'navigate') host.location.href = 'https://www.youtube.com/watch?v=second';
    else player.destroy();
    if (action === 'other element') Object.assign(doc, { pictureInPictureElement: doc.createElement('video') });
    if (action === 'reject') pending.reject(new Error('cancelled'));
    else pending.resolve({} as PictureInPictureWindow);
    expect(await opening).toBe('error');
    expect(player.isActive()).toBe(false);
    expect(player.getVideoMode()).toBeNull();
    expect(exit).toHaveBeenCalledTimes(action === 'destroy' || action === 'navigate' ? 1 : 0);
    expect(listeners).not.toHaveBeenCalledWith('leavepictureinpicture', expect.anything(), expect.anything());
    expect(onActiveChange).not.toHaveBeenCalled();
    expect(doc.getElementById(PIP_NOTICE_HOST_ID)).toBeNull();
  });

  it('does not exit a replacement controller’s session on the same element', async () => {
    const { player, createPlayer, request, pending, exit, onActiveChange } = nativeFixture();
    const first = player.open();
    player.destroy();
    const replacement = createPlayer();
    request.mockResolvedValueOnce({} as PictureInPictureWindow);
    expect(await replacement.open()).toBe('native-video-pip');
    pending.resolve({} as PictureInPictureWindow);
    expect(await first).toBe('error');
    expect(exit).not.toHaveBeenCalled();
    expect(onActiveChange).toHaveBeenCalledOnce();
    expect(replacement.isActive()).toBe(true);
    replacement.destroy();
  });

  it.each([true, false])('keeps a newer native request on the same element (pending = %s)', async waiting => {
    const { player, pending, request, exit, onActiveChange } = nativeFixture();
    const first = player.open();
    expect(await player.toggle()).toBe('closed');
    const newer = pendingWindow<PictureInPictureWindow>();
    request.mockReturnValueOnce(newer.promise);
    const second = player.open();
    if (!waiting) {
      newer.resolve({} as PictureInPictureWindow);
      await second;
    }
    pending.resolve({} as PictureInPictureWindow);
    expect(await first).toBe('error');
    expect(player.isActive()).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    if (waiting) newer.resolve({} as PictureInPictureWindow);
    expect(await second).toBe('native-video-pip');
    expect(onActiveChange).toHaveBeenCalledOnce();
    expect(player.getVideoMode()).toBe('native');
    player.destroy();
  });
});

describe('Document PiP synchronization', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it('mirrors overlay fonts, directions, language and modes through settings and gap clears', async () => {
    vi.useFakeTimers();
    const { player, win } = fixture();
    const direction = { sourceLang: 'zh-TW', targetLang: 'ja', reversed: true };
    player.updateCue({
      ...direction, original: '早安', translated: 'おはよう',
      nativeTheme: { ...DEFAULT_YOUTUBE_NATIVE_CAPTION_THEME, fontFamilyCss: 'Georgia, "Microsoft YaHei"' },
    });
    expect(await player.open()).toBe('document-pip-moved');
    const upper = win.document.getElementById('margin-pip-original')!;
    const lower = win.document.getElementById('margin-pip-translated')!;
    const container = win.document.getElementById('margin-pip-subtitles')!;
    const overlay = document.createElement('div');
    applyNativeThemeVariablesToElement(overlay, player.getCueState());
    expect([upper.textContent, upper.lang, upper.dir]).toEqual(['おはよう', 'ja', 'ltr']);
    expect([lower.textContent, lower.lang, lower.dir]).toEqual(['早安', 'zh-TW', 'ltr']);
    for (const [key, font] of [
      ['yt-font', 'Meiryo'], ['yt-trans-font', 'PingFang TC'],
      ['sub-orig-font', 'Meiryo'], ['sub-trans-font', 'PingFang TC'],
    ]) {
      const prop = '--margin-' + key + '-family';
      const value = container.style.getPropertyValue(prop);
      expect(value).toBe(overlay.style.getPropertyValue(prop));
      expect(value).toContain(font);
      expect(value).not.toContain('YaHei');
      if (key.startsWith('yt')) expect(value).toContain('Georgia');
    }

    player.updateSettings({
      displayMode: 'source-only', fontSizePercent: 80, position: 'top', stylePreset: 'warm-paper',
      targetLang: 'zh-TW',
    });
    expect(player.getCueState()).toMatchObject(direction);
    expect(player.getCueState().translated).toBe('おはよう');
    expect([upper.hidden, lower.hidden]).toEqual([true, false]);
    player.updateSettings({ displayMode: 'target-only', fontSizePercent: 80, position: 'top' });
    expect([upper.hidden, lower.hidden]).toEqual([false, true]);
    player.updateCue({ original: '下一句' });
    expect(container.hidden).toBe(true);
    expect(player.getCueState().original).toBe('下一句');
    player.updateCue({ original: '下一句', translated: '次の文' });
    expect(upper.textContent).toBe('次の文');
    player.updateCue({ sourceLang: 'ar' });
    expect([lower.lang, lower.dir]).toEqual(['ar', 'rtl']);
    player.updateCue({ reversed: false });
    expect([upper.lang, upper.dir, lower.lang, lower.dir]).toEqual(['ar', 'rtl', 'ja', 'ltr']);
    vi.advanceTimersByTime(125);
    expect(container.hidden).toBe(true);
    expect(player.getCueState()).toMatchObject({ sourceLang: 'ar', targetLang: 'ja', reversed: false });
    player.updateCue({ ...direction, original: '早安', translated: 'おはよう' });
    player.clearCueImmediately();
    expect(player.getCueState()).toMatchObject({ ...direction, original: '', translated: '' });
    await player.close();
  });

  it.each(['close', 'destroy', 'toggle', 'replace', 'navigate'] as const)(
    'discards a pending Document PiP after %s', async action => {
      const { player, video, host, requestWindow, win, onActiveChange } = fixture();
      const pending = pendingWindow();
      requestWindow.mockReturnValueOnce(pending.promise);
      const opening = player.open();
      expect(player.isActive()).toBe(true);
      if (action === 'replace') {
        video.replaceWith(document.createElement('video'));
        player.handleVideoCheck();
      } else if (action === 'navigate') {
        host.location.href = 'https://www.youtube.com/watch?v=second';
      } else {
        await player[action]();
      }
      if (action !== 'navigate') expect(player.isActive()).toBe(false);
      pending.resolve(win);
      expect(await opening).toBe('error');
      expect(win.close).toHaveBeenCalledOnce();
      expect(win.document.body.childElementCount).toBe(0);
      expect(player.isActive()).toBe(false);
      expect(onActiveChange).not.toHaveBeenCalledWith(true, expect.anything());
    },
  );

  it.each(['resolve', 'reject'])('a stale %s cannot retry or tear down a newer window', async result => {
    const { player, win, requestWindow, video } = fixture();
    const pending = pendingWindow();
    requestWindow.mockReturnValueOnce(pending.promise);
    const first = player.open();
    await player.close();
    expect(await player.open()).toBe('document-pip-moved');
    const stale = pipWindow();
    if (result === 'resolve') pending.resolve(stale);
    else pending.reject(new TypeError('unsupported options'));
    expect(await first).toBe('error');
    expect(requestWindow).toHaveBeenCalledTimes(2);
    expect(stale.close).toHaveBeenCalledTimes(result === 'resolve' ? 1 : 0);
    expect(player.isActive()).toBe(true);
    expect(win.document.body.contains(video)).toBe(true);
    await player.close();
    expect(document.body.contains(video)).toBe(true);
  });

  it('cancels a compatibility retry without clearing a newer pending request', async () => {
    const { player, win, requestWindow } = fixture();
    const retry = pendingWindow();
    const newer = pendingWindow();
    requestWindow.mockRejectedValueOnce(new TypeError('unsupported options'))
      .mockReturnValueOnce(retry.promise)
      .mockReturnValueOnce(newer.promise);
    const first = player.open();
    await Promise.resolve();
    expect(requestWindow).toHaveBeenCalledTimes(2);
    await player.close();
    const next = player.open();
    const stale = pipWindow();
    retry.resolve(stale);
    expect(await first).toBe('error');
    expect(stale.close).toHaveBeenCalledOnce();
    expect(player.isActive()).toBe(true);
    newer.resolve(win);
    expect(await next).toBe('document-pip-moved');
    await player.close();
  });
});
