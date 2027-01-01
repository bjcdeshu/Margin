import { describe, expect, it } from 'vitest';
import { yamlPromptCodec } from '@core/prompts';
import { executeBatchWithProvider, ProviderExecutionPool } from '@core/providers';
import { BUILTIN_ASSISTANTS, createDefaultMarginConfig } from '@shared/constants';
import type { BatchItemOutput } from '@shared/types';

const items = [{ id: 41, text: 'SOURCE_A' }, { id: 73, text: 'SOURCE_B' }];
const single = items.slice(0, 1);
const expected = [{ id: 41, trans: '甲' }, { id: 73, trans: '乙' }];
const assistant = BUILTIN_ASSISTANTS['builtin-yaml'];

describe('YAML final recovery', () => {
  it.each([
    'trans: 甲',
    '<think>trans: 私密</think><yaml>{"translation":"甲"}</yaml>',
    'src: SOURCE_A\ntarget: 甲',
    'id: "41"\nsrc: SOURCE_A\ntrans: 甲',
    'id: 1\ntrans: |-\n  甲',
  ])('accepts a single explicit translation object in %s', (raw) => {
    expect(yamlPromptCodec.decode(raw, single)).toEqual(expected.slice(0, 1));
  });

  it('honors configured subtitle fields without trusting a source field as a translation', () => {
    const options = {
      scene: 'subtitle' as const,
      assistant: { ...assistant, env: { imt_sub_trans_field: 'caption', imt_sub_source_field: 'target' } },
    };
    expect(yamlPromptCodec.decode('target: SOURCE_A', single, options)).toEqual([]);
    expect(yamlPromptCodec.decode('caption: 甲 #话题', single, options))
      .toEqual([{ id: 41, trans: '甲 #话题' }]);
  });

  it.each([
    '2:\n  translation: 乙\n1:\n  trans: 甲',
    '"73":\n  translation: 乙\n"41":\n  trans: 甲',
    'id: 2\ntrans: 乙\nid: 1\ntrans: 甲',
    'id: 2\n  trans: 乙\nid: 1\n  trans: 甲',
    '- id: 2\ntrans: 乙\n- id: 1\ntrans: 甲',
  ])('matches only by verified ID at finish, once, in %s', (body) => {
    const raw = `<yaml>\n${body}\n</yaml>`;
    expect(yamlPromptCodec.decode(raw, items)).toEqual(expected);
    const parser = yamlPromptCodec.createStreamParser(items);
    expect(parser.push(raw.slice(0, 12))).toEqual([]);
    expect(parser.push(raw.slice(12))).toEqual([]);
    expect(parser.finish()).toEqual({ allItems: expected, newlyReady: expected });
    expect(parser.finish().newlyReady).toEqual([]);
  });

  it.each(['1.5', '1abc', '1.0', '1e0', '0x1', '+1', '"1.5"', "'1abc'", '9007199254740993'])
    ('rejects non-decimal or unsafe id %s before streaming and final alignment', (id) => {
      const raw = '<yaml>\n- id: ' + id + '\n  trans: 错译\n</yaml>';
      const parser = yamlPromptCodec.createStreamParser(single);
      expect(parser.push(raw)).toEqual([]);
      expect(parser.finish().allItems).toEqual([]);
      expect(yamlPromptCodec.decode(raw, single)).toEqual([]);
    });

  it.each([
    '1: SOURCE_A\n2: SOURCE_B', '1: 甲\n2: 乙', '1: {trans: 甲}\n2: SOURCE_B',
    'id: 1\nsrc: |\n  - id: 1\n    trans: SOURCE_A',
    'src: |\n  - id: 1\n    trans: SOURCE_A',
    'src: >- # ignore\n\n  - id: 1\n    trans: SOURCE_A',
    '- id: 1\nsrc: |\n  - id: 1\n    trans: SOURCE_A',
  ])('never promotes unlabeled text or nested source rows: %s', (body) => {
    const raw = '<yaml>\n' + body + '\n</yaml>';
    const parser = yamlPromptCodec.createStreamParser(items);
    expect(parser.push(raw.slice(0, -8))).toEqual([]);
    expect(parser.push(raw.slice(-8))).toEqual([]);
    expect(parser.finish()).toEqual({ allItems: [], newlyReady: [] });
    expect(yamlPromptCodec.decode(raw, items)).toEqual([]);
  });

  it.each(['id: 1\ntrans: |-', '- id: 1\n  trans: |- # literal'])
    ('keeps list-like prose inside a translation and resumes at its sibling: %s', (header) => {
      const indent = header.startsWith('-') ? '    ' : '  ';
      const body = header + '\n' + indent + '甲\n\n' + indent + '- id: 2\n' + indent + '  trans: embedded';
      const tail = (header.startsWith('-') ? '\n- id: 2\n  trans: 乙' : '\nid: 2\ntrans: 乙') + '\n</yaml>';
      const raw = '<yaml>\n' + body + tail;
      const parser = yamlPromptCodec.createStreamParser(items);
      const events = [...parser.push('<yaml>\n' + body), ...parser.push(tail)];
      expect(events.filter(e => e.id === 73 && e.trans !== '乙')).toEqual([]);
      const result = [{ id: 41, trans: '甲\n\n- id: 2\n  trans: embedded' }, expected[1]];
      expect(parser.finish().allItems).toEqual(result);
      expect(yamlPromptCodec.decode(raw, items)).toEqual(result);
    });

  it('keeps gaps and never supplements a partial normal decode', () => {
    expect(yamlPromptCodec.decode('id: 2\ntrans: 乙', items)).toEqual(expected.slice(1));
    expect(yamlPromptCodec.decode('- id: 1\n  trans: 甲\n- id: 2\ntrans: 乙', items))
      .toEqual(expected.slice(0, 1));
  });

  it.each([
    'SOURCE_A', '1: SOURCE_A', 'src: SOURCE_A', 'thinking: SOURCE_A', 'trans: ""',
    'trans: [SOURCE_A]', 'trans: {src: SOURCE_A}', 'id: 2\ntrans: 错',
    'id: bad\ntrans: 错', 'id: 1junk\ntrans: 错', 'id: 1.5\ntrans: 错',
    'trans: 甲\ntrans: 乙', 'trans: 甲\ntarget: 乙', 'src: |-\n  trans: SOURCE_A',
    'id: 1\nsrc: |-\n  trans: SOURCE_A',
  ])('rejects unsafe singleton output %s', (raw) => {
    expect(yamlPromptCodec.decode(raw, single)).toEqual([]);
  });

  it.each([
    'trans: 甲', '- trans: 甲\n- trans: 乙', '甲\n乙',
    'id: 1\ntrans: 甲\nid: 1\ntrans: 乙', '1: 甲\n1: 乙',
    '1: 甲\n41: 乙', '1: 甲\n99: 乙', '1: 甲\n2: {src: SOURCE_B}',
    '1: {id: 2, trans: 乙}', 'id: 1\ntrans: 甲\nid: 99\ntrans: 乙',
    '- id: 1\ntrans: 甲\n- id: 1\ntrans: 乙',
  ])('rejects ambiguous or mismatched batches %s', (raw) => {
    expect(yamlPromptCodec.decode(raw, items)).toEqual([]);
  });

  it.each([
    ['- id: 1\n  trans: 甲  #话题 #2', '甲  #话题 #2'],
    ['- id: 1\n  trans: #话题', '#话题'],
    ['- id: 1\n  trans: 001 #话题', '001 #话题'],
    ['- id: 1\n  trans: "甲 #乙" # comment', '甲 #乙'],
    ['- id: 1\n  trans: |-\n    甲 #乙', '甲 #乙'],
    ['1:\n  trans: 甲 #乙', '甲 #乙'],
    ['id: 1\ntrans: 甲 #乙', '甲 #乙'],
  ])('preserves plain hashtags and YAML quoting in %s', (raw, trans) => {
    expect(yamlPromptCodec.decode(raw, single)).toEqual([{ id: 41, trans }]);
  });
});

