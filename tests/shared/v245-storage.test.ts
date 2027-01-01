import { afterEach, expect, it, vi } from 'vitest';
import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import { getMarginConfigSnapshot, resetMemoryStorageForTests, saveMarginConfig, statusPosition } from '@shared/storage';
import { handleRuntimeRpcRequest } from '../../src/background/router';

const key = BRAND.storageKeyConfig;
function fixture() {
  const data: Record<string, unknown> = { [key]: createDefaultMarginConfig() };
  const get = vi.fn(async (name: string) => ({ [name]: structuredClone(data[name]) }));
  const set = vi.fn(async (values: object) => { Object.assign(data, structuredClone(values)); });
  const addListener = vi.fn();
  vi.stubGlobal('chrome', { storage: { local: { get, set }, onChanged: { addListener } } });
  return { data, get, set, addListener };
}
afterEach(() => { resetMemoryStorageForTests(); vi.unstubAllGlobals(); });

it('coalesces reads, protects nested values and refreshes on writes, changes and removal', async () => {
  const { get, data, addListener } = fixture();
  const [a, b] = await Promise.all([getMarginConfigSnapshot(), getMarginConfigSnapshot()]);
  expect(a).toBe(b);
  expect(Object.isFrozen(a.providers['google-free'])).toBe(true);
  expect(() => { a.hover.enabled = !a.hover.enabled; }).toThrow();
  const reads = get.mock.calls.length;
  const notify = addListener.mock.calls[0][0];
  notify({ unrelated: {} }, 'local');
  notify({ [key]: {} }, 'sync');
  expect(await getMarginConfigSnapshot()).toBe(a);
  expect(get).toHaveBeenCalledTimes(reads);
  const draft = createDefaultMarginConfig();
  draft.targetLang = 'de';
  await saveMarginConfig(draft);
  expect((await getMarginConfigSnapshot()).targetLang).toBe('de');
  draft.targetLang = 'fr';
  data[key] = draft;
  notify({ [key]: { newValue: draft } }, 'local');
  expect((await getMarginConfigSnapshot()).targetLang).toBe('fr');
  delete data[key];
  notify({ [key]: { oldValue: draft } }, 'local');
  expect((await getMarginConfigSnapshot()).targetLang).toBe(a.targetLang);
});

it('discards late snapshots and retries after a storage rejection', async () => {
  const { get, data, addListener } = fixture();
  get.mockRejectedValueOnce(new Error('offline'));
  await expect(getMarginConfigSnapshot()).rejects.toThrow('offline');
  const stale = getMarginConfigSnapshot();
  data[key] = { ...createDefaultMarginConfig(), targetLang: 'it' };
  addListener.mock.calls[0][0]({ [key]: {} }, 'local');
  expect((await stale).targetLang).toBe('it');
  expect(await getMarginConfigSnapshot()).toBe(await stale);
});

it('never logs unpositioned hosts; serializes corner-only LRU across tabs', async () => {
  const { data, set } = fixture();
  expect(await statusPosition('unvisited.example')).toBeUndefined();
  expect(await statusPosition('x.com/path', 'top-left')).toBeUndefined();
  expect(set).not.toHaveBeenCalled();
  await Promise.all(Array.from({ length: 200 }, (_, i) => statusPosition(`${i}.example`, 'top-right')));
  expect(await handleRuntimeRpcRequest({ type: 'margin:status-position', hostname: '0.example' }))
    .toEqual({ ok: true, corner: 'top-right' });
  await statusPosition('new.example', 'bottom-left');
  const rows = data['margin:status-pill-pos:v1'] as string[][];
  expect(rows).toHaveLength(200);
  expect(rows.slice(0, 2)).toEqual([['new.example', 'bottom-left'], ['0.example', 'top-right']]);
  expect(await statusPosition('1.example')).toBeUndefined();
  await statusPosition('0.example', 'bottom-center');
  expect(await statusPosition('0.example')).toBe('bottom-center');
  expect(await statusPosition('0.example', 'top-center' as never)).toBeUndefined();
  expect(await statusPosition('0.example')).toBe('bottom-center');
  expect(data['margin:status-pill-pos:v1']).toHaveLength(200);
});
