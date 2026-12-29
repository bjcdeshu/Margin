import { BUILTIN_ASSISTANTS } from '@shared/constants';
import type {
  AssistantConfig,
  BatchItemInput,
  BatchItemOutput,
  TranslationScene,
} from '@shared/types';
import {
  cleanPartialStreamingTrans,
  expandAssistantPrompts,
  extractStreamableVisibleText,
  stripThinkingBlocks,
} from './template';
import type {
  CodecEncodeInput,
  CodecStreamParser,
  EncodedPrompt,
  PromptCodec,
} from './types';

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveSeparatorToken(assistant?: AssistantConfig): {
  joinSeparator: string;
  lineSplitRegex: RegExp;
  streamLineSplitRegex: RegExp;
  inlineFallbackRegex: RegExp;
} {
  const joinSeparator =
    assistant?.separator && assistant.separator.length > 0
      ? assistant.separator
      : BUILTIN_ASSISTANTS['builtin-delimiter'].separator;

  const coreToken = joinSeparator.trim() || '%%';
  const escapedCore = escapeRegExp(coreToken);

  return {
    joinSeparator,
    // Primary batch split: delimiter on its own line (`^` or `\r?\n` + zero-width lookahead `(?=\r?\n|$)`)
    // so consecutive empty segments (`译文1\n%%\n%%\n译文3`) and trimmed empty first segments (`%%\n译文2`) stay aligned.
    lineSplitRegex: new RegExp(
      `(?:^|\\r?\\n)[ \\t]*${escapedCore}[ \\t]*(?=\\r?\\n|$)`,
      'g',
    ),
    // Streaming split: require an explicit closing newline `(?=\r?\n)` (never `$`) so an unclosed
    // trailing `\n%%` at a chunk boundary is never prematurely committed as a finished slot.
    streamLineSplitRegex: new RegExp(
      `(?:^|\\r?\\n)[ \\t]*${escapedCore}[ \\t]*(?=\\r?\\n)`,
      'g',
    ),
    // Fallback split: inline ` %% ` when an LLM collapses line breaks around `%%`
    inlineFallbackRegex: new RegExp(`\\s*${escapedCore}\\s*`, 'g'),
  };
}

function stripLeadingDelimiterArtifacts(
  text: string,
  coreToken: string,
): string {
  if (!text) return text;
  let s = text.trimStart();
  while (coreToken && s.startsWith(coreToken)) {
    s = s.slice(coreToken.length).trimStart();
  }
  return s.trimEnd();
}

function stripTrailingDelimiterArtifacts(
  text: string,
  coreToken: string,
  requirePrecedingWhitespace = false,
): string {
  if (!text) return text;
  let s = text.trimEnd();
  while (coreToken && s.endsWith(coreToken)) {
    const prevIdx = s.length - coreToken.length - 1;
    if (requirePrecedingWhitespace && prevIdx >= 0 && !/\s/.test(s[prevIdx])) {
      break;
    }
    s = s.slice(0, -coreToken.length).trimEnd();
  }
  return s.trimStart();
}

function cleanOuterDelimiterArtifacts(
  text: string,
  coreToken: string,
): string {
  return stripTrailingDelimiterArtifacts(
    stripLeadingDelimiterArtifacts(text, coreToken),
    coreToken,
    false,
  );
}