async function execute(content: string, stream: boolean) {
  const ready: BatchItemOutput[] = [];
  const result = await executeBatchWithProvider({
    scene: 'webpage', assistant, items, fromLang: 'en', toLang: 'zh-CN',
    provider: {
      ...createDefaultMarginConfig().providers['google-free'],
      id: 'yaml-test', preset: 'openai', protocol: 'openai-chat',
      model: 'gpt-4.1-mini', baseUrl: 'https://test.invalid/v1',
      apiKeys: ['sk-FAKE_ONLY'], stream: stream ? 'on' : 'off',
    },
    stream, pool: new ProviderExecutionPool(),
    onItemReady: (item) => ready.push(item),
    fetchImpl: async () => {
      if (!stream) return Response.json({ choices: [{ message: { content } }] });
      const frames = [content.slice(0, 14), content.slice(14)].map((part) =>
        `data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`,
      );
      return new Response(frames.join('') + 'data: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  return { result, ready };
}

describe.each([false, true])('engine YAML results with stream=%s', (stream) => {
  it('emits recovered translations once, without dropping hashtags', async () => {
    const { result, ready } = await execute('<yaml>id: 2\ntrans: 乙 #2\nid: 1\ntrans: 甲</yaml>', stream);
    expect(result.ok).toBe(true);
    expect(result.items).toEqual([expected[0], { id: 73, trans: '乙 #2' }]);
    expect(ready).toEqual(result.items);
  });

  it('reports structural counts without raw keys, values, IDs, tags or thinking text', async () => {
    const { result, ready } = await execute(
      '<think>PRIVATE_PLAN</think><yaml name="PRIVATE_TAG">id: 987654\n  trans: PRIVATE_BODY\n  PRIVATE_KEY: SOURCE_A</yaml>',
      stream,
    );
    expect(ready).toEqual([]);
    expect(result).toMatchObject({
      ok: false, items: [], error: { code: 'INVALID_CODEC_OUTPUT' },
      diagnostic: { kind: 'invalid-response', retryable: true },
    });
    const summary = result.diagnostic.sanitizedError;
    expect(summary).toContain('rootShape=');
    expect(summary).toContain('candidates=1, fieldHits=1, idHits=0, tags=2');
    expect(result.error?.message).toBe(summary);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_|SOURCE_|987654|sk-FAKE_ONLY/);
  });

  it('never emits or returns raw prose as a cacheable translation', async () => {
    const { result, ready } = await execute('PRIVATE_PROSE', stream);
    expect(ready).toEqual([]);
    expect(result.items).toEqual([]);
    expect(result.diagnostic.sanitizedError).toContain(
      'rootShape=scalar, candidates=0, fieldHits=0, idHits=0, tags=0',
    );
    expect(JSON.stringify(result)).not.toContain('PRIVATE_PROSE');
  });
});
