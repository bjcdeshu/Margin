import { BUILTIN_ASSISTANTS } from '@shared/constants';
import type {
  AssistantConfig,
  BatchItemInput,
  BatchItemOutput,
  TranslationScene,
} from '@shared/types';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import {
  cleanPartialStreamingTrans,
  expandAssistantPrompts,
  extractStreamableVisibleText,
  formatYamlItemRow,
  stripThinkingBlocks,
} from './template';
import type {
  CodecEncodeInput,
  CodecStreamParser,
  EncodedPrompt,
  PromptCodec,
} from './types';

export { cleanPartialStreamingTrans, formatYamlItemRow };

export function extractCleanYamlPayload(
  rawText: string,
  allowUnclosedTag = false,
  expectYamlTag = false,
): string {
  const stripped = stripThinkingBlocks(rawText);
  if (!stripped) return '';

  // 1. Prefer explicit `<yaml>...</yaml>` wrapper when present
  const closedMatches = Array.from(
    stripped.matchAll(/<yaml\b[^>]*>([\s\S]*?)<\/yaml>/gi),
  );
  let body: string | null =
    closedMatches.length > 0
      ? closedMatches[closedMatches.length - 1][1]
      : null;

  if (body === null) {
    const unclosed = /<yaml\b[^>]*>([\s\S]*)$/i.exec(stripped);
    if (unclosed) {
      body = unclosed[1];
    }
  }

  // 2. If no `<yaml>` tag is present, check for ```yaml ... ``` or ``` ... ``` fences (even when surrounded by prose)
  if (body === null) {
    const closedFence =
      /```(?:yaml|yml)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/i.exec(stripped);
    if (closedFence) {
      return closedFence[1].trim();
    }
    if (allowUnclosedTag) {
      const unclosedFence = /```(?:yaml|yml)?[ \t]*\r?\n([\s\S]*)$/i.exec(
        stripped,
      );
      if (unclosedFence) {
        return unclosedFence[1].trim();
      }
      // During streaming, if the prompt explicitly expects `<yaml>`, wait until `<yaml>` or ```yaml opens
      // so pre-tag reasoning prose never leaks into emittedIds!
      if (expectYamlTag) {
        return '';
      }
    }
    body = stripped;
  }

  body = body.trim();

  // Strip surrounding ```yaml ... ``` or ``` ... ``` markdown code fences inside `<yaml>`
  const innerClosedFence =
    /```(?:yaml|yml)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/i.exec(body);
  if (innerClosedFence) {
    return innerClosedFence[1].trim();
  }
  const fenced = /^```(?:yaml|yml)?[ \t]*\r?\n([\s\S]*?)(?:\r?\n```[ \t]*)?$/i.exec(
    body,
  );
  if (fenced) {
    body = fenced[1].trim();
  }

  return body;
}

interface RawParsedYamlItem {
  id: number;
  trans: string;
  thinking?: string;
}

function unquoteScalarIfWrapped(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        return parsed;
      }
    } catch {
      const inner = trimmed.slice(1, -1);
      // Keep verbatim ONLY when the line starts and ends with two distinct quoted phrases
      // (e.g. `"Hello" world: "ok"`), while unwrapping outer-wrapped scalars that contain
      // unescaped inner quotes (e.g. `"点击 <m0>这里</m0> 阅读 "第 2 部分""` or `"He said "hi" now"`).
      const looksLikeSeparateQuotedPhrases =
        /^[^"]+"(?:[\s,:;.!?)}\]]|$)/.test(inner) &&
        /(?:^|[\s,:;([{\-])"[^"]+$/.test(inner) &&
        (inner.match(/"/g)?.length ?? 0) % 2 === 0;
      if (looksLikeSeparateQuotedPhrases) {
        return trimmed;
      }
      return inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    const inner = trimmed.slice(1, -1);
    if (!/(?<!')'(?!')/.test(inner)) {
      return inner.replace(/''/g, "'");
    }
    const looksLikeSeparateSingleQuotedPhrases =
      /^[^']+'(?:[\s,:;.!?)}\]]|$)/.test(inner) &&
      /(?:^|[\s,:;([{\-])'[^']+$/.test(inner) &&
      (inner.match(/'/g)?.length ?? 0) % 2 === 0;
    if (looksLikeSeparateSingleQuotedPhrases) {
      return trimmed;
    }
    return inner.replace(/''/g, "'");
  }
  return trimmed;
}

function parseDecimalId(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

// YAML permits an indent digit before or after the chomping indicator.
const BLOCK_INDICATOR = /^([|>])(?:[1-9]([-+]?)|([-+]?)[1-9]?)(?:[ \t]+#.*)?$/;

function isYamlScalarBoundaryLine(
  line: string,
  itemIndent: number,
  propIndent: number,
  knownSchemaKeys: ReadonlySet<string>,
): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (
    trimmed === '---' ||
    trimmed === '...' ||
    trimmed.startsWith('```') ||
    /^<\/yaml\b/i.test(trimmed)
  ) {
    return true;
  }

  const bareDashMatch = /^([ \t]*)-\s*$/.exec(line);
  if (bareDashMatch && bareDashMatch[1].length <= propIndent) {
    return true;
  }

  const listMatch = /^([ \t]*)-\s+([A-Za-z_][A-Za-z0-9_-]*)\s*:/.exec(line);
  if (
    listMatch &&
    listMatch[1].length <= propIndent &&
    knownSchemaKeys.has(listMatch[2])
  ) {
    return true;
  }

  const propMatch = /^([ \t]*)([A-Za-z_][A-Za-z0-9_-]*)\s*:/.exec(line);
  if (propMatch && knownSchemaKeys.has(propMatch[2])) {
    const indentLen = propMatch[1].length;
    if (
      (indentLen > itemIndent && indentLen <= propIndent + 2) ||
      (itemIndent === 0 && indentLen === 0)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Tolerant line-by-line `- id:` state-machine parser for `<yaml>` responses.
 * Recovers cleanly when LLMs emit unescaped colons (`:` / `：`), unescaped
 * quotes (`"` / `'`), or unindented multi-line breaks inside `thinking` or `trans`.
 */
export function parseYamlItemsStateMachine(
  yamlText: string,
  transFieldCandidates: readonly string[],
  sourceFieldCandidates: readonly string[],
): RawParsedYamlItem[] {
  if (!yamlText.trim()) return [];

  const knownSchemaKeys = new Set<string>([
    'id',
    'thinking',
    'thought',
    'trans',
    'translation',
    'target',
    'src',
    'source',
    ...transFieldCandidates,
    ...sourceFieldCandidates,
  ]);

  const lines = yamlText.replace(/\r\n?/g, '\n').split('\n');
  const rawRecords: Array<{
    fields: Record<string, string>;
    itemIndent: number;
    propIndent: number;
  }> = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed === '---' || trimmed === '...' || trimmed.startsWith('#')) {
      i++;
      continue;
    }

    const listMatch = /^([ \t]*)-\s+([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(
      line,
    );
    if (listMatch && knownSchemaKeys.has(listMatch[2])) {
      const itemIndent = listMatch[1].length;
      const propIndent = line.indexOf(listMatch[2], itemIndent + 1);
      const key = listMatch[2];
      const rest = listMatch[3];
      const record = {
        fields: {} as Record<string, string>,
        itemIndent,
        propIndent,
      };
      rawRecords.push(record);
      const consumed = readFieldValue(
        lines,
        i,
        itemIndent,
        propIndent,
        rest,
        knownSchemaKeys,
      );
      record.fields[key] = consumed.value;
      i = consumed.nextIndex;
      continue;
    }

    // Bare `-` followed by indented `id: ...` on the next line
    const bareDashMatch = /^([ \t]*)-\s*$/.exec(line);
    if (bareDashMatch) {
      const itemIndent = bareDashMatch[1].length;
      rawRecords.push({
        fields: {},
        itemIndent,
        propIndent: itemIndent + 2,
      });
      i++;
      continue;
    }

    const currentRecord = rawRecords[rawRecords.length - 1];
    if (currentRecord) {
      const propMatch = /^([ \t]+)([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(
        line,
      );
      if (propMatch) {
        const indentLen = propMatch[1].length;
        const key = propMatch[2];
        const rest = propMatch[3];
        if (
          knownSchemaKeys.has(key) &&
          indentLen > currentRecord.itemIndent &&
          indentLen <= currentRecord.propIndent + 2
        ) {
          currentRecord.propIndent = indentLen;
          const consumed = readFieldValue(
            lines,
            i,
            currentRecord.itemIndent,
            indentLen,
            rest,
            knownSchemaKeys,
          );
          currentRecord.fields[key] = consumed.value;
          i = consumed.nextIndex;
          continue;
        }
      }
    }

    // Even outside a recognized list (e.g. a root map missing its dash),
    // a block scalar owns every deeper line. Never scan its prose as rows.
    const colon = line.indexOf(':');
    if (colon > 0 && BLOCK_INDICATOR.test(line.slice(colon + 1).trim())) {
      const hostIndent = /^[ \t]*(?:-[ \t]+)?/.exec(line)![0].length;
      i++;
      while (i < lines.length && (!lines[i].trim() || lines[i].search(/\S/) > hostIndent)) i++;
      continue;
    }
    i++;
  }

  const parsed: RawParsedYamlItem[] = [];
  for (const rec of rawRecords) {
    const idVal = parseDecimalId(rec.fields.id ?? '');
    if (idVal === undefined) continue;

    let transVal: string | undefined;
    for (const candidate of transFieldCandidates) {
      if (rec.fields[candidate] !== undefined) {
        transVal = rec.fields[candidate];
        break;
      }
    }
    if (transVal === undefined) continue;

    const thinkingVal = rec.fields.thinking ?? rec.fields.thought;
    parsed.push({
      id: idVal,
      trans: transVal,
      ...(thinkingVal !== undefined && thinkingVal.trim() !== ''
        ? { thinking: thinkingVal }
        : {}),
    });
  }

  return parsed;
}

function readFieldValue(
  lines: readonly string[],
  startLineIndex: number,
  itemIndent: number,
  propIndent: number,
  restAfterColon: string,
  knownSchemaKeys: ReadonlySet<string>,
): { value: string; nextIndex: number } {
  const trimmedRest = restAfterColon.trim();

  // Block scalar (`|`, `|-`, `|+`, `>`, `>-`, `>+`)
  const blockIndicator = BLOCK_INDICATOR.exec(trimmedRest);
  if (blockIndicator) {
    const style = blockIndicator[1];
    const chomp = blockIndicator[2] ?? blockIndicator[3];
    const blockLines: string[] = [];
    let idx = startLineIndex + 1;
    let contentIndent: number | null = null;

    while (idx < lines.length) {
      const nextLine = lines[idx];
      if (nextLine.trim() === '') {
        blockLines.push('');
        idx++;
        continue;
      }
      const leading = /^([ \t]*)/.exec(nextLine)?.[1].length ?? 0;
      if (leading <= propIndent) {
        break;
      }
      if (contentIndent === null) {
        contentIndent = leading;
      }
      blockLines.push(nextLine.slice(Math.min(contentIndent, leading)));
      idx++;
    }

    // Trim trailing empty lines unless `|+` keep chomping was requested
    if (chomp !== '+') {
      while (
        blockLines.length > 0 &&
        blockLines[blockLines.length - 1] === ''
      ) {
        blockLines.pop();
      }
    }

    let joined: string;
    if (style === '>') {
      // Folded block scalar: single newlines fold to spaces; blank lines become `\n`
      joined = blockLines
        .join('\n')
        .replace(/([^\n])\n([^\n])/g, '$1 $2');
    } else {
      joined = blockLines.join('\n');
    }
    if (chomp === '+' && blockLines.length > 0) {
      joined += '\n';
    }
    return { value: joined, nextIndex: idx };
  }

  // Flow / inline scalar (preserving both deeper-indented folded lines AND unindented multi-line LLM outputs)
  let acc = trimmedRest;
  let pendingBlankLine = false;

  let idx = startLineIndex + 1;
  while (idx < lines.length) {
    const nextLine = lines[idx];
    const nextTrimmed = nextLine.trim();

    if (nextTrimmed === '') {
      let peek = idx + 1;
      while (peek < lines.length && lines[peek].trim() === '') {
        peek++;
      }
      if (
        peek < lines.length &&
        !isYamlScalarBoundaryLine(
          lines[peek],
          itemIndent,
          propIndent,
          knownSchemaKeys,
        )
      ) {
        pendingBlankLine = true;
        idx++;
        continue;
      }
      break;
    }

    if (
      isYamlScalarBoundaryLine(nextLine, itemIndent, propIndent, knownSchemaKeys)
    ) {
      break;
    }

    const leading = /^([ \t]*)/.exec(nextLine)?.[1].length ?? 0;
    if (acc === '') {
      acc = nextTrimmed;
    } else if (pendingBlankLine) {
      acc += `\n\n${nextTrimmed}`;
    } else if (leading <= propIndent) {
      // LLM emitted an unindented or property-level line break inside a scalar: preserve `\n`!
      acc += `\n${nextTrimmed}`;
    } else {
      acc += ` ${nextTrimmed}`;
    }
    pendingBlankLine = false;
    idx++;
  }

  if (acc === '') {
    return { value: '', nextIndex: idx };
  }

  return { value: unquoteScalarIfWrapped(acc), nextIndex: idx };
}

// A hashtag in an unquoted translation is text. Restore just the inline
// comment span, leaving quoted values, block scalars and other fields alone.
function translationScalar(node: unknown, text: string): string | undefined {
  if (!isScalar(node)) return undefined;
  if (node.type === 'PLAIN' && node.range && node.comment != null) {
    const [, end, next] = node.range;
    const suffix = text.slice(end, next).trimEnd();
    if (/^[ \t]*#/.test(suffix)) return ((node.source ?? '') + suffix).trim();
  }
  return node.value == null ? undefined : String(node.value);
}

function tryPrimaryYamlLibraryParse(
  yamlText: string,
  transFieldCandidates: readonly string[],
): RawParsedYamlItem[] | null {
  try {
    const parsed = parseDocument(yamlText, {
      strict: true,
      uniqueKeys: false,
      prettyErrors: false,
    });
    if (parsed.errors.length || !isSeq(parsed.contents)) return null;
    const doc: unknown = parsed.toJS();
    if (!Array.isArray(doc)) return null;

    const hasHash = yamlText.includes('#');
    const results: RawParsedYamlItem[] = [];
    for (const [index, rawEntry] of doc.entries()) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        return null;
      }
      const obj = rawEntry as Record<string, unknown>;
      const entry = parsed.contents.items[index];
      // Validate the original scalar spelling before YAML normalizes 1.0 or 1e0 to 1.
      const id = isMap(entry) ? readWireId(entry.get('id', true)) : undefined;
      if (id === undefined) continue;

      let transValue: string | undefined;
      for (const candidate of transFieldCandidates) {
        const val = hasHash && isMap(entry)
          ? translationScalar(entry.get(candidate, true), yamlText) ?? obj[candidate]
          : obj[candidate];
        if (val !== undefined && val !== null) {
          // If an unescaped colon caused `yaml` to parse `trans` as a nested object, reject library parse!
          if (typeof val === 'object') {
            return null;
          }
          transValue = String(val);
          break;
        }
      }

      if (transValue === undefined) continue;

      const rawThinking = obj.thinking ?? obj.thought;
      if (rawThinking !== undefined && rawThinking !== null && typeof rawThinking === 'object') {
        return null;
      }

      results.push({
        id,
        trans: transValue,
        ...(rawThinking !== undefined &&
        rawThinking !== null &&
        String(rawThinking).trim() !== ''
          ? { thinking: String(rawThinking) }
          : {}),
      });
    }

    return results;
  } catch {
    return null;
  }
}

function alignParsedItemsStrictlyById(
  parsedItems: readonly RawParsedYamlItem[],
  inputItems: readonly BatchItemInput[],
): BatchItemOutput[] {
  if (parsedItems.length === 0 || inputItems.length === 0) return [];

  const bySlotIndex = new Map<number, RawParsedYamlItem>();

  for (const parsed of parsedItems) {
    // 1. Primary 1..N wire slot alignment (`wireId = index + 1`)
    if (parsed.id >= 1 && parsed.id <= inputItems.length) {
      bySlotIndex.set(parsed.id - 1, parsed);
      continue;
    }
    // 2. Fallback exact `BatchItemInput.id` match when caller passes custom non-1..N IDs directly in decode tests
    const directIdx = inputItems.findIndex((it) => it.id === parsed.id);
    if (directIdx !== -1 && !bySlotIndex.has(directIdx)) {
      bySlotIndex.set(directIdx, parsed);
    }
  }

  const outputs: BatchItemOutput[] = [];
  inputItems.forEach((inputItem, idx) => {
    const hit = bySlotIndex.get(idx);
    if (!hit) return;
    outputs.push({
      id: inputItem.id,
      trans: hit.trans,
      ...(hit.thinking ? { thinking: hit.thinking } : {}),
    });
  });

  return outputs;
}

function resolveTransFieldCandidates(
  scene?: TranslationScene | 'service-test',
  assistant?: AssistantConfig,
): { transFields: string[]; sourceFields: string[] } {
  const env = assistant?.env ?? {};
  const primaryTrans =
    scene === 'subtitle'
      ? env.imt_sub_trans_field || env.imt_trans_field || 'trans'
      : env.imt_trans_field || 'trans';
  const primarySource =
    scene === 'subtitle'
      ? env.imt_sub_source_field || env.imt_source_field || 'src'
      : env.imt_source_field || 'src';

  const sourceFields = Array.from(new Set([primarySource, 'src', 'source']));
  const transFields = Array.from(
    new Set([primaryTrans, 'trans', 'translation', 'target']),
  ).filter((key) => !sourceFields.includes(key) && !['id', 'thinking', 'thought'].includes(key));
  return { transFields, sourceFields };
}

// Repair only record boundaries at column zero. Never promote indented
// source/block-scalar content to an independent record.
function repairYamlRows(body: string, fields: readonly string[]): string {
  if (!/^(?:-[ \t]+)?id[ \t]*:/.test(body)) return body;
  let shiftChildren = false;
  return body.split('\n').map((line) => {
    if (/^[ \t]/.test(line)) return shiftChildren ? `  ${line}` : line;
    if (!line.trim() || line.startsWith('#')) return line;
    const field = /^([^:\s]+)[ \t]*:/.exec(line)?.[1];
    shiftChildren = !!field && fields.includes(field);
    if (field === 'id') return `- ${line}`;
    return shiftChildren ? `  ${line}` : line;
  }).join('\n');
}

function readWireId(node: unknown): number | undefined {
  if (!isScalar(node)) return undefined;
  return parseDecimalId(node.source ?? String(node.value));
}

// Only called after BOTH normal decoders miss the batch. Keep the syntax
// tree here: converting a map to JS first would collapse duplicate keys.
function inspectYamlRecovery(
  body: string,
  items: readonly BatchItemInput[],
  transFields: readonly string[],
  sourceFields: readonly string[],
) {
  const stats = { rootShape: 'empty', candidates: 0, fieldHits: 0, idHits: 0 };
  const outputs: BatchItemOutput[] = [];
  const result = { outputs, stats };
  if (!body || !items.length) return result;

  const text = repairYamlRows(body, [...transFields, ...sourceFields, 'thinking', 'thought']);
  try {
    const doc = parseDocument(text, { prettyErrors: false });
    const root = doc.contents;
    stats.rootShape = isMap(root) || /^id[ \t]*:/.test(body)
      ? 'map' : isSeq(root) ? 'sequence' : 'scalar';
    const rows: { key?: unknown; value: unknown }[] = [];
    if (isMap(root)) {
      if (root.items.some(({ key }) => readWireId(key) !== undefined)) {
        for (const pair of root.items) rows.push(pair);
      } else {
        rows.push({ value: root });
      }
    } else if (isSeq(root)) {
      for (const value of root.items) rows.push({ value });
    }
    stats.candidates = rows.length;
    const matched = new Map<number, BatchItemOutput>();
    let valid = !doc.errors.length && !doc.warnings.length &&
      new Set(items.map((it) => it.id)).size === items.length;
    for (const { key, value } of rows) {
      const record = isMap(value) ? value : undefined;
      const fields = record?.items.filter(({ key }) =>
        isScalar(key) && typeof key.value === 'string' && transFields.includes(key.value),
      );
      // Numeric keys identify slots, not whether a scalar is source or translation.
      const trans = translationScalar(fields?.[0]?.value, text);
      if (trans?.trim()) stats.fieldHits++;

      const id = readWireId(key ?? record?.get('id', true));
      let slot = -1;
      if (id !== undefined) {
        slot = id >= 1 && id <= items.length ? id - 1 : items.findIndex((it) => it.id === id);
        if (slot >= 0) stats.idHits++;
      } else if (
        items.length === 1 && rows.length === 1 && isMap(root) &&
        !key && !record?.has('id')
      ) {
        slot = 0;
      }
      if (
        slot < 0 || matched.has(slot) || !trans?.trim() ||
        fields?.length !== 1 ||
        (key && record?.has('id') && readWireId(record.get('id', true)) !== id)
      ) {
        valid = false;
        continue;
      }
      matched.set(slot, { id: items[slot].id, trans });
    }
    if (valid) {
      items.forEach((_, index) => {
        const hit = matched.get(index);
        if (hit) outputs.push(hit);
      });
    }
  } catch {
    // Parser exceptions can include source excerpts. Keep only fixed labels and counts.
    stats.rootShape = 'invalid';
  }
  return result;
}

export interface YamlDecodeOptions {
  scene?: TranslationScene | 'service-test';
  assistant?: AssistantConfig;
  /** Fixed shape labels and counts only, scoped to this request. */
  onYamlFailure?: (summary: string) => void;
}

function parseRawYamlBatch(
  raw: string,
  items: readonly BatchItemInput[],
  options?: YamlDecodeOptions,
): BatchItemOutput[] {
  const yamlBody = extractCleanYamlPayload(raw);
  const { transFields, sourceFields } = resolveTransFieldCandidates(
    options?.scene,
    options?.assistant,
  );

  const primary = yamlBody ? tryPrimaryYamlLibraryParse(yamlBody, transFields) ?? [] : [];
  const fallback = parseYamlItemsStateMachine(
    yamlBody,
    transFields,
    sourceFields,
  );

  const paths = primary.length >= fallback.length ? [primary, fallback] : [fallback, primary];
  for (const path of paths) {
    const aligned = alignParsedItemsStrictlyById(path, items);
    if (aligned.length) return aligned;
  }
  const { outputs, stats } = inspectYamlRecovery(yamlBody, items, transFields, sourceFields);
  if (!outputs.length && options?.onYamlFailure) {
    const tags = raw.match(/<\/?yaml\b/gi)?.length ?? 0;
    options.onYamlFailure(
      `rootShape=${stats.rootShape}, candidates=${stats.candidates}, fieldHits=${stats.fieldHits}, idHits=${stats.idHits}, tags=${tags}`,
    );
  }
  return outputs;
}

export class YamlPromptCodec implements PromptCodec {
  readonly id = 'yaml' as const;

  encode(input: CodecEncodeInput): EncodedPrompt {
    const assistant = input.assistant ?? BUILTIN_ASSISTANTS['builtin-yaml'];
    const { systemPrompt, userPrompt } = expandAssistantPrompts({
      assistant,
      scene: input.scene,
      fromLang: input.fromLang,
      toLang: input.toLang,
      items: input.items,
      context: input.context,
      glossary: input.glossary,
    });
    return { systemPrompt, userPrompt };
  }

  decode(
    rawOutput: string,
    items: readonly BatchItemInput[],
    options?: YamlDecodeOptions,
  ): BatchItemOutput[] {
    return parseRawYamlBatch(rawOutput, items, options);
  }

  createStreamParser(
    items: readonly BatchItemInput[],
    options?: YamlDecodeOptions,
  ): CodecStreamParser {
    let buffer = '';
    const finalizedTransById = new Map<number, string>();
    const lastEmittedPartialById = new Map<number, string>();
    const activeAssistant =
      options?.assistant ?? BUILTIN_ASSISTANTS['builtin-yaml'];
    const expectYamlTag =
      /<yaml\b/i.test(activeAssistant.prompt ?? '') ||
      /<yaml\b/i.test(activeAssistant.multiplePrompt ?? '') ||
      /<yaml\b/i.test(activeAssistant.inputPrompt ?? '') ||
      /<yaml\b/i.test(activeAssistant.selectionPrompt ?? '') ||
      /<yaml\b/i.test(activeAssistant.subtitlePrompt ?? '') ||
      /<yaml\b/i.test(activeAssistant.systemPrompt ?? '');

    return {
      push: (delta: string): BatchItemOutput[] => {
        buffer += delta;
        const visible = extractStreamableVisibleText(buffer);
        if (!visible) return [];

        const yamlClosed = /<\/yaml>/i.test(visible);
        const yamlBody = extractCleanYamlPayload(visible, true, expectYamlTag);
        if (!yamlBody) return [];

        const { transFields, sourceFields } = resolveTransFieldCandidates(
          options?.scene,
          options?.assistant,
        );
        const rawItems = parseYamlItemsStateMachine(
          yamlBody,
          transFields,
          sourceFields,
        );
        if (rawItems.length === 0) return [];

        const newlyReady: BatchItemOutput[] = [];

        // 1. Finalized items: guaranteed complete once a subsequent `- id:` item has started OR `</yaml>` arrived!
        const completeCount = yamlClosed
          ? rawItems.length
          : Math.max(0, rawItems.length - 1);
        if (completeCount > 0) {
          const aligned = alignParsedItemsStrictlyById(
            rawItems.slice(0, completeCount),
            items,
          );
          for (const out of aligned) {
            if (
              out.trans.trim() !== '' &&
              finalizedTransById.get(out.id) !== out.trans
            ) {
              finalizedTransById.set(out.id, out.trans);
              newlyReady.push(out);
            }
          }
        }

        // 2. Intra-item live token preview (`partial: true`) for the currently active last item!
        if (!yamlClosed && rawItems.length > 0) {
          const activeRaw = rawItems[rawItems.length - 1];
          const alignedActive = alignParsedItemsStrictlyById([activeRaw], items);
          const activeOut = alignedActive[0];
          if (activeOut && !finalizedTransById.has(activeOut.id)) {
            const cleanedPartial = cleanPartialStreamingTrans(activeOut.trans);
            const nonWsCount = cleanedPartial.replace(/\s+/g, '').length;
            if (
              nonWsCount >= 2 &&
              lastEmittedPartialById.get(activeOut.id) !== cleanedPartial
            ) {
              lastEmittedPartialById.set(activeOut.id, cleanedPartial);
              newlyReady.push({
                id: activeOut.id,
                trans: cleanedPartial,
                ...(activeOut.thinking ? { thinking: activeOut.thinking } : {}),
                partial: true,
              });
            }
          }
        }

        return newlyReady;
      },

      finish: () => {
        const allItems = this.decode(buffer, items, options);
        const newlyReady = allItems.filter(
          (item) => finalizedTransById.get(item.id) !== item.trans,
        );
        for (const item of newlyReady) {
          finalizedTransById.set(item.id, item.trans);
        }
        return { allItems, newlyReady };
      },
    };
  }
}

export const yamlPromptCodec = new YamlPromptCodec();
