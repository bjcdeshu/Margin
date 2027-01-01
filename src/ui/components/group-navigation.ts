import type { JSX } from 'preact';

/** Roving focus with automatic activation. Keep pointer and keyboard commits identical. */
export function navigateGroup(event: JSX.TargetedKeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
  const { key, currentTarget, target } = event;
  if (!(target instanceof HTMLButtonElement)) return;
  if (!['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
  const buttons = Array.from(currentTarget.querySelectorAll<HTMLButtonElement>(
    'button[role="tab"], button[role="radio"]',
  )).filter((button) => !button.disabled);
  const index = buttons.indexOf(target);
  if (index < 0) return;
  event.preventDefault();
  const step = key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1;
  const next = key === 'Home' ? buttons[0]
    : key === 'End' ? buttons[buttons.length - 1]
    : buttons[(index + step + buttons.length) % buttons.length];
  if (next !== target) {
    next.focus();
    next.click();
  }
}