function splitWithRegexLimit(
  input: string,
  re: RegExp,
  limit: number,
): string[] {
  if (limit <= 0 || !input) return [input];
  re.lastIndex = 0;
  const out: string[] = [];
  let lastIdx = 0;
  let splitsDone = 0;
  let m: RegExpExecArray | null;
  while (splitsDone < limit && (m = re.exec(input)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    out.push(input.slice(lastIdx, m.index).trim());
    lastIdx = m.index + m[0].length;
    splitsDone += 1;
  }
  if (splitsDone === 0) return [input];
  out.push(input.slice(lastIdx).trim());
  return out;
}

export function cleanPartialDelimiterTrans(
  rawSegment: string,
  coreToken = '%%',
): string {
  if (!rawSegment) return '';
  const token = coreToken.trim() || '%%';

  let s = stripLeadingDelimiterArtifacts(rawSegment, token);
  s = stripTrailingDelimiterArtifacts(s, token, false);

  // Strip any trailing half-typed prefix of `coreToken` (e.g. trailing `%` when delimiter is `%%`)
  for (let len = token.length - 1; len >= 1; len--) {
    const pfx = token.slice(0, len);
    if (s.endsWith(pfx)) {
      s = s.slice(0, -pfx.length).trimEnd();
      break;
    }
  }

  return cleanPartialStreamingTrans(s);
}

export function splitDelimiterSegments(
  cleanedText: string,
  expectedCount: number,
  assistant?: AssistantConfig,
  allowEmptyFirstSegment = false,
): string[] {
  if (!cleanedText.trim() || expectedCount <= 0) return [];

  const { joinSeparator, lineSplitRegex, inlineFallbackRegex } =
    resolveSeparatorToken(assistant);
  const coreToken = joinSeparator.trim() || '%%';
  const escapedCore = escapeRegExp(coreToken);

  if (expectedCount === 1) {
    return [cleanOuterDelimiterArtifacts(cleanedText, coreToken)];
  }

  const bareDelimOnlyRe = new RegExp(
    `^\\s*${escapedCore}(?:\\s*${escapedCore})*\\s*$`,
  );
  if (!allowEmptyFirstSegment && bareDelimOnlyRe.test(cleanedText)) {
    return [];
  }

  lineSplitRegex.lastIndex = 0;
  let segments = cleanedText.split(lineSplitRegex).map((s) => s.trim());

  // Drop decorative outer empty slots when line splits already exceed `expectedCount`
  // (while preserving legitimate empty first/last slots when `segments.length <= expectedCount`).
  while (segments.length > expectedCount && segments[0] === '') {
    segments.shift();
  }
  while (
    segments.length > expectedCount &&
    segments[segments.length - 1] === ''
  ) {
    segments.pop();
  }

  // Strip outer inline delimiter residue before secondary inline split so `"%% 译文1\n%%\n译文2"`
  // doesn't split `"%% 译文1"` into a phantom leading empty slot on underflow.
  if (!allowEmptyFirstSegment && segments.length > 0 && segments[0] !== '') {
    segments[0] = stripLeadingDelimiterArtifacts(segments[0], coreToken);
  }
  if (segments.length > 0 && segments[segments.length - 1] !== '') {
    segments[segments.length - 1] = stripTrailingDelimiterArtifacts(
      segments[segments.length - 1],
      coreToken,
      true,
    );
  }

  // Two-pass across-segments secondary inline split when `segments.length < expectedCount`:
  // Pass 1 splits strictly on whitespace-bounded ` %% ` across all segments first (so `Discount 50%% off` in segment 0
  // never steals budget from `Second %% Third` in segment 1); Pass 2 falls back to bare `%%` only if slots are still missing.
  if (segments.length < expectedCount) {
    let remainingExtraNeeded = expectedCount - segments.length;
    const spacedInlineRe = new RegExp(
      `\\s+${escapedCore}\\s+|^${escapedCore}\\s+|\\s+${escapedCore}$`,
      'g',
    );
    const afterSpaced: string[] = [];
    for (const seg of segments) {
      if (remainingExtraNeeded > 0 && seg !== '') {
        const subParts = splitWithRegexLimit(
          seg,
          spacedInlineRe,
          remainingExtraNeeded,
        );
        afterSpaced.push(...subParts);
        remainingExtraNeeded -= subParts.length - 1;
      } else {
        afterSpaced.push(seg);
      }
    }
    segments = afterSpaced;

    if (remainingExtraNeeded > 0) {
      const afterBare: string[] = [];
      for (const seg of segments) {
        inlineFallbackRegex.lastIndex = 0;
        if (
          remainingExtraNeeded > 0 &&
          seg !== '' &&
          inlineFallbackRegex.test(seg)
        ) {
          const subParts = splitWithRegexLimit(
            seg,
            inlineFallbackRegex,
            remainingExtraNeeded,
          );
          afterBare.push(...subParts);
          remainingExtraNeeded -= subParts.length - 1;
        } else {
          afterBare.push(seg);
        }
      }
      segments = afterBare;
    }
  }

  while (segments.length > expectedCount && segments[0] === '') {
    segments.shift();
  }
  while (
    segments.length > expectedCount &&
    segments[segments.length - 1] === ''
  ) {
    segments.pop();
  }

  // Count-mismatch recovery: if LLM produced extra `%%` splits (> expectedCount),
  // preserve slots `0..expectedCount-2` and merge overflow into the final slot so zero translated text is dropped.
  if (segments.length > expectedCount) {
    const head = segments.slice(0, expectedCount - 1);
    const tailMerged = segments
      .slice(expectedCount - 1)
      .filter((s) => s.length > 0)
      .join('\n\n');
    segments = [...head, tailMerged];
  }

  if (segments.length > 0 && segments[0] !== '') {
    segments[0] = stripLeadingDelimiterArtifacts(segments[0], coreToken);
  }
  if (segments.length > 0 && segments[segments.length - 1] !== '') {
    segments[segments.length - 1] = stripTrailingDelimiterArtifacts(
      segments[segments.length - 1],
      coreToken,
      true,
    );
  }

  return segments;
}

export class DelimiterPromptCodec implements PromptCodec {
  readonly id = 'delimiter' as const;

  encode(input: CodecEncodeInput): EncodedPrompt {
    const assistant =
      input.assistant ?? BUILTIN_ASSISTANTS['builtin-delimiter'];
    const { joinSeparator } = resolveSeparatorToken(assistant);

    const joinedText = input.items.map((it) => it.text).join(joinSeparator);
    const { systemPrompt, userPrompt } = expandAssistantPrompts({
      assistant,
      scene: input.scene,
      fromLang: input.fromLang,
      toLang: input.toLang,
      items: input.items,
      context: input.context,
      glossary: input.glossary,
      extraVars: {
        text: joinedText,
      },
    });

    return { systemPrompt, userPrompt };
  }

  decode(
    rawOutput: string,
    items: readonly BatchItemInput[],
    options?: {
      scene?: TranslationScene | 'service-test';
      assistant?: AssistantConfig;
    },
  ): BatchItemOutput[] {
    const stripped = stripThinkingBlocks(rawOutput);
    if (!stripped || items.length === 0) return [];

    const allowEmptyFirstSegment = items[0].text.trim() === '';
    // Subtitle slots are positional. A missing/extra delimiter makes every
    // later timestamp ambiguous. Never use prose overflow recovery here.
    const segments = options?.scene === 'subtitle'
      ? stripped.split(resolveSeparatorToken(options.assistant).joinSeparator.trim() || '%%').map((s) => s.trim())
      : splitDelimiterSegments(stripped, items.length, options?.assistant, allowEmptyFirstSegment);
    if (options?.scene === 'subtitle' && segments.length !== items.length) return [];

    const outputs: BatchItemOutput[] = [];
    for (let i = 0; i < Math.min(items.length, segments.length); i++) {
      const seg = segments[i];
      if (seg === undefined) continue;
      // Omit empty segment when source item had non-empty text rather than wiping original text
      if (seg === '' && items[i].text.trim() !== '') {
        continue;
      }
      outputs.push({
        id: items[i].id,
        trans: seg,
      });
    }

    return outputs;
  }

  createStreamParser(
    items: readonly BatchItemInput[],
    options?: {
      scene?: TranslationScene | 'service-test';
      assistant?: AssistantConfig;
    },
  ): CodecStreamParser {
    let buffer = '';
    let nextEmitIndex = 0;
    const finalizedTransById = new Map<number, string>();
    const lastEmittedPartialById = new Map<number, string>();
    const { joinSeparator, streamLineSplitRegex, inlineFallbackRegex } =
      resolveSeparatorToken(options?.assistant);
    const coreToken = joinSeparator.trim() || '%%';
    const escapedCore = escapeRegExp(coreToken);
    const bareLeadingDelimRe = new RegExp(
      `^[ \\t]*${escapedCore}[ \\t]*\\r?\\n`,
    );
    const bareLeadingDelimOnlyRe = new RegExp(
      `^\\s*${escapedCore}(?:\\s*${escapedCore})*\\s*$`,
    );
    const leadingOuterDelimRe = new RegExp(
      `^\\s*${escapedCore}(?:\\s*${escapedCore})*\\s*`,
    );

    return {
      push: (delta: string): BatchItemOutput[] => {
        buffer += delta;
        if (options?.scene === 'subtitle') return []; // Validate the complete batch in finish().
        if (items.length === 0) {
          return [];
        }

        const visible = extractStreamableVisibleText(buffer);
        if (!visible) return [];

        const newlyReady: BatchItemOutput[] = [];

        if (items.length === 1) {
          const inputItem = items[0];
          const cleanedPartial = cleanPartialDelimiterTrans(visible, coreToken);
          const nonWsCount = cleanedPartial.replace(/\s+/g, '').length;
          if (
            nonWsCount >= 2 &&
            lastEmittedPartialById.get(inputItem.id) !== cleanedPartial
          ) {
            lastEmittedPartialById.set(inputItem.id, cleanedPartial);
            newlyReady.push({
              id: inputItem.id,
              trans: cleanedPartial,
              partial: true,
            });
          }
          return newlyReady;
        }

        const firstItemNonEmpty = items[0].text.trim() !== '';
        if (firstItemNonEmpty && bareLeadingDelimOnlyRe.test(visible)) {
          return [];
        }

        // Streaming push commits ONLY unambiguous line-level delimiters (`(?=\r?\n)`).
        // Pure or mixed inline `%%` fallbacks are resolved deterministically in `finish() -> decode()`.
        streamLineSplitRegex.lastIndex = 0;
        const parts = visible.split(streamLineSplitRegex);

        while (parts.length > items.length && parts[0].trim() === '') {
          parts.shift();
        }

        // If `visible` starts with an empty slot (`%%\n` or `\n%%\n`) on a non-empty first item and `parts.length <= items.length`,
        // wait until either `parts.length > items.length` proves it was decorative or `finish() -> decode()` aligns it cleanly.
        if (
          firstItemNonEmpty &&
          parts.length > 1 &&
          parts.length <= items.length &&
          parts[0].trim() === ''
        ) {
          if (
            parts.length === 2 &&
            nextEmitIndex === 0 &&
            bareLeadingDelimRe.test(visible)
          ) {
            const firstInput = items[0];
            let previewRaw = (parts[1] ?? '').replace(leadingOuterDelimRe, '');
            inlineFallbackRegex.lastIndex = 0;
            if (
              !firstInput.text.includes(coreToken) &&
              inlineFallbackRegex.test(previewRaw)
            ) {
              inlineFallbackRegex.lastIndex = 0;
              previewRaw = previewRaw.split(inlineFallbackRegex)[0] ?? '';
            }
            const cleanedPreview = cleanPartialDelimiterTrans(
              previewRaw,
              coreToken,
            );
            if (
              cleanedPreview.replace(/\s+/g, '').length >= 2 &&
              lastEmittedPartialById.get(firstInput.id) !== cleanedPreview
            ) {
              lastEmittedPartialById.set(firstInput.id, cleanedPreview);
              newlyReady.push({
                id: firstInput.id,
                trans: cleanedPreview,
                partial: true,
              });
            }
          }
          return newlyReady;
        }

        // 1. Every segment strictly BEFORE the last segment has already seen its closing `\n%%\n` delimiter!
        const completedCount = Math.min(items.length - 1, parts.length - 1);
        let haltedOnMixedInline = false;
        while (nextEmitIndex < completedCount) {
          const inputItem = items[nextEmitIndex];
          let trans = parts[nextEmitIndex].trim();
          if (
            nextEmitIndex === 0 &&
            trans !== '' &&
            (firstItemNonEmpty || parts.length >= items.length)
          ) {
            trans = stripLeadingDelimiterArtifacts(trans, coreToken);
          }

          // If line splits are fewer than `items.length` and this segment contains an unsplit inline delimiter
          // (e.g. `"译文1 %% 译文2\n%%\n译文3"`), defer finalizing to `finish() -> decode()` to prevent slot shift.
          inlineFallbackRegex.lastIndex = 0;
          if (
            parts.length < items.length &&
            trans !== '' &&
            !inputItem.text.includes(coreToken) &&
            inlineFallbackRegex.test(trans)
          ) {
            haltedOnMixedInline = true;
            break;
          }

          nextEmitIndex++;
          if (trans !== '' || inputItem.text.trim() === '') {
            finalizedTransById.set(inputItem.id, trans);
            newlyReady.push({
              id: inputItem.id,
              trans,
            });
          }
        }

        // 2. Intra-item live token preview (`partial: true`) for the active trailing segment!
        if (!haltedOnMixedInline && nextEmitIndex < items.length) {
          const currentInputItem = items[nextEmitIndex];
          let rawTrailing =
            parts.length > items.length
              ? parts.slice(nextEmitIndex).join('\n\n')
              : (parts[nextEmitIndex] ?? '');
          if (nextEmitIndex === 0 && firstItemNonEmpty) {
            rawTrailing = rawTrailing.replace(leadingOuterDelimRe, '');
          }
          inlineFallbackRegex.lastIndex = 0;
          if (
            parts.length < items.length &&
            !currentInputItem.text.includes(coreToken) &&
            inlineFallbackRegex.test(rawTrailing)
          ) {
            inlineFallbackRegex.lastIndex = 0;
            rawTrailing = rawTrailing.split(inlineFallbackRegex)[0] ?? '';
          }
          const cleanedPartial = cleanPartialDelimiterTrans(
            rawTrailing,
            coreToken,
          );
          const nonWsCount = cleanedPartial.replace(/\s+/g, '').length;
          if (
            nonWsCount >= 2 &&
            lastEmittedPartialById.get(currentInputItem.id) !== cleanedPartial
          ) {
            lastEmittedPartialById.set(currentInputItem.id, cleanedPartial);
            newlyReady.push({
              id: currentInputItem.id,
              trans: cleanedPartial,
              partial: true,
            });
          }
        }

        return newlyReady;
      },

      finish: () => {
        const allItems = this.decode(buffer, items, options);
        const newlyReady = allItems.filter(
          (it) => finalizedTransById.get(it.id) !== it.trans,
        );
        for (const it of newlyReady) {
          finalizedTransById.set(it.id, it.trans);
        }
        nextEmitIndex = items.length;
        return { allItems, newlyReady };
      },
    };
  }
}

export const delimiterPromptCodec = new DelimiterPromptCodec();
