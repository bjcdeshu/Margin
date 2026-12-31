import { normalizeSubtitleLearningSettings } from '@shared/constants';
import type { SubtitleSettings } from '@shared/types';
import { extractPrimaryYoutubeLang, normalizeSubtitleTargetLang, normalizeYoutubeLangTag } from './shared';

export function resolveLearningPlan(
  sourceLang: string,
  targetLang: string,
  settings: Partial<SubtitleSettings>,
): { effectiveTarget: string; reversed: boolean } {
  const source = normalizeSubtitleTargetLang(normalizeYoutubeLangTag(sourceLang));
  const target = normalizeSubtitleTargetLang(targetLang);
  const primary = extractPrimaryYoutubeLang(target);
  if (!primary || extractPrimaryYoutubeLang(source) !== primary) {
    return { effectiveTarget: targetLang, reversed: false };
  }

  const learning = normalizeSubtitleLearningSettings(target, settings);
  return learning.nativeVideoLearning
    ? { effectiveTarget: learning.secondaryTargetLang, reversed: true }
    : { effectiveTarget: targetLang, reversed: false };
}
