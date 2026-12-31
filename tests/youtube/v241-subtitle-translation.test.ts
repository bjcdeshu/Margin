import { describe, expect, it, vi } from 'vitest';
import { createDefaultMarginConfig } from '@shared/constants';
import type { TranslateBatchRequest } from '@shared/types';
import { handleTranslateBatch, TranslationLruCache } from '../../src/background';
import { delimiterPromptCodec } from '../../src/core/prompts';
import { ProviderExecutionPool } from '../../src/core/providers';
import { SubtitleBatchScheduler } from '../../src/youtube/batching';
import { isUsableSubtitleTranslation, normalizeActiveCueState } from '../../src/youtube/shared';

const source = 'そしてシャワー 大利石ですね。';
const rewrite = 'そしてシャワーは大理石ですね。'; // live v2.4.0, 377560ms
const correct = '淋浴间也是大理石的。';
const cue = (text: string, tStartMs = 0) => ({ text, tStartMs, dDurationMs: 2000 });

function mockRouter(outputs: string[]) {
  const config = createDefaultMarginConfig();
  config.providers.mock = {
    ...config.providers['google-free'], id: 'mock', preset: 'openai', protocol: 'openai-chat',
    baseUrl: 'https://example.invalid/v1', assistantId: 'builtin-delimiter', model: 'test',
    rateLimitRps: 100, apiKeys: ['test'],
  };
  config.routing.subtitle = 'mock';
  const cache = new TranslationLruCache();
  const pool = new ProviderExecutionPool();
  const ready = vi.fn();
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
    choices: [{ message: { content: outputs.shift() }, finish_reason: 'stop' }],
  }), { headers: { 'content-type': 'application/json' } }));
  const translateBatch = vi.fn((req: TranslateBatchRequest) =>
    handleTranslateBatch(req, config, { fetchImpl, pool, translationCache: cache, retryBaseDelayMs: 0 },
      { stream: false, onItemReady: ready }));
  return { cache, ready, fetchImpl, translateBatch };
}

