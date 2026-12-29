import { describe, expect, it } from 'vitest';
import { normalizeYoutubeEvents } from '../../src/youtube/timeline';
import {
  estimateTranscriptDurationMs, parseLegacyTranscriptPayload, parseModernTranscriptPayload,
} from '../../src/youtube/transcript';

// ltu6Yk5Hb0Q, PAmodern_transcript_view, panelAnalysis.longest10.
// Keep the transcription errors and ASR spacing intact.
const taxi = 'なんか調べたら、ま、正規のタクシー乗り場から乗ったら、まあ、安全とのこと。なんか安い音が言って声かけてくる卓とかはぼったくりに合う確率あるけど並びましょう。もうなんか東京の場所で普通にタバコ吸っていいのがね、ちょっとイらつくよね。なんかキ者';
const tofu = '結構ボリュームありますね。 魔王豆腐もちろん初めて食べるんですが、味はスパイシーで香しい厚揚げって感じ。一瞬ちょっと臭いこともあります。同じ発酵豆腐の修豆腐とは作り方も金も異なるため全然別物なんだ。そう。中国豆腐界隈でもこちらは食べやすい方ですね。';
const night = 'いっぱい 注文しちゃった。い、銃ではリップ塗らなくていいからいい節約になりそうですね。そろそろ日が落ちてきましたね。せっかくなんで夜景スポットに移動していきましょう。ロープウェイに乗りましょう。なんか並ぶという噂やったけど、あんまり人いなさそう。';

function marker(simpleText: string, timestamp: string) {
  return { macroMarkersPanelItemViewModel: {
    panelId: 'PAmodern_transcript_view',
    item: { timelineItemViewModel: { contentItems: [{ transcriptSegmentViewModel: { simpleText, timestamp } }] } },
  } };
}

function split(text: string, duration?: number) {
  const result = parseModernTranscriptPayload({ contents: [marker(text, '0:00')] }, { videoDurationMs: duration });
  return normalizeYoutubeEvents(result?.events, { transcript: true });
}

