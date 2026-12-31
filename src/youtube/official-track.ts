import type { SubtitleCue } from '@shared/types';
import { isUsableSubtitleTranslation, normalizeSubtitleTargetLang } from './shared';

type Track = {
  languageCode?: string;
  kind?: string;
  vssId?: string;
  vss_id?: string;
  baseUrl?: string;
  url?: string;
  candidateUrls?: readonly string[];
};

function isAsrId(id: string): boolean {
  return /^a\./i.test(id.trim());
}

function isGeneratedTrackUrl(url: string): boolean {
  try {
    const q = new URL(url, 'https://www.youtube.com').searchParams;
    return q.has('tlang') || q.getAll('kind').some(kind => kind.trim().toLowerCase() === 'asr') ||
      q.getAll('vss_id').some(isAsrId) || q.getAll('vssId').some(isAsrId);
  } catch {
    return true;
  }
}

// A non-ASR track is the strongest signal available. YouTube doesn't expose authorship.
export function selectOfficialTrack<T extends Track>(tracks: readonly T[], target: string): T | undefined {
  const wanted = normalizeSubtitleTargetLang(target).toLowerCase();
  if (!wanted) return;
  const exact = target.trim().replace(/_/g, '-').toLowerCase();
  const primary = wanted.split('-')[0];
  let best: T | undefined;
  let bestScore = 0;
  for (const track of tracks) {
    if (track.kind?.trim().toLowerCase() === 'asr' || isAsrId(track.vssId || '') || isAsrId(track.vss_id || '')) continue;
    const raw = (track.languageCode || '').trim().replace(/_/g, '-').toLowerCase();
    const lang = normalizeSubtitleTargetLang(raw).toLowerCase();
    if (!lang || lang.split('-')[0] !== primary || (primary === 'zh' && (raw === 'zh' || lang !== wanted))) continue;
    const urls = [track.url, track.baseUrl, ...(track.candidateUrls || [])].filter((url): url is string => !!url?.trim());
    if (!urls.length || urls.some(isGeneratedTrackUrl)) continue;
    const score = raw === exact ? 3 : lang === wanted ? 2 : 1;
    if (score > bestScore) { best = track; bestScore = score; }
  }
  return best;
}

// Input is normalized in timeline order. Resolve split/merged sentences before
// language validation so a rejected echo can't shift its neighbours.
export function alignOfficialTrack(
  source: readonly SubtitleCue[],
  target: readonly SubtitleCue[],
  targetLang: string,
): SubtitleCue[] | null {
  if (!source.length || !target.length) return null;
  const hits = new Int32Array(source.length).fill(-1);
  const owners = new Uint32Array(target.length);
  let comparisons = 0;
  // Visit each overlapping pair once, from the earlier start. A later fragment
  // beyond 750 ms can invalidate a match in either direction, but never earn one.
  let i = 0, j = 0;
  while (i < source.length && j < target.length) {
    const sourceFirst = source[i].tStartMs <= target[j].tStartMs;
    const a = sourceFirst ? source[i] : target[j];
    const end = a.tStartMs + a.dDurationMs;
    const later = sourceFirst ? target : source;
    for (let k = sourceFirst ? j : i; k < later.length && later[k].tStartMs < end; k++) {
      // Bound pathological same-timestamp input from the page bridge.
      if (++comparisons > 16 * (source.length + target.length)) return null;
      const b = later[k];
      const overlap = Math.min(end - b.tStartMs, b.dDurationMs);
      if (overlap <= 0) continue;
      const union = a.dDurationMs + b.dDurationMs - overlap;
      if (overlap / union < 0.45 && overlap / Math.min(a.dDurationMs, b.dDurationMs) < 0.65) continue;
      const src = sourceFirst ? i : k;
      const dst = sourceFirst ? k : j;
      hits[src] = hits[src] === -1 && b.tStartMs - a.tStartMs <= 750 ? dst : -2;
      owners[dst]++;
    }
    if (sourceFirst) i++;
    else j++;
  }
  let last = -1, matched = 0, covered = 0, duration = 0;
  const result = source.map((cue, index) => {
    duration += cue.dDurationMs;
    const hit = hits[index];
    if (hit <= last || owners[hit] !== 1 || !isUsableSubtitleTranslation(cue.text, target[hit].text, targetLang)) {
      return { ...cue };
    }
    last = hit;
    matched++;
    covered += cue.dDurationMs;
    return { ...cue, trans: cue.trans || target[hit].text };
  });
  return duration > 0 && matched >= source.length * 0.75 && covered >= duration * 0.75 ? result : null;
}