describe('v2.4.1 subtitle output validation', () => {
  it.each(['zh-CN', 'zh-TW', 'zh-Hans', 'ZH_hant'])('blocks kana and Han echoes on %s without blocking Chinese', targetLang => {
    for (const [original, translated] of [
      [source, rewrite], ['最高', '最高！'], ['中国一人旅', '中国 一人旅。'], ['重慶到着', '重慶到着'],
      ['どうも', 'ﾄﾞｳﾓ'], ['はい', '<b>はい</b>'], ['シャワー', 'シャワー'],
      ['東京のシャワー', '東京シャワー'], ['すごい', 'すごいですね'], ['そう', 'そうですね'],
      ['Hello', 'Hello！'], ['東京', '東京の街'], ['好き', '最爱 の 设计'], ['好き', '最爱の字の设计'],
      ['旅行', '去了ドン・キホーテ'], ['旅行', '这是アニメです周边'], ['旅行', '这是のアニメ周边'],
      ['旅行', '一二三四五六七' + 'ア'.repeat(13)], // exactly 65%
    ]) {
      expect(isUsableSubtitleTranslation(original, translated, targetLang)).toBe(false);
      expect(normalizeActiveCueState({ original, translated, targetLang }).translated).toBe('');
    }
    expect(isUsableSubtitleTranslation(source, correct, targetLang)).toBe(true);
    expect(isUsableSubtitleTranslation('重慶到着', '抵達重慶', targetLang)).toBe(true);
    expect(isUsableSubtitleTranslation('最高', '太棒了！', targetLang)).toBe(true);
    expect(isUsableSubtitleTranslation('Hello', '你好，A・B', targetLang)).toBe(true);
    expect(isUsableSubtitleTranslation('シャワー', '淋浴间（シャワー）', targetLang)).toBe(true);
    expect(isUsableSubtitleTranslation('旅行', '一二三四五六七' + 'ア'.repeat(12), targetLang)).toBe(true);
    expect(isUsableSubtitleTranslation('Hello', 'こんにちは', 'ja')).toBe(true);
  });

  it('keeps Chinese translations with embedded names through cache, scheduler and display without retries', async () => {
    const inputs = ['ドン・キホーテに行きました', 'アニメグッズです', '好きな字形です'];
    const translations = ['去了ドン・キホーテ买东西', '这是アニメ周边', '这是我最喜欢的の字形设计'];
    const { translateBatch, fetchImpl } = mockRouter([translations.join('\n%%\n')]);
    const scheduler = new SubtitleBatchScheduler({ translateBatch });
    for (let round = 1; round <= 2; round++) {
      scheduler.loadCues('v', inputs.map((text, i) => cue(text, i * 2000)));
      await scheduler.waitForIdle();
      expect(translateBatch).toHaveBeenCalledTimes(round);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(scheduler.getCues().map(c => normalizeActiveCueState({
        original: c.text, translated: c.trans, targetLang: 'zh-CN',
      }).translated)).toEqual(translations);
    }
  });

  it('keeps cached neighbors visible and defers a seek retry of the poisoned miss until cooldown ends', async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { translateBatch, cache, fetchImpl } = mockRouter([]);
    vi.spyOn(cache, 'getMany').mockImplementationOnce(async keys => {
      cache.set(keys[1], rewrite);
      return new Map([[keys[2], '第三句'], [keys[1], rewrite], [keys[0], '第一句']]);
    });
    fetchImpl.mockImplementation(async () => new Response('rate limited', { status: 429 }));
    const onCuesUpdated = vi.fn();
    const onBatchError = vi.fn();
    const scheduler = new SubtitleBatchScheduler({ translateBatch, onCuesUpdated, onBatchError });
    scheduler.loadCues('v', [cue('一番'), cue(source, 2000), cue('三番', 4000)]);
    await scheduler.waitForIdle();
    expect(translateBatch).toHaveBeenCalledOnce();
    expect(await translateBatch.mock.results[0].value).toMatchObject({
      ok: false, items: [{ id: 1, trans: '第一句' }, { id: 3, trans: '第三句' }],
    });
    expect(onCuesUpdated.mock.calls[0][0]).toEqual([0, 2]);
    expect(onBatchError.mock.calls[0][1]).toEqual([1]);
    expect(scheduler.getCues().map(c => c.trans)).toEqual(['第一句', undefined, '第三句']);
    fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { content: correct }, finish_reason: 'stop' }],
    })));
    scheduler.updatePlayhead(2000, { seek: true });
    await vi.advanceTimersByTimeAsync(89_999);
    expect(translateBatch).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await scheduler.waitForIdle();
    expect(translateBatch.mock.calls[1][0].items.map(i => i.text)).toEqual([source]);
    expect(scheduler.getCues().map(c => c.trans)).toEqual(['第一句', correct, '第三句']);
  });

  it.each([
    ['', ['I bought an アニメ shirt', 'Leaving soon'], 'auto'],
    ['', ['こんにちは', ...Array(5).fill('English')], 'auto'],
    ['', ['こんにちは', ...Array(4).fill('English'), '   '], 'ja'],
    ['', ['こんにちは', 'ホテル', 'アニメ', ...Array(17).fill('English')], 'ja'],
    ['en-US', ['こんにちは', 'ホテル'], 'auto'],
    ['ja-JP', ['最高', '中国一人旅'], 'ja'],
  ] as const)('uses track evidence before overriding auto for hint "%s" and %j', async (hint, texts, expected) => {
    const requests: TranslateBatchRequest[] = [];
    const scheduler = new SubtitleBatchScheduler({ translateBatch: async req => {
      requests.push(req);
      return { ok: true, requestId: req.requestId, providerId: 'mock', model: 'mock',
        items: req.items.map(({ id }) => ({ id, trans: '翻译' })), diagnostic: {} as never };
    } });
    scheduler.loadCues('v', texts.map((text, i) => cue(text, i * 2000)), 0, hint);
    await scheduler.waitForIdle();
    expect(new Set(requests.map(r => r.fromLang))).toEqual(new Set([expected]));
  });

  it('retires sanitized-empty slots without empty requests or blocking the next lookahead', async () => {
    const { translateBatch } = mockRouter(['今天', '明天']);
    const scheduler = new SubtitleBatchScheduler({ translateBatch });
    scheduler.configure({ maxBatchCount: 1 });
    scheduler.loadCues('v', [cue('&amp;nbsp;'), cue('<br>', 2000), cue('Today', 4000),
      cue('&nbsp;', 80_000), cue('Tomorrow', 84_000)]);
    await scheduler.waitForIdle();
    scheduler.updatePlayhead(0, { seek: true });
    await scheduler.waitForIdle();
    expect(translateBatch.mock.calls.map(([r]) => r.items.map(i => i.text))).toEqual([['Today'], ['Tomorrow']]);
    expect(scheduler.getCues().map(c => c.trans)).toEqual([undefined, undefined, '今天', undefined, '明天']);
  });

  it('validates all delimiter slots before committing any, keeping empty middle positions', () => {
    const inputs = [source, '最高', '重慶到着'].map((text, i) => ({ id: 7 + i, text }));
    for (const malformed of ['第一句\n%%\n第三句', '一 %% 二 %% 三 %% 四']) {
      const parser = delimiterPromptCodec.createStreamParser(inputs, { scene: 'subtitle' });
      expect(parser.push(malformed)).toEqual([]);
      expect(parser.finish().allItems).toEqual([]);
    }
    expect(delimiterPromptCodec.decode('第一句\n%%\n%%\n第三句', inputs, { scene: 'subtitle' }))
      .toEqual([{ id: 7, trans: '第一句' }, { id: 9, trans: '第三句' }]);
  });

  it('rejects stale IndexedDB/L1 echoes and never fans out or persists a fresh rewrite, then caches the repair', async () => {
    const { cache, fetchImpl, ready, translateBatch } = mockRouter([rewrite + '\n%%\n太棒了', correct]);
    const persist = vi.spyOn(cache, 'setMany');
    vi.spyOn(cache, 'getMany').mockImplementationOnce(async keys => {
      cache.set(keys[0], rewrite);
      return new Map([[keys[0], rewrite]]);
    });
    const scheduler = new SubtitleBatchScheduler({ translateBatch });
    const cues = [cue(source), cue('最高', 2000)];
    scheduler.loadCues('ltu6Yk5Hb0Q', cues);
    await scheduler.waitForIdle();
    expect(translateBatch.mock.calls.map(([req]) => req.items.map(i => i.text))).toEqual([[source, '最高'], [source]]);
    expect(translateBatch.mock.calls[0][0].fromLang).toBe('ja');
    expect(translateBatch.mock.calls[0][0].context?.styleGuide).toContain('Kanji');
    expect(ready.mock.calls.map(([item]) => item.trans)).toEqual(['太棒了', correct]);
    expect(persist.mock.calls.flatMap(([batch]) => batch.map(item => item.value))).toEqual(['太棒了', correct]);
    expect(scheduler.getCues().map(c => c.trans)).toEqual([correct, '太棒了']);
    scheduler.loadCues('ltu6Yk5Hb0Q', cues);
    await scheduler.waitForIdle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(scheduler.getCues().map(c => c.trans)).toEqual([correct, '太棒了']);
  });

  it('recovers malformed batches one slot at a time without assigning a shifted translation', async () => {
    const { translateBatch } = mockRouter(['错位答案', '抵达重庆', '独自游中国']);
    const scheduler = new SubtitleBatchScheduler({ translateBatch, maxImmediateConcurrency: 1 });
    scheduler.loadCues('v', [cue('重慶到着'), cue('中国一人旅', 2000)], 0, 'ja');
    await scheduler.waitForIdle();
    expect(translateBatch.mock.calls.map(([req]) => [req.fromLang, req.items.length]))
      .toEqual([['ja', 2], ['ja', 1], ['ja', 1]]);
    expect(scheduler.getCues().map(c => c.trans)).toEqual(['抵达重庆', '独自游中国']);
  });

  it('bounds repeated failures and leaves the translation blank, including preloaded and appended cues', async () => {
    const requests: TranslateBatchRequest[] = [];
    const scheduler = new SubtitleBatchScheduler({ maxCueRetries: 1, translateBatch: async req => {
      requests.push(req);
      return { ok: true, requestId: req.requestId, providerId: 'mock', model: 'mock',
        items: req.items.map(({ id }) => ({ id, trans: rewrite })), diagnostic: {} as never };
    } });
    scheduler.configure({ toLang: 'zh-TW' });
    scheduler.loadCues('v', [{ ...cue(source), trans: rewrite }]);
    await scheduler.waitForIdle();
    scheduler.updatePlayhead(0, { seek: true });
    await scheduler.waitForIdle();
    expect(requests).toHaveLength(2);
    scheduler.appendCues([{ ...cue('最高', 2000), trans: '最高！' }]);
    await scheduler.waitForIdle();
    expect(requests).toHaveLength(4);
    expect(scheduler.getCues().map(c => c.trans)).toEqual([undefined, undefined]);
    scheduler.configure({ toLang: 'ja', fromLang: 'en' });
    await scheduler.waitForIdle();
    expect(requests.at(-1)!.fromLang).toBe('en');
    expect(scheduler.getCues()[0].trans).toBe(rewrite);
  });
});
