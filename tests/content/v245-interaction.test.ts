import { afterEach, expect, it, vi } from 'vitest';
import { createDefaultMarginConfig } from '@shared/constants';
import type { TranslateBatchResponse } from '@shared/types';
import { bindStatusPosition } from '../../src/content/status-position';
import { InputQuickTranslator } from '../../src/content/input-translate';
import { HoverTranslator } from '../../src/content/hover-translate';
import { MarginContentController } from '../../src/content';
import { WebpageRenderer } from '../../src/content/renderer';
import { tokenizeParagraph } from '../../src/content/rich-text';
import * as walker from '../../src/content/dom-walker';
import { dispatchTrusted } from './trusted-event';

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(['x.com', 'm.x.com', 'twitter.com', 'mobile.twitter.com', 'instagram.com', 'example.org'])
  ('defaults to bottom center on %s', host => {
    const pill = document.createElement('div');
    const placement = bindStatusPosition(pill, 'https://' + host + '/home');
    expect(pill.dataset.corner).toBe('bottom-center');
    placement.destroy();
  });

function positionFixture() {
  const sendMessage = vi.fn(async (_payload: unknown) => ({ corner: 'bottom-right' }));
  vi.stubGlobal('chrome', { runtime: { id: 'test', sendMessage } });
  const pill = document.createElement('div');
  const button = document.createElement('button');
  pill.tabIndex = 0;
  pill.append(button);
  document.body.append(pill);
  pill.setPointerCapture = vi.fn();
  pill.hasPointerCapture = () => true;
  pill.releasePointerCapture = vi.fn();
  pill.getBoundingClientRect = () => new DOMRect(18, 18, 120, 32);
  const handle = bindStatusPosition(pill, 'https://x.com/secret?q=1');
  const pointer = (type: string, x: number, y: number, target = pill as HTMLElement) =>
    dispatchTrusted(target, new PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: 7, clientX: x, clientY: y }));
  const key = (key: string) => dispatchTrusted(pill, new KeyboardEvent('keydown', { key }));
  return { handle, pill, button, pointer, key, sendMessage };
}

it('excludes buttons, captures, thresholds, coalesces frames, cancels and snaps by center', () => {
  vi.useFakeTimers();
  const { handle, pill, button, pointer, key, sendMessage } = positionFixture();
  pointer('pointerdown', 20, 20, button);
  expect(pill.setPointerCapture).not.toHaveBeenCalled();
  pointer('pointerdown', 20, 20);
  expect(pill.setPointerCapture).toHaveBeenCalledWith(7);
  pointer('pointermove', 26, 20);
  vi.advanceTimersByTime(20);
  expect(pill.style.inset).toBe('');
  pointer('pointermove', 27, 20);
  pointer('pointermove', 30, 25);
  expect(pill.style.inset).toBe('');
  vi.advanceTimersByTime(20);
  expect(pill.style.inset).toContain('28px');
  key('Escape');
  expect(pill.style.inset).toBe('');
  expect(pill.releasePointerCapture).toHaveBeenCalledWith(7);
  pointer('pointerdown', 20, 20);
  pointer('pointermove', 500, 300);
  window.dispatchEvent(new Event('resize'));
  expect(sendMessage).toHaveBeenCalledTimes(1);
  pointer('pointerdown', 20, 20);
  pointer('pointerup', 9999, -500);
  expect(pill.dataset.corner).toBe('top-right');
  expect(sendMessage).toHaveBeenLastCalledWith({ type: 'margin:status-position', hostname: 'x.com', corner: 'top-right' });
  handle.destroy();
});

it('walks all five slots by keyboard and ignores late storage, forged keys and keys after teardown', async () => {
  const { handle, pill, key, sendMessage } = positionFixture();
  pill.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
  expect(pill.dataset.corner).toBe('bottom-center');
  for (const [direction, expected] of [
    ['Left', 'bottom-left'], ['Up', 'top-left'], ['Right', 'top-right'],
    ['Down', 'bottom-right'], ['Left', 'bottom-center'],
  ]) {
    key('Arrow' + direction);
    expect(pill.dataset.corner).toBe(expected);
  }
  await Promise.resolve();
  await Promise.resolve();
  expect(pill.dataset.corner).toBe('bottom-center');
  expect(sendMessage).toHaveBeenLastCalledWith({ type: 'margin:status-position', hostname: 'x.com', corner: 'bottom-center' });
  handle.destroy();
  key('ArrowRight');
  expect(sendMessage).toHaveBeenCalledTimes(6);
});