describe('v2.4.1 transcript speech spans and subdivision', () => {
  it('allows a long lecture to generate more than 10,000 sub-cues from 2,600 panel rows', () => {
    const text = '明日またこの場所で皆さんに会いたいと思います。'.repeat(4);
    const contents = Array.from({ length: 2600 }, (_, i) => marker(text, Math.floor(i / 3) + ':' + ['00', '20', '40'][i % 3]));
    const parsed = parseModernTranscriptPayload({ contents });
    expect(parsed?.events).toHaveLength(10_400);
    expect(parsed?.transcriptSchemaVersion).toBe(2);
  });

  it.each([
    ['1:55.360', '2:16.360', taxi, 115_360, 21_000],
    ['15:21.480', '15:54.959', tofu, 921_480, 33_479],
    ['25:03.960', '25:33.919', night, 1_503_960, 29_959],
  ] as const)('keeps all of the long paragraph at %s on its bounded timeline', (label, next, text, start, gap) => {
    const parsed = parseModernTranscriptPayload({ contents: [marker(text, label), marker('次の場面', next)] });
    expect(parsed).toMatchObject({ timingMode: 'estimated', provisional: true });
    const cues = normalizeYoutubeEvents(parsed?.events);
    const tail = cues.pop()!;
    expect(tail.tStartMs).toBe(start + gap);
    expect(cues.length).toBeGreaterThanOrEqual(5);
    expect(cues.map(c => c.text).join('').replaceAll(' ', '')).toBe(text.replaceAll(' ', ''));
    let cursor = start;
    for (const cue of cues) {
      expect(cue.text.length).toBeGreaterThanOrEqual(5);
      expect(cue.text.length).toBeLessThanOrEqual(38);
      expect(cue.dDurationMs).toBeGreaterThanOrEqual(800);
      expect(cue.tStartMs).toBe(cursor);
      cursor += cue.dDurationMs;
    }
    if (text === taxi) expect(cursor).toBe(start + gap);
    else {
      expect(cursor - start).toBeGreaterThan(21_000);
      expect(cursor - start).toBeLessThan(25_000);
      expect(cursor).toBeLessThan(tail.tStartMs);
    }
    expect(cues.at(-1)!.tStartMs).toBeGreaterThan(start + 14_000);
  });

  it('clears short speech before B-roll and clips at video end, even within the old 100ms floor', () => {
    const short = estimateTranscriptDurationMs('すごいですね。', 0, 25_000);
    expect(short).toBeGreaterThan(2400);
    expect(short).toBeLessThan(3200);
    expect(estimateTranscriptDurationMs(taxi, 0, 70_000)).toBeGreaterThan(21_000);
    expect(estimateTranscriptDurationMs(taxi, 0, 70_000)).toBeLessThan(25_000);
    expect(estimateTranscriptDurationMs(night, 0, 23_000)).toBe(23_000);
    expect(split(night, 12_345).reduce((ms, c) => ms + c.dDurationMs, 0)).toBe(12_345);
    expect(split('はい', 49)[0].dDurationMs).toBe(49);
    expect(split('はい', 0)).toEqual([]);
    expect(estimateTranscriptDurationMs('終了', 2000, undefined, 1999)).toBe(0);
  });

  it('keeps quote closures, line breaks and clause pauses while coalescing ASR fragments', () => {
    const first = 'へえ。「こんなにおいしいものは初めて食べました！」';
    const second = 'い、今からみんなでホテルに行きます';
    const third = '駅に到着してお土産をたくさん買ったので、';
    const last = 'これから空港に向かいたいと思います。シ';
    const cues = split(first + second + '\n' + third + last);
    expect(cues.map(c => c.text)).toEqual([first, second, third, last]);
    const same = '明日またこの場所で皆さんに会いたいと思います';
    const timed = split(same + '。' + same + '、' + same + ' ' + same);
    expect(timed).toHaveLength(4);
    expect(timed[0].dDurationMs).toBeGreaterThan(timed[1].dDurationMs);
    expect(timed[1].dDurationMs).toBeGreaterThan(timed[2].dDurationMs);
    expect(timed[2].dDurationMs).toBeGreaterThan(timed[3].dDurationMs);
  });

  it('splits unpunctuated ASR on phrase and word spaces, then safe grapheme windows', () => {
    const phrase = '今から空港に向かいます';
    const japanese = Array(12).fill(phrase).join(' ');
    const english = 'We are going for a very long walk through the local parks this morning on the other side of town and will probably come back to this same location later in the day';
    for (const text of [japanese, english]) {
      const cues = split(text);
      expect(cues.length).toBeGreaterThan(1);
      expect(cues.map(c => c.text).join(' ')).toBe(text);
      expect(cues.every(c => c.text.length <= (text === japanese ? 38 : 96))).toBe(true);
    }
    const runOn = '漢か\u3099𠮷'.repeat(45);
    const chunks = split(runOn);
    expect(chunks.map(c => c.text).join('')).toBe(runOn);
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks.every(c => !/^[\u3099\uDC00-\uDFFF]/.test(c.text))).toBe(true);
    expect(estimateTranscriptDurationMs('12 345 678 90', 0)).toBeGreaterThan(estimateTranscriptDurationMs('abc def ghij', 0));
  });

  it('respects explicit legacy ends and avoids flashes on a compressed two-sentence row', () => {
    const parsed = parseLegacyTranscriptPayload({ actions: [
      { transcriptSegmentRenderer: { startMs: '200', endMs: '21000', snippet: { simpleText: night } } },
      { transcriptSegmentRenderer: { startMs: '18000', endMs: '23000', snippet: { simpleText: '次の場面' } } },
    ] }, { videoDurationMs: 20_000 });
    expect(parsed?.timingMode).toBe('explicit');
    const cues = normalizeYoutubeEvents(parsed?.events);
    expect(cues[0].tStartMs).toBe(200);
    expect(cues.at(-2)!.tStartMs + cues.at(-2)!.dDurationMs).toBe(18_000);
    expect(cues.at(-1)!.dDurationMs).toBe(2000);
    expect(split('今日はいいお天気ですね。これから町を歩いてみましょう。', 1200)).toHaveLength(1);
  });
});
