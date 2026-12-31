import { beforeEach, vi } from 'vitest';
import * as bridge from '../../src/youtube/bridge';

const nonce = '65521f18eac442bb80ee27442c87a041a001';
beforeEach(() => {
  // happy-dom's native sender is its internal BrowserWindow, while the
  // Vitest global window is a proxy. Simulate the browser's exact WindowProxy.
  vi.spyOn(window, 'postMessage').mockImplementation((data, target) => {
    const origin = window.location.origin;
    if (typeof target === 'string' && target !== '*' && target !== origin) return;
    setTimeout(() => window.dispatchEvent(new MessageEvent('message', {
      data, origin, source: window,
    })), 0);
  });
  vi.spyOn(bridge, 'createBridgeNonce').mockReturnValue(nonce);
});

export function postFixture(data: object, origin: string) {
  window.postMessage({ ...data, nonce }, origin);
}

export function deliverFixture(data: object) {
  window.dispatchEvent(new MessageEvent('message', {
    data: { ...data, nonce }, origin: window.location.origin, source: window,
  }));
}

// happy-dom has no browser-generated clicks. Model user input explicitly so
// .click() remains an untrusted page action in authorization tests.
export function trustedClick(button: HTMLElement) {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'isTrusted', { value: true });
  button.dispatchEvent(event);
}