it('snaps to the nearest of five slot centers and restores old corner preferences', async () => {
  const { handle, pill, pointer } = positionFixture();
  await vi.waitFor(() => expect(pill.dataset.corner).toBe('bottom-right'));
  for (const [x, y, expected] of [
    [-100, -100, 'top-left'], [9999, -100, 'top-right'], [-100, 9999, 'bottom-left'],
    [9999, 9999, 'bottom-right'], [window.innerWidth / 2 - 58, 9999, 'bottom-center'],
  ] as const) {
    pointer('pointerdown', 20, 20);
    pointer('pointerup', x, y);
    expect(pill.dataset.corner).toBe(expected);
    expect(pill.dataset.dragging).toBeUndefined();
  }
  handle.destroy();
});

function startProgress() {
  vi.useFakeTimers();
  const config = createDefaultMarginConfig();
  config.interfaceLang = 'en';
  config.uiColorMode = 'system';
  const renderer = new WebpageRenderer({ config, getUrl: () => 'https://mobile.twitter.com/home' });
  renderer['active'] = true;
  renderer['sessionDoneBlocks'] = 30;
  renderer['sessionTotalBlocks'] = 47;
  renderer['inFlightBlockSet'].add(document.body);
  const refresh = () => renderer['refreshStatusPill']();
  const finish = () => {
    renderer['inFlightBlockSet'].clear();
    renderer['sessionDoneBlocks'] = 47;
    refresh();
  };
  refresh();
  return { renderer, refresh, finish };
}

it.each(['finish', 'stop', 'destroy'])('keeps sub-400ms work silent on %s and cancels pending show', action => {
  const { renderer, finish, refresh } = startProgress();
  vi.advanceTimersByTime(399);
  expect(renderer['statusHost']).toBeNull();
  if (action === 'finish') { finish(); refresh(); }
  else if (action === 'stop') renderer.stop();
  else renderer.destroy();
  expect(renderer['statusShowTimer']).toBeUndefined();
  vi.advanceTimersByTime(1500);
  expect(document.querySelector('[data-margin-host="page-status"]')).toBeNull();
  renderer.destroy();
});

it.each(['stop', 'dismiss'])('keeps partial failures behind progress and handles %s', outcome => {
  const { renderer, refresh, finish } = startProgress();
  const block = document.createElement('p');
  block.textContent = 'failed';
  document.body.append(block);
  renderer['failedBlockTasks'].set(block, {
    block, tokenized: tokenizeParagraph(block), cacheKey: 'failed', charCount: 6, scene: 'webpage',
  });
  renderer['lastError'] = 'Offline';
  refresh();
  vi.advanceTimersByTime(400);
  const pill = renderer['statusPillEl']!;
  const action = renderer['statusActionBtn']!;
  expect(pill.dataset.tone).toBe('progress');
  expect(action.dataset.action).toBe('stop');
  if (outcome === 'stop') {
    dispatchTrusted(action);
    expect(renderer.getPageState().active).toBe(false);
  } else {
    finish();
    expect(action.dataset.action).toBe('retry-failed');
    expect(renderer['statusLabelEl']?.textContent).toBe('Offline');
    dispatchTrusted(renderer['statusCloseBtn']!);
    refresh();
    expect(pill.hidden).toBe(true);
    expect(renderer.getPageState().lastError).toBeUndefined();
    expect(renderer['failedBlockTasks'].has(block)).toBe(true);
  }
  renderer.destroy();
});

it.each([0, 400])('cleans up a document detached after %ims without leaving a shadow host', ms => {
  const { renderer, refresh } = startProgress();
  vi.advanceTimersByTime(ms);
  const previous = Object.getOwnPropertyDescriptor(document, 'defaultView');
  Object.defineProperty(document, 'defaultView', { configurable: true, value: null });
  try {
    bindStatusPosition(document.createElement('div'), 'https://example.org').destroy();
    vi.advanceTimersByTime(400);
    refresh();
    expect(document.querySelector('[data-margin-host="page-status"]')).toBeNull();
    expect(renderer['statusPosition']).toBeUndefined();
    expect(renderer['stopStatusScroll']).toBeUndefined();
  } finally {
    if (previous) Object.defineProperty(document, 'defaultView', previous);
    else Reflect.deleteProperty(document, 'defaultView');
    renderer.destroy();
  }
});

