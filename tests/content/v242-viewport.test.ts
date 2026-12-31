import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDefaultMarginConfig } from '@shared/constants';
import type { TranslateBatchRequest } from '@shared/types';
import { WebpageRenderer } from '../../src/content/renderer';

let renderer: WebpageRenderer;
beforeEach(() => {
  vi.useFakeTimers();
  document.body.replaceChildren();
});
afterEach(() => {
  renderer.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function start(tops: number[], limit: number, url = 'https://x.com/home', hold = false, count = 17) {
  const config = createDefaultMarginConfig();
  const provider = config.providers['google-free'];
  Object.assign(provider, {
    maxConcurrency: limit, maxBatchCount: count, maxCharsPerBatch: 4096,
    assistantId: 'builtin-yaml', protocol: 'openai-chat', enableContext: true,
  });
  const calls: Array<{ req: TranslateBatchRequest; signal: AbortSignal }> = [];
  const blocks = tops.map((_, i) => {
    const p = document.createElement('p');
    p.textContent = 'This independent feed post has enough words for translation, number ' + i;
    document.body.appendChild(p);
    vi.spyOn(p, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, tops[i], 500, 50));
    return p;
  });
  renderer = new WebpageRenderer({
    config, getUrl: () => url,
    transport: async (req, _cb, signal) => {
      calls.push({ req, signal });
      if (hold) await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
      return {
        ok: true, requestId: req.requestId, providerId: provider.id, model: 'test',
        items: req.items.map(it => ({ id: it.id, trans: '译文' + it.id })), diagnostic: {} as never,
      };
    },
  });
  renderer.enablePageTranslation();
  return { calls, blocks };
}

it.each([1, 2])('packs 17 mixed visible and nearby posts into one call at concurrency %i', async limit => {
  const vh = window.innerHeight;
  const { calls } = start([...Array(9).fill(50), ...Array(8).fill(vh + 100), vh + 601], limit);
  await vi.advanceTimersByTimeAsync(179);
  expect(calls).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).toHaveLength(1);
  expect(calls[0].req.items.map(i => i.id)).toEqual(Array.from({ length: 17 }, (_, i) => i + 1));
  expect(calls[0].req.priority).toBe(0);
});

it.each(['https://x.com/home', 'https://twitter.com/explore', 'https://x.com/search?q=abc',
  'https://news.example/article', 'https://x.com/author/status/123'])('scopes previous context for %s', async url => {
  const { calls } = start([10, 20, 30, 40], 1, url, false, 2);
  await vi.advanceTimersByTimeAsync(180);
  expect(calls.map(c => c.req.items.length)).toEqual([2, 2]);
  expect(Boolean(calls[1].req.context?.prevContext)).toBe(/article|status/.test(url));
});

it('retains fast-provider hero, P0 and P1 waves', async () => {
  const { calls } = start([...Array(10).fill(50), window.innerHeight + 2100], 4);
  expect(calls.map(c => c.req.items.length)).toEqual([2]);
  await vi.advanceTimersByTimeAsync(16);
  expect(calls.map(c => c.req.items.length)).toEqual([2, 3, 5, 1]);
});

it.each([0, 1])('cancels disconnected P%i on a removal-only SPA mutation', async priority => {
  const { calls, blocks } = start([priority ? window.innerHeight + 250 : 10], 2, undefined, true);
  await vi.advanceTimersByTimeAsync(180);
  expect(calls[0].req.priority).toBe(priority);
  blocks[0].remove();
  await vi.waitFor(() => expect(calls[0].signal.aborted).toBe(true));
  expect(renderer.getPageState().inFlightBlocks).toBe(0);
});

it('keeps a mixed P0 until the last connected item leaves, then aborts without retry UI', async () => {
  const tops = [10, 20];
  const { calls } = start(tops, 1, undefined, true);
  await vi.advanceTimersByTimeAsync(180);
  tops[0] = -3000;
  window.dispatchEvent(new Event('scroll'));
  expect(calls[0].signal.aborted).toBe(false);
  tops[1] = -3000;
  window.dispatchEvent(new Event('scroll'));
  await vi.advanceTimersByTimeAsync(150);
  expect(calls[0].signal.aborted).toBe(true);
  expect(document.querySelector('.margin-inline-retry')).toBeNull();
});

it('batches multi-paragraph tweets with short neighbors and reconstructs each block independently', async () => {
  const tweet = document.createElement('div');
  tweet.dataset.testid = 'tweetText';
  tweet.style.whiteSpace = 'pre-wrap';
  tweet.textContent = 'The first paragraph of the longer tweet. '.repeat(17) +
    '\n\n' + 'A second paragraph of the same tweet. '.repeat(17);
  document.body.appendChild(tweet);
  const { calls, blocks } = start([30], 1);
  expect(calls).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(180);
  expect(calls).toHaveLength(1);
  expect(calls[0].req.items).toHaveLength(3);
  expect(tweet.textContent).toContain('译文1');
  expect(tweet.textContent).toContain('译文2');
  expect(blocks[0].textContent).toContain('译文3');
});
