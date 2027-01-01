/** happy-dom fixture only. Real browsers expose an unforgeable isTrusted. */
export function dispatchTrusted(target: EventTarget, event: Event = new MouseEvent('click', { bubbles: true })) {
  Object.defineProperty(event, 'isTrusted', { value: true });
  return target.dispatchEvent(event);
}