it('shows compact progress at 400ms, respects fullscreen and fades once at 800ms', () => {
  const { renderer, refresh, finish } = startProgress();
  vi.advanceTimersByTime(399);
  refresh();
  expect(renderer['statusHost']).toBeNull();
  vi.advanceTimersByTime(1);
  const host = document.querySelector<HTMLElement>('[data-margin-host="page-status"]')!;
  const pill = host.shadowRoot!.querySelector<HTMLElement>('[role="status"]')!;
  expect(pill.getAttribute('aria-live')).toBe('polite');
  expect(pill.getAttribute('aria-label')).toBeTruthy();
  expect(pill.tabIndex).toBe(0);
  expect(pill.dataset.corner).toBe('bottom-center');
  expect(pill.querySelector('.label')?.textContent).toBe('30/47');
  expect(pill.querySelector('.stop-icon')?.textContent).toBe('■');
  expect(pill.querySelector('.action-btn')?.getAttribute('aria-label')).toBe('Stop translation');
  expect(pill.querySelector('.action-copy')?.textContent).toBe('Stop');
  const css = host.shadowRoot!.querySelector('style')!.textContent;
  expect(css).toContain('.status-pill:hover [data-action="stop"] .action-copy');
  expect(css).toContain('[data-action="stop"]:focus .action-copy');
  Object.defineProperty(document, 'fullscreenElement', { value: document.body, configurable: true });
  document.dispatchEvent(new Event('fullscreenchange'));
  expect(host.dataset.marginFullscreenHidden).toBe('true');
  expect(renderer['stopStatusScroll']).toBeUndefined();
  Reflect.deleteProperty(document, 'fullscreenElement');
  document.dispatchEvent(new Event('fullscreenchange'));
  expect(host.dataset.marginFullscreenHidden).toBeUndefined();
  expect(renderer['stopStatusScroll']).toBeTypeOf('function');
  renderer.updateConfig({ ...renderer['config'], interfaceLang: 'zh-CN' });
  expect(pill.querySelector('.action-btn')?.getAttribute('aria-label')).toBe('停止翻译');
  expect(pill.querySelector('.action-copy')?.textContent).toBe('停止');
  finish();
  expect(pill.querySelector('.label')?.textContent).toBe('✓ 47');
  expect(pill.dataset.tone).toBe('done');
  vi.advanceTimersByTime(799);
  refresh();
  expect(pill.hidden).toBe(false);
  vi.advanceTimersByTime(1);
  expect(pill.hidden).toBe(true);
  renderer.destroy();
});

it('restores clarity 220ms after the last scroll, protects interaction and detaches on stop', () => {
  const { renderer, refresh, finish } = startProgress();
  vi.advanceTimersByTime(400);
  const pill = renderer['statusPillEl']!;
  const scroll = () => window.dispatchEvent(new Event('scroll'));
  scroll(); vi.advanceTimersByTime(100); scroll(); vi.advanceTimersByTime(219);
  expect(pill.dataset.scrolling).toBe('true');
  vi.advanceTimersByTime(1);
  expect(pill.dataset.scrolling).toBeUndefined();
  scroll();
  pill.dispatchEvent(new PointerEvent('pointerenter'));
  scroll();
  expect(pill.dataset.scrolling).toBeUndefined();
  pill.dispatchEvent(new PointerEvent('pointerleave'));
  pill.dataset.dragging = 'true';
  scroll();
  expect(pill.dataset.scrolling).toBeUndefined();
  delete pill.dataset.dragging;
  const button = pill.querySelector('button')!;
  button.focus(); scroll();
  expect(pill.dataset.scrolling).toBeUndefined();
  button.blur(); scroll();
  expect(pill.dataset.scrolling).toBe('true');
  finish();
  expect(pill.dataset.scrolling).toBeUndefined();
  renderer['inFlightBlockSet'].add(document.body);
  refresh();
  vi.advanceTimersByTime(800);
  expect(pill.hidden).toBe(false);
  expect(pill.dataset.tone).toBe('progress');
  dispatchTrusted(button);
  expect(pill.hidden).toBe(true);
  scroll();
  expect(pill.dataset.scrolling).toBeUndefined();
  expect(renderer['stopStatusScroll']).toBeUndefined();
  renderer.destroy();
});

it('adapts the paper surface to body, root, translucent paint and system fallback', () => {
  const { renderer, refresh } = startProgress();
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  vi.spyOn(window, 'matchMedia').mockReturnValue({ ...media, matches: true } as MediaQueryList);
  const root = document.documentElement;
  try {
    root.style.backgroundColor = 'rgb(250, 250, 250)';
    document.body.style.backgroundColor = 'rgb(15, 15, 15)';
    vi.advanceTimersByTime(400);
    const host = renderer['statusHost']!;
    expect(host.dataset.displayMode).toBe('night');
    document.body.style.backgroundColor = 'rgba(0, 0, 0, 0.1)';
    refresh();
    expect(host.dataset.displayMode).toBe('paper');
    document.body.style.backgroundColor = 'transparent';
    root.style.backgroundColor = 'rgb(20, 20, 20)';
    renderer['syncHostThemeStyles']();
    expect(host.dataset.displayMode).toBe('night');
    root.style.backgroundColor = 'transparent';
    refresh();
    expect(host.dataset.displayMode).toBe('night');
    renderer.updateConfig({ ...renderer['config'], uiColorMode: 'paper' });
    expect(host.dataset.displayMode).toBe('paper');
  } finally {
    document.body.style.backgroundColor = '';
    root.style.backgroundColor = '';
    renderer.destroy();
  }
});

