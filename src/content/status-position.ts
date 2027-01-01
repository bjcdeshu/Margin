import { sendRuntimeMessage } from '@shared/messaging';
import type { StatusCorner } from '@shared/types';

export function defaultCorner(host: string): StatusCorner {
  return /(^|\.)(x|twitter)\.com\.?$/i.test(host) ? 'bottom-left' : 'bottom-right';
}

interface Drag {
  id: number;
  startX: number;
  startY: number;
  rect: DOMRect;
  moved: boolean;
  x: number;
  y: number;
}

/** Fixed CSS insets keep the snapped pill anchored through resize and text changes. */
export function bindStatusPosition(pill: HTMLElement, url: string) {
  const win = pill.ownerDocument.defaultView!;
  let hostname = '';
  try { hostname = new URL(url).hostname; } catch { /* detached documents */ }
  let corner = defaultCorner(hostname);
  let drag: Drag | undefined;
  let frame: number | undefined;
  let manual = false;
  const controller = new AbortController();
  const { signal } = controller;
  const store = (next?: StatusCorner) => sendRuntimeMessage<{corner?: StatusCorner}>({
    type: 'margin:status-position', hostname, corner: next,
  }).catch(() => undefined);

  function snap(next: StatusCorner) {
    corner = next;
    pill.dataset.corner = next;
    pill.style.inset = '';
    pill.style.cursor = '';
  }
  snap(corner);
  if (hostname) void store().then(result => {
    if (!manual && !signal.aborted && result?.corner) {
      corner = result.corner;
      if (!drag) snap(corner);
    }
  });

  function cancel() {
    const id = drag?.id;
    drag = undefined;
    if (frame !== undefined) win.cancelAnimationFrame(frame);
    frame = undefined;
    if (id !== undefined && pill.hasPointerCapture?.(id)) pill.releasePointerCapture(id);
    snap(corner);
  }
  function commit(next: StatusCorner) {
    manual = true;
    corner = next;
    cancel();
    if (hostname) void store(next);
  }
  function move(ev: PointerEvent) {
    if (!drag || drag.id !== ev.pointerId) return;
    const dx = ev.clientX - drag.startX;
    const dy = ev.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) <= 6) return;
    drag.moved = true;
    drag.x = Math.max(0, Math.min(win.innerWidth - drag.rect.width, drag.rect.left + dx));
    drag.y = Math.max(0, Math.min(win.innerHeight - drag.rect.height, drag.rect.top + dy));
    if (frame === undefined) frame = win.requestAnimationFrame(() => {
      frame = undefined;
      if (!drag) return;
      pill.style.cursor = 'grabbing';
      pill.style.inset = `${drag.y}px auto auto ${drag.x}px`;
    });
  }
  pill.addEventListener('pointerdown', ev => {
    if (!ev.isTrusted || drag || ev.button !== 0 || !ev.isPrimary ||
        (ev.target as Element).closest('button')) return;
    pill.setPointerCapture(ev.pointerId);
    pill.focus({ preventScroll: true });
    drag = { id: ev.pointerId, startX: ev.clientX, startY: ev.clientY,
      rect: pill.getBoundingClientRect(), moved: false, x: 0, y: 0 };
  }, { signal });
  pill.addEventListener('pointermove', ev => { if (ev.isTrusted) move(ev); }, { signal });
  pill.addEventListener('pointerup', ev => {
    if (!ev.isTrusted || drag?.id !== ev.pointerId) return;
    move(ev);
    if (!drag.moved) return cancel();
    const left = drag.x + drag.rect.width / 2 < win.innerWidth / 2;
    const top = drag.y + drag.rect.height / 2 < win.innerHeight / 2;
    commit(`${top ? 'top' : 'bottom'}-${left ? 'left' : 'right'}`);
  }, { signal });
  for (const event of ['pointercancel', 'lostpointercapture'] as const) {
    pill.addEventListener(event, ev => { if (drag?.id === ev.pointerId) cancel(); }, { signal });
  }
  win.addEventListener('resize', () => { if (drag) cancel(); }, { signal });
  pill.addEventListener('keydown', ev => {
    if (!ev.isTrusted || ev.target !== pill) return;
    const top = corner.startsWith('top');
    const left = corner.endsWith('left');
    let next: StatusCorner | undefined;
    switch (ev.key) {
      case 'Escape': if (!drag) return; break;
      case 'ArrowLeft': next = top ? 'top-left' : 'bottom-left'; break;
      case 'ArrowRight': next = top ? 'top-right' : 'bottom-right'; break;
      case 'ArrowUp': next = left ? 'top-left' : 'top-right'; break;
      case 'ArrowDown': next = left ? 'bottom-left' : 'bottom-right'; break;
      default: return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    if (next && next !== corner) commit(next);
    else cancel();
  }, { signal });
  return { cancel, destroy() { cancel(); controller.abort(); } };
}
