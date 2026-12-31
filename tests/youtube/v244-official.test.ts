import { describe, expect, it } from 'vitest';
import type { SubtitleCue } from '@shared/types';
import { alignOfficialTrack, selectOfficialTrack } from '../../src/youtube/official-track';

const url = '/api/timedtext?v=video';
const track = (languageCode: string) => ({ languageCode, baseUrl: url });

describe('official subtitle track selection', () => {
  it('prefers exact tags over canonical aliases and keeps the first equal fallback', () => {
    const alias = track('ja');
    const exact = track('ja-JP');
    expect(selectOfficialTrack([alias, exact], 'JA_jp')).toBe(exact);
    expect(selectOfficialTrack([track('ja-US'), alias], 'ja-JP')).toBe(alias);
    const first = track('en-GB');
    expect(selectOfficialTrack([first, track('en-AU')], 'en-US')).toBe(first);
    expect(selectOfficialTrack([first], 'auto')).toBeUndefined();
    expect(selectOfficialTrack([first], 'fr')).toBeUndefined();
  });

  it('requires an explicit matching Chinese variant, including script and region aliases', () => {
    const simplified = track('ZH_Hans_SG');
    const traditional = track('zh-Hant-HK');
    const tracks = [track('zh'), simplified, traditional];
    expect(selectOfficialTrack(tracks, 'zh-TW')).toBe(traditional);
    expect(selectOfficialTrack(tracks, 'zh-CN')).toBe(simplified);
    expect(selectOfficialTrack([track('zh'), track('zh-HK')], 'zh-Hans')).toBeUndefined();
    expect(selectOfficialTrack([track('zh'), track('zh-SG')], 'zh-Hant')).toBeUndefined();
  });

  it('rejects ASR and translated candidates across metadata and every URL', () => {
    const en = track('en');
    const excluded = [
      { ...en, kind: 'ASR' },
      { ...en, vssId: 'a.en' },
      { ...en, vssId: '.en', vss_id: 'A.en' },
      { ...en, url: url + '&tlang=' },
      { ...en, baseUrl: url + '&kind=cc&kind=ASR' },
      { ...en, candidateUrls: [url, url + '&vss_id=.en&vss_id=a.en'] },
      { ...en, candidateUrls: [url + '&vssId=A.en'] },
      { ...en, candidateUrls: [url, url + '&tlang=en'] },
      { ...en, url: 'http://[' },
      { languageCode: 'en' },
    ];
    const fallback = { languageCode: 'en-US', candidateUrls: [url] };
    expect(selectOfficialTrack(excluded, 'en')).toBeUndefined();
    expect(selectOfficialTrack([...excluded, fallback], 'en')).toBe(fallback);
  });
});

const cue = (tStartMs: number, dDurationMs = 1000, text = 'Hello'): SubtitleCue =>
  ({ tStartMs, dDurationMs, text });
const translated = (start: number, duration = 1000) => cue(start, duration, '你好');
const align = (source: SubtitleCue[], target: SubtitleCue[]) => alignOfficialTrack(source, target, 'zh-CN');

describe('official subtitle alignment', () => {
  it.each([750, -750, 751, -751])('applies the inclusive start window at %i ms', delta => {
    const result = align([cue(1000, 3000)], [translated(1000 + delta, 3000)]);
    if (Math.abs(delta) <= 750) expect(result?.[0].trans).toBe('你好');
    else expect(result).toBeNull();
  });

  it('accepts exactly 0.45 IoU even with less than 65% short overlap', () => {
    // 900 / 2000 union, 900 / 1450 shorter cue.
    expect(align([cue(0, 1450)], [translated(550, 1450)])?.[0].trans).toBe('你好');
    expect(align([cue(0, 1450)], [translated(551, 1450)])).toBeNull();
  });

  it('accepts exactly 65% of the shorter cue even with low IoU', () => {
    expect(align([cue(0)], [translated(350, 2000)])?.[0].trans).toBe('你好');
    expect(align([cue(0)], [translated(351, 2000)])).toBeNull();
    expect(align([cue(350, 2000)], [translated(0)])?.[0].trans).toBe('你好');
  });

  it('requires 75% of both source count and source duration, inclusive', () => {
    const source = [cue(0), cue(1000), cue(2000)];
    const target = [translated(0), translated(1000), translated(2000)];
    expect(align([...source, cue(3000)], target)?.map(c => c.trans))
      .toEqual(['你好', '你好', '你好', undefined]);
    expect(align([...source, cue(3000, 1001)], target)).toBeNull();
    expect(align([...source, cue(3000, 100), cue(3100, 100)], target)).toBeNull();
    expect(align([], target)).toBeNull();
    expect(align(source, [])).toBeNull();
  });

  it.each([500, 2000])('rejects one-to-many splits at %i ms before filtering echoes', split => {
    const source = [cue(0, split * 2)];
    const target = [translated(0, split), cue(split, split, 'Hello!')];
    expect(align(source, target)).toBeNull();
    expect(align(source, [target[0], translated(split, split)])).toBeNull();
  });

  it.each([500, 2000])('leaves both sources of a merge at %i ms unmatched', split => {
    // Six independent matches keep the track usable at exactly 75% coverage.
    const source = Array.from({ length: 8 }, (_, i) => cue(i * split, split));
    const target = [translated(0, split * 2), ...source.slice(2).map(c => translated(c.tStartMs, split))];
    expect(align(source, target)?.map(c => c.trans))
      .toEqual([undefined, undefined, '你好', '你好', '你好', '你好', '你好', '你好']);
  });

  it('ignores weak overlaps outside the start window and preserves completed translations', () => {
    const source = [{ ...cue(0, 3000), wWinId: 4, trans: '已有译文' }, cue(3000)];
    const result = align(source, [translated(0, 2800), cue(2900, 1100, '再见')]);
    expect(result).toEqual([source[0], { ...source[1], trans: '再见' }]);
    expect(result?.[0]).not.toBe(source[0]);
    expect(source[1].trans).toBeUndefined();
  });

  it('counts only validated translations and leaves an echo gap without shifting neighbours', () => {
    const source = [cue(0), cue(1000), cue(2000), cue(3000)];
    const target = [translated(0), cue(1000, 1000, 'Hello！'), cue(2000, 1000, '继续'), translated(3000)];
    expect(align(source, target)?.map(c => c.trans)).toEqual(['你好', undefined, '继续', '你好']);
    expect(align(source.slice(0, 3), target)).toBeNull();
  });

  it('bounds comparisons for dense, long overlaps even beyond the start window', () => {
    let reads = 0;
    const source = Array.from({ length: 256 }, () => cue(0, 10_000));
    const target = Array.from({ length: 256 }, () => ({
      ...translated(2000),
      get dDurationMs() { reads++; return 1000; },
    }));
    expect(align(source, target)).toBeNull();
    expect(reads).toBeLessThanOrEqual(16 * (source.length + target.length) * 3);
  });
});
