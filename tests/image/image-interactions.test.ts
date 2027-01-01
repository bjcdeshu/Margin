import { afterEach, describe, expect, it, vi } from 'vitest';
import * as messaging from '@shared/messaging';
import { createDefaultMarginConfig } from '@shared/constants';
import { resetMemoryStorageForTests, saveMarginConfig } from '@shared/storage';
import type { TranslateImageResponse } from '@shared/types';
import {
  initMarginImageTranslator,
  mountVisionImageOverlay,
  type MountedImageOverlayController,
} from '../../src/media/image-entry';

const response = {
  ok: true,
  regions: [{ box: [100, 100, 300, 500], src: 'Private OCR', trans: '译文' }],
} as TranslateImageResponse;

function image() {
  const img = document.createElement('img');
  img.src = 'data:image/png;base64,ZmFrZQ==';
  document.body.append(img);
  const rect = vi.spyOn(img, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 400, 300));
  return { img, rect };
}

function dispatch(target: EventTarget, type: string, trusted: boolean) {
  const ev = new PointerEvent(type, { bubbles: true, composed: true, ctrlKey: true });
  Object.defineProperty(ev, 'isTrusted', { value: trusted });
  target.dispatchEvent(ev);
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const overlays: MountedImageOverlayController[] = [];
function mount(targetImg: HTMLImageElement, onClose?: () => void) {
  const ctrl = mountVisionImageOverlay({
    targetImg, response, uiColorMode: 'paper', interfaceLang: 'en', onClose,
  });
  overlays.push(ctrl);
  return ctrl;
}

describe('image interaction boundaries and shared layout', () => {
  afterEach(() => {
    for (const ctrl of overlays.splice(0)) ctrl.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it('only sends a trusted click for the current image and pill, never a forged or stale event', async () => {
    resetMemoryStorageForTests();
    await saveMarginConfig(createDefaultMarginConfig());
    const rpc = vi.spyOn(messaging, 'requestImageTranslation').mockResolvedValue(response);
    const attach = vi.spyOn(Element.prototype, 'attachShadow');
    const { img, rect } = image();
    const stop = initMarginImageTranslator({ forceProductionMode: true });
    try {
      await nextTurn();
      dispatch(img, 'pointerover', false);
      expect(rect).not.toHaveBeenCalled();
      dispatch(img, 'pointerover', true);
      const stale = attach.mock.results[0].value as ShadowRoot;
      expect(stale.host.shadowRoot).toBeNull();
      stale.host.remove();
      dispatch(img, 'pointerover', true);
      const shadow = attach.mock.results[1].value as ShadowRoot;
      const pill = shadow.querySelector('button')!;
      expect(pill.getAttribute('aria-label')).toBe(pill.textContent);
      expect(shadow.querySelector('style')?.textContent).toContain('.pill:focus-visible');
      document.body.append(stale.host);
      dispatch(stale.querySelector('button')!, 'click', true);
      dispatch(pill, 'click', false);
      await nextTurn();
      expect(rpc).not.toHaveBeenCalled();
      expect(pill.hidden).toBe(false);

      img.src = 'data:image/png;base64,Y2hhbmdlZA==';
      dispatch(pill, 'click', true);
      await nextTurn();
      expect(rpc).not.toHaveBeenCalled();
      dispatch(img, 'pointerover', true);
      dispatch(pill, 'click', true);
      dispatch(pill, 'click', true);
      await nextTurn();
      expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ imageDataUrl: img.src }));
      const host = document.querySelector('[data-margin-injected="image-overlay"]')!;
      expect(host.shadowRoot).toBeNull();
      expect(host.textContent).toBe('');
      expect((attach.mock.results[2].value as ShadowRoot).querySelector('.mv-region-src')?.textContent)
        .toBe('Private OCR');
    } finally {
      stop();
    }
  });

  it('ignores a stale context-menu URL and a target replaced during capture before billing', async () => {
    const addListener = vi.fn();
    vi.stubGlobal('chrome', {
      runtime: { id: 'ours', onMessage: { addListener, removeListener: vi.fn() } },
    });
    const rpc = vi.spyOn(messaging, 'requestImageTranslation').mockResolvedValue(response);
    const { img } = image();
    img.width = 400;
    img.height = 300;
    const stop = initMarginImageTranslator();
    try {
      const send = addListener.mock.calls[0][0];
      const type = 'margin:cmd:translate-context-image';
      send({ type, srcUrl: img.src });
      send({ type, srcUrl: 'data:image/png;base64,c3RhbGU=' }, { id: 'ours' });
      window.dispatchEvent(new CustomEvent(type, { detail: { srcUrl: img.src } }));
      await nextTurn();
      expect(rpc).not.toHaveBeenCalled();
      send({ type, srcUrl: img.src }, { id: 'ours' });
      await Promise.resolve();
      expect(document.querySelector('[data-margin-host="image-hover-pill"]')).not.toBeNull();
      img.remove();
      await nextTurn();
      expect(rpc).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('keeps OCR private and only allows current toolbar controls to change state', () => {
    const { img } = image();
    const close = vi.fn();
    const old = mount(img, close);
    const ctrl = mount(img);
    expect(close).toHaveBeenCalledOnce();
    expect(old.host.isConnected).toBe(false);
    expect(ctrl.host.shadowRoot).toBeNull();
    const root = ctrl.shadowRoot;
    expect(root.mode).toBe('closed');
    const compare = root.querySelector('[data-role="mode-compare"]')!;
    const hide = root.querySelector('[data-role="close"]')!;
    expect(hide.getAttribute('aria-label')).toBe('Close image translation');
    expect(root.querySelector('style')?.textContent).toContain('.mv-btn:focus-visible');
    dispatch(compare, 'click', false);
    dispatch(hide, 'click', false);
    expect(ctrl.host.isConnected).toBe(true);
    expect(compare.getAttribute('aria-pressed')).toBe('false');
    dispatch(compare, 'click', true);
    expect(compare.getAttribute('aria-pressed')).toBe('true');
    expect(root.querySelector('[data-role="mode-overlay"]')?.getAttribute('aria-pressed')).toBe('false');
    dispatch(hide, 'click', true);
    expect(ctrl.host.isConnected).toBe(false);
  });

  it('shares observers and a single read-before-write frame, skips unchanged styles and cancels on teardown', () => {
    const resize = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    const removal = { observe: vi.fn(), disconnect: vi.fn() };
    const resizeCtor = vi.fn((_notify: () => void) => resize);
    const removalCtor = vi.fn((_notify: (records: unknown[]) => void) => removal);
    vi.stubGlobal('ResizeObserver', resizeCtor);
    vi.stubGlobal('MutationObserver', removalCtor);
    const listen = vi.spyOn(window, 'addEventListener');
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    const a = image();
    const b = image();
    const first = mount(a.img);
    const second = mount(b.img);
    expect(listen.mock.calls.filter(([type]) => type === 'scroll')).toHaveLength(1);
    expect(listen.mock.calls.filter(([type]) => type === 'resize')).toHaveLength(1);
    expect(resizeCtor).toHaveBeenCalledOnce();
    expect(removalCtor).toHaveBeenCalledOnce();
    expect(resize.observe).toHaveBeenCalledTimes(2);
    const write = vi.spyOn(first.host.style, 'setProperty');
    const unchanged = vi.spyOn(second.host.style, 'setProperty');
    a.rect.mockReturnValue(new DOMRect(30, 40, 500, 600));
    window.dispatchEvent(new Event('scroll'));
    window.dispatchEvent(new Event('resize'));
    const [notifyResize] = resizeCtor.mock.calls[0];
    notifyResize();
    expect(frame).toHaveBeenCalledOnce();
    expect(a.rect).toHaveBeenCalledOnce();
    frame.mock.calls[0][0](12);
    expect(a.rect).toHaveBeenCalledTimes(2);
    expect(b.rect).toHaveBeenCalledTimes(2);
    expect(b.rect.mock.invocationCallOrder[1]).toBeLessThan(write.mock.invocationCallOrder[0]);
    expect(unchanged).not.toHaveBeenCalled();
    expect(first.host.style.top).toBe('40px');
    expect(first.shadowRoot.querySelector<HTMLElement>('.mv-region')?.style.width).toBe('200px');
    first.host.remove();
    const [notifyRemoval] = removalCtor.mock.calls[0];
    notifyRemoval([{ removedNodes: [first.host] }]);
    expect(resize.unobserve).toHaveBeenCalledWith(a.img);
    expect(removal.disconnect).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('scroll'));
    second.destroy();
    expect(cancel).toHaveBeenCalledWith(0);
    expect(removal.disconnect).toHaveBeenCalledOnce();
    expect(resize.disconnect).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('scroll'));
    expect(frame).toHaveBeenCalledTimes(2);
  });
});
