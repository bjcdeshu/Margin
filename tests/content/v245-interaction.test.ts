import { afterEach, expect, it, vi } from 'vitest';
import { createDefaultMarginConfig } from '@shared/constants';
import type { TranslateBatchResponse } from '@shared/types';
import { bindStatusPosition, defaultCorner } from '../../src/content/status-position';
import { InputQuickTranslator } from '../../src/content/input-translate';
import { HoverTranslator } from '../../src/content/hover-translate';
import { MarginContentController } from '../../src/content';
import { WebpageRenderer } from '../../src/content/renderer';
import * as walker from '../../src/content/dom-walker';
import { dispatchTrusted } from './trusted-event';

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('matches only X and Twitter host boundaries', () => {
  for (const host of ['x.com', 'm.x.com', 'Twitter.com', 'mobile.twitter.com'])
    expect(defaultCorner(host)).toBe('bottom-left');
  for (const host of ['xx.com', 'x.com.example', 'not-twitter.com', ''])
    expect(defaultCorner(host)).toBe('bottom-right');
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

it('rejects forged keys and never lets late storage override manual placement', async () => {
  const { handle, pill, key, sendMessage } = positionFixture();
  pill.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
  expect(pill.dataset.corner).toBe('bottom-left');
  key('ArrowUp'); key('ArrowRight'); key('ArrowDown'); key('ArrowLeft');
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(5));
  expect(pill.dataset.corner).toBe('bottom-left');
  handle.destroy();
  key('ArrowRight');
  expect(sendMessage).toHaveBeenCalledTimes(5);
});

it('keeps the existing live status, fullscreen suppression and 1.4s completion lifecycle', () => {
  vi.useFakeTimers();
  const renderer = new WebpageRenderer({ config: createDefaultMarginConfig(), getUrl: () => 'https://mobile.twitter.com/home' });
  renderer['active'] = true;
  renderer['sessionDoneBlocks'] = 1;
  renderer['refreshStatusPill']();
  const host = document.querySelector<HTMLElement>('[data-margin-host="page-status"]')!;
  const pill = host.shadowRoot!.querySelector<HTMLElement>('[role="status"]')!;
  expect(pill.getAttribute('aria-live')).toBe('polite');
  expect(pill.getAttribute('aria-label')).toBeTruthy();
  expect(pill.tabIndex).toBe(0);
  expect(pill.dataset.corner).toBe('bottom-left');
  Object.defineProperty(document, 'fullscreenElement', { value: document.body, configurable: true });
  document.dispatchEvent(new Event('fullscreenchange'));
  expect(host.dataset.marginFullscreenHidden).toBe('true');
  Reflect.deleteProperty(document, 'fullscreenElement');
  document.dispatchEvent(new Event('fullscreenchange'));
  expect(host.dataset.marginFullscreenHidden).toBeUndefined();
  vi.advanceTimersByTime(1399);
  expect(pill.hidden).toBe(false);
  vi.advanceTimersByTime(1);
  expect(pill.hidden).toBe(true);
  renderer.destroy();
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