it.each([false, true])('discards late input results after tab blur despite unchanged activeElement (error=%s)', async fail => {
  const field = document.createElement('textarea');
  field.value = 'hello world';
  document.body.append(field);
  field.focus();
  const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const translator = new InputQuickTranslator({ config: createDefaultMarginConfig(), transport: async () => {
    await Promise.resolve();
    if (fail) throw new Error('late error');
    return { ok: true, items: [{ id: 1, trans: '你好' }] } as TranslateBatchResponse;
  } });
  const run = translator.translateTarget(field);
  focused.mockReturnValue(false);
  expect(document.activeElement).toBe(field);
  expect(await run).toBe(false);
  expect(field.value).toBe('hello world');
  expect(document.querySelector<HTMLElement>('[data-margin-host="input-pill"]')?.hidden).toBe(true);
  translator.destroy();
});

it('abandons writeback and hides the pill after focus moves within an open shadow tree', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const a = document.createElement('textarea');
  const b = document.createElement('input');
  shadow.append(a, b);
  a.value = 'hello world';
  a.focus();
  const translator = new InputQuickTranslator({ config: createDefaultMarginConfig(),
    transport: async () => ({ ok: true, items: [{ id: 1, trans: '你好' }] } as TranslateBatchResponse) });
  const run = translator.translateTarget(a);
  b.focus();
  expect(await run).toBe(false);
  expect(shadow.activeElement).toBe(b);
  expect(a.value).toBe('hello world');
  expect(document.querySelector<HTMLElement>('[data-margin-host="input-pill"]')?.hidden).toBe(true);
  translator.destroy();
});

it('does no paragraph traversal for ordinary movement but resolves the stationary target on Ctrl', () => {
  const config = createDefaultMarginConfig();
  config.hover.enabled = true;
  config.hover.modifierKey = 'ctrl';
  const renderer = new WebpageRenderer({ config });
  const hover = new HoverTranslator({ config, renderer });
  hover.mount();
  const locate = vi.spyOn(walker, 'findClosestParagraphBlock');
  const p = document.createElement('p');
  p.textContent = 'This is a sufficiently long paragraph to translate.';
  document.body.append(p);
  dispatchTrusted(p, new MouseEvent('mouseover', { bubbles: true }));
  p.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, ctrlKey: true }));
  expect(locate).not.toHaveBeenCalled();
  dispatchTrusted(window, new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }));
  expect(locate).toHaveBeenCalledWith(p);
  hover.destroy(); renderer.destroy();
});

it('uses Navigation currententrychange instead of observing the body for URLs', () => {
  const nav = new EventTarget();
  vi.stubGlobal('navigation', nav);
  let url = 'https://x.com/home';
  const config = createDefaultMarginConfig();
  config.webpage.autoTranslateMatches = false;
  const ctrl = new MarginContentController({ config, getUrl: () => url });
  ctrl.mount();
  expect(ctrl['urlMutationObserver']).toBeNull();
  url = 'https://x.com/explore';
  nav.dispatchEvent(new Event('currententrychange'));
  expect(ctrl['lastObservedUrl']).toBe(url);
  ctrl.destroy();
});

it('makes masked translations keyboard-revealable without triggering embedded links', () => {
  const renderer = new WebpageRenderer({ config: createDefaultMarginConfig() });
  const span = document.createElement('span');
  span.dataset.marginTheme = 'mask';
  document.body.append(span);
  renderer['bindMaskClickToggle'](span);
  expect(span.tabIndex).toBe(0);
  dispatchTrusted(span, new KeyboardEvent('keydown', { key: 'Enter' }));
  expect(span.dataset.marginItemUnmasked).toBe('true');
  dispatchTrusted(span, new KeyboardEvent('keydown', { key: ' ' }));
  expect(span.dataset.marginItemUnmasked).toBeUndefined();
  span.dataset.marginTheme = 'normal';
  renderer['bindMaskClickToggle'](span);
  expect(span.hasAttribute('tabindex')).toBe(false);
  renderer.destroy();
});
