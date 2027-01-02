import { sendRuntimeMessage } from '@shared/messaging';
import type { StatusCorner } from '@shared/types';

const DEFAULT_POSITION: StatusCorner = 'bottom-center';

// Compare actual slot centers, not just quadrants: the lower middle also
// wins for drops near the center of a wide, shallow viewport.
function nearestPosition(drag: Drag, win: Window): StatusCorner {
  const width = Math.max(0, win.innerWidth - drag.rect.width - 36);
  const height = Math.max(0, win.innerHeight - drag.rect.height - 36);
  const x = drag.x - 18;
  const y = drag.y - 18;
  const slots: [StatusCorner, number, number][] = [
    ['bottom-center', width / 2, height], ['bottom-left', 0, height],
    ['bottom-right', width, height], ['top-left', 0, 0], ['top-right', width, 0],
  ];
  let best: StatusCorner = DEFAULT_POSITION;
  let distance = Infinity;
  for (const [slot, sx, sy] of slots) {
    const d = (x - sx) ** 2 + (y - sy) ** 2;
    if (d < distance) { best = slot; distance = d; }
  }
  return best;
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
  const view = pill.ownerDocument.defaultView;
  if (!view) return { cancel() {}, destroy() {} };
  const win = view;
  let hostname = '';
  try { hostname = new URL(url).hostname; } catch { /* detached documents */ }
  let corner: StatusCorner = DEFAULT_POSITION;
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
    delete pill.dataset.dragging;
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
      pill.dataset.dragging = 'true';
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
    commit(nearestPosition(drag, win));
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
      case 'ArrowLeft': next = top ? 'top-left' : corner === 'bottom-right' ? DEFAULT_POSITION : 'bottom-left'; break;
      case 'ArrowRight': next = top ? 'top-right' : corner === 'bottom-left' ? DEFAULT_POSITION : 'bottom-right'; break;
      case 'ArrowUp': next = left ? 'top-left' : 'top-right'; break;
      case 'ArrowDown': next = top ? (left ? 'bottom-left' : 'bottom-right') : corner; break;
      default: return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    if (next && next !== corner) commit(next);
    else cancel();
  }, { signal });
  return { cancel, destroy() { cancel(); controller.abort(); } };
}
