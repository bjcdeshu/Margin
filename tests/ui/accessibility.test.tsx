import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultMarginConfig } from '@shared/constants';
import { resetMemoryStorageForTests, saveMarginConfig } from '@shared/storage';
import { OptionsApp } from '../../src/ui/options/OptionsApp';
import { PopupApp } from '../../src/ui/popup/PopupApp';

const root = document.createElement('div');

async function flushStorage() {
  await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
}

function checkControls() {
  for (const field of root.querySelectorAll('input, textarea, select, button')) {
    const label = field.id ? root.querySelector(`label[for="${field.id}"]`) : null;
    const name = field.getAttribute('aria-label') || label?.textContent ||
      field.closest('label')?.textContent || (field.tagName === 'BUTTON' && field.textContent);
    expect(Boolean(name && name.trim()), `Missing label for ${field.className}`).toBe(true);
  }
  for (const group of root.querySelectorAll('[role=tablist], [role=radiogroup]')) {
    expect(group.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
  }
}

async function navigate(group: Element, key: string, expected: number) {
  const items = group.querySelectorAll('button');
  const current = group.querySelector<HTMLButtonElement>('button[tabindex="0"]')!;
  current.focus();
  await act(async () => {
    current.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
  const selected = items[expected];
  expect(document.activeElement).toBe(selected);
  expect(selected.tabIndex).toBe(0);
  if (group.getAttribute('role') === 'tablist') {
    expect(selected.getAttribute('aria-selected')).toBe('true');
    const panel = document.getElementById(selected.getAttribute('aria-controls')!);
    expect(panel?.getAttribute('aria-labelledby')).toBe(selected.id);
  } else {
    expect(selected.getAttribute('aria-checked')).toBe('true');
  }
}

describe('extension page accessibility', () => {
  beforeEach(async () => {
    resetMemoryStorageForTests();
    document.body.appendChild(root);
    const config = createDefaultMarginConfig();
    config.interfaceLang = 'en';
    config.webpage.theme = 'mask';
    config.providers.extra = {
      ...config.providers['google-free'], id: 'extra', name: 'Extra',
      protocol: 'openai-chat', preset: 'openai',
    };
    config.providerOrder = ['google-free', 'extra'];
    await saveMarginConfig(config);
  });
  afterEach(() => {
    render(null, root);
    root.remove();
  });

  it('wraps the main and nested tablists and labels controls on all six settings panels', async () => {
    await act(async () => { render(<OptionsApp />, root); });
    await flushStorage();
    expect(document.documentElement.lang).toBe('en');
    const rail = root.querySelector('.mp-nav-rail')!;
    checkControls();
    await navigate(rail, 'ArrowLeft', 5);
    checkControls();
    await navigate(rail, 'ArrowRight', 0);
    await navigate(rail, 'ArrowRight', 1);
    const providers = root.querySelector('.mp-provider-list')!;
    await navigate(providers, 'ArrowDown', 1);
    checkControls();
    const reveal = root.querySelector<HTMLButtonElement>('[data-testid=toggle-reveal-keys-btn]')!;
    expect(reveal.getAttribute('aria-pressed')).toBe('false');
    await act(async () => { reveal.click(); });
    expect(reveal.getAttribute('aria-pressed')).toBe('true');
    checkControls();
    await navigate(rail, 'ArrowRight', 2);
    checkControls();
    await navigate(rail, 'ArrowRight', 3);
    await navigate(root.querySelector('.mp-roster-bar')!, 'ArrowRight', 1);
    checkControls();
    await navigate(rail, 'ArrowRight', 4);
    checkControls();
    await navigate(rail, 'Home', 0);
  });

  it('changes the document language via segmented navigation and announces saved edits', async () => {
    await act(async () => { render(<OptionsApp />, root); });
    await flushStorage();
    const group = root.querySelector('[aria-label="Interface Language"]')!;
    await navigate(group, 'ArrowRight', 0);
    expect(document.documentElement.lang).toBe('zh-CN');
    const live = root.querySelector('.mp-savebar [aria-live=polite]')!;
    expect(live.textContent).toContain('有未保存更改');
    await act(async () => { root.querySelector<HTMLButtonElement>('[data-testid=options-save-btn]')!.click(); });
    await flushStorage();
    expect(live.textContent).toContain('已保存');
  });

  it('exposes popup pressed states, save feedback, errors and external language changes', async () => {
    await act(async () => {
      render(<PopupApp initialActiveTab={{ url: 'https://example.com' }}
        initialPageState={{ active: true, maskRevealed: true, lastError: 'Failed',
          translatedBlocks: 1, inFlightBlocks: 0 }} />, root);
    });
    await flushStorage();
    expect(document.documentElement.lang).toBe('en');
    checkControls();
    for (const id of ['popup-toggle-page', 'popup-toggle-mask']) {
      expect(root.querySelector(`[data-testid=${id}]`)?.getAttribute('aria-pressed')).toBe('true');
    }
    expect(root.querySelector('[role=alert][aria-live=assertive]')?.textContent).toBe('Failed');
    expect(root.querySelector('[role=status][aria-live=polite]')).toBeTruthy();
    await act(async () => { await saveMarginConfig(createDefaultMarginConfig()); });
    expect(document.documentElement.lang).toBe('zh-CN');
  });
});
