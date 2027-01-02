import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultMarginConfig } from '@shared/constants';
import {
  getMarginConfig,
  resetMemoryStorageForTests,
  saveMarginConfig,
} from '@shared/storage';
import type {
  DiagnosticSnapshot,
  TranslateBatchRequest,
  TranslateBatchResponse,
} from '@shared/types';
import { syncFullscreenFloatingVisibility } from '../../src/content/renderer';
import {
  SELECTION_POPOVER_CSS,
  SelectionPopover,
} from '../../src/content/selection-popover';

// happy-dom lacks browser-generated input. Mark only the user gestures under test.
function dispatchTrusted(target: EventTarget, event: Event = new MouseEvent('click', { bubbles: true })) {
  Object.defineProperty(event, 'isTrusted', { value: true });
  target.dispatchEvent(event);
}

function mockSelectionDiag(): DiagnosticSnapshot {
  return {
    schemaVersion: 1,
    product: 'Margin',
    version: '2.0.0',
    time: new Date().toISOString(),
    scene: 'selection',
    codec: 'yaml',
    provider: {
      id: 'google-free',
      preset: 'google-free',
      protocol: 'google-web',
      endpointOrigin: 'https://translate.googleapis.com',
      endpointPath: '/translate_a/single',
      model: 'gtx',
    },
    parameters: {
      temperatureTrace: 'omitted-default',
      thinkingMode: 'provider-default',
      stream: false,
    },
    httpStatus: 200,
    kind: 'ok',
    retryable: false,
    attempts: 1,
    latencyMs: 30,
  };
}

describe('selection-popover: Shadow isolation, trigger modes, <a> link safety, window.blur, Pin/Copy & drag release', () => {
  beforeEach(() => {
    resetMemoryStorageForTests();
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    document.title = 'Selection Test Page';
    window.getSelection()?.removeAllRanges();
  });

  it('enforces Shadow DOM host reset and px-only sizing (zero rem units)', () => {
    expect(SELECTION_POPOVER_CSS).toContain('all: initial !important');
    expect(SELECTION_POPOVER_CSS).toContain('font-size: 16px !important');
    // Verify no `rem` units appear anywhere in SELECTION_POPOVER_CSS
    expect(SELECTION_POPOVER_CSS).not.toMatch(/\d(?:\.\d+)?rem\b/);
  });

  it('rejects forged selections, stale triggers, clipboard and glossary actions in a closed root', async () => {
    const config = createDefaultMarginConfig();
    config.selection.enabled = true;
    config.selection.triggerMode = 'instant';
    const transport = vi.fn(async (req: TranslateBatchRequest): Promise<TranslateBatchResponse> => ({
      ok: true, requestId: req.requestId, providerId: 'google-free', model: 'gtx',
      items: [{ id: 1, trans: '译文' }], diagnostic: mockSelectionDiag(),
    }));
    const clipboardWrite = vi.fn(async () => {});
    const popover = new SelectionPopover({ config, transport, clipboardWrite });
    popover.mount();
    try {
      const text = document.createElement('p');
      text.textContent = 'Untrusted selection';
      document.body.append(text);
      const range = document.createRange();
      range.selectNodeContents(text);
      window.getSelection()!.addRange(range);
      text.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      expect(popover.state).toBe('closed');
      expect(transport).not.toHaveBeenCalled();

      config.selection.triggerMode = 'dot';
      dispatchTrusted(text, new PointerEvent('pointerup', { bubbles: true }));
      const stale = popover.getShadowRoot()!;
      expect(stale.host.shadowRoot).toBeNull();
      stale.host.remove();
      popover.presentForSelection('CurrentTerm', { x: 4, y: 4 });
      document.body.append(stale.host);
      stale.host.removeAttribute('hidden');
      stale.querySelector<HTMLElement>('.trigger-dot')!.style.display = 'inline-flex';
      dispatchTrusted(stale.querySelector('.trigger-dot')!);
      const root = popover.getShadowRoot()!;
      const dot = root.querySelector<HTMLButtonElement>('.trigger-dot')!;
      dot.click();
      expect(transport).not.toHaveBeenCalled();
      dispatchTrusted(dot);
      await Promise.resolve();
      expect(transport).toHaveBeenCalledTimes(1);
      expect(popover.currentTranslation).toBe('译文');
      const action = (name: string) =>
        root.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
      action('copy').click();
      expect(clipboardWrite).not.toHaveBeenCalled();
      const collect = action('collect-glossary');
      collect.click();
      expect(collect.getAttribute('aria-expanded')).toBe('false');
      dispatchTrusted(collect);
      const input = root.querySelector('input')!;
      expect(input.getAttribute('aria-label')).toBeTruthy();
      expect(action('close').getAttribute('aria-label')).toBeTruthy();
      expect(SELECTION_POPOVER_CSS).toContain('.glossary-save-btn:focus-visible');
      const save = vi.spyOn(popover, 'saveGlossaryEntry');
      action('glossary-save').click();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      dispatchTrusted(input, new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));
      expect(save).not.toHaveBeenCalled();
      dispatchTrusted(input, new KeyboardEvent('keydown', { key: 'Enter' }));
      expect(save).toHaveBeenCalledOnce();
      await expect(save.mock.results[0].value).resolves.toBe(true);
      expect((await getMarginConfig()).glossary).toContainEqual(
        expect.objectContaining({ k: 'CurrentTerm', v: '译文' }),
      );
      input.focus();
      dispatchTrusted(input, new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
      expect(popover.state).toBe('card');
      expect(collect.getAttribute('aria-expanded')).toBe('false');
      expect(root.activeElement).toBe(collect);
    } finally {
      popover.destroy();
    }
  });

  it('supports off, icon, dot, and instant trigger modes, Pin toggle, Copy button, and NEVER closes on window.blur', async () => {
    const config = createDefaultMarginConfig();
    config.selection.enabled = true;
    config.selection.triggerMode = 'icon';

    let copiedClipboard = '';
    const popover = new SelectionPopover({
      config,
      clipboardWrite: async (text) => {
        copiedClipboard = text;
      },
      transport: async (req): Promise<TranslateBatchResponse> => ({
        ok: true,
        requestId: req.requestId,
        providerId: 'google-free',
        model: 'gtx',
        items: [{ id: 1, trans: `精选译文：${req.items[0]?.text}` }],
        diagnostic: mockSelectionDiag(),
      }),
    });
    popover.mount();

    // 1. `icon` mode presents trigger icon first
    popover.presentForSelection('Quiet editorial typography', { x: 120, y: 140 });
    expect(popover.state).toBe('trigger');
    const shadow = popover.getShadowRoot()!;
    const iconBtn = shadow.querySelector(
      '[data-part="trigger-icon"]',
    ) as HTMLButtonElement;
    const dotBtn = shadow.querySelector(
      '[data-part="trigger-dot"]',
    ) as HTMLButtonElement;
    expect(iconBtn.style.display).toBe('inline-flex');
    expect(dotBtn.style.display).toBe('none');

    // Click icon -> opens card and translates
    dispatchTrusted(iconBtn);
    await new Promise((r) => setTimeout(r, 10));
    expect(popover.state).toBe('card');
    expect(popover.currentTranslation).toBe(
      '精选译文：Quiet editorial typography',
    );

    // 2. Dispatching `window.blur` MUST NOT close the popover!
    dispatchTrusted(window, new Event('blur'));
    expect(popover.state).toBe('card');

    // 3. Copy button copies translation to clipboard
    const copyBtn = shadow.querySelector(
      '[data-action="copy"]',
    ) as HTMLButtonElement;
    dispatchTrusted(copyBtn);
    await new Promise((r) => setTimeout(r, 10));
    expect(copiedClipboard).toBe('精选译文：Quiet editorial typography');
    expect(copyBtn.getAttribute('data-copied')).toBe('true');

    // 4. Pin toggle keeps card open on outside pointerdown & Escape
    const pinBtn = shadow.querySelector(
      '[data-action="pin"]',
    ) as HTMLButtonElement;
    dispatchTrusted(pinBtn);
    expect(popover.isPinned).toBe(true);

    dispatchTrusted(document.body, new PointerEvent('pointerdown', { bubbles: true }));
    dispatchTrusted(window, new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(popover.state).toBe('card');

    // Unpin -> outside pointerdown closes cleanly
    dispatchTrusted(pinBtn);
    expect(popover.isPinned).toBe(false);
    dispatchTrusted(document.body, new PointerEvent('pointerdown', { bubbles: true }));
    expect(popover.state).toBe('closed');

    // 5. `dot` mode & `instant` mode & `off` mode
    const dotCfg = structuredClone(config);
    dotCfg.selection.triggerMode = 'dot';
    popover.updateConfig(dotCfg);
    popover.presentForSelection('Dot trigger phrase', { x: 80, y: 90 });
    expect(popover.state).toBe('trigger');
    expect(dotBtn.style.display).toBe('inline-flex');
    expect(iconBtn.style.display).toBe('none');

    const instantCfg = structuredClone(config);
    instantCfg.selection.triggerMode = 'instant';
    popover.updateConfig(instantCfg);
    popover.presentForSelection('Instant phrase', { x: 80, y: 90 });
    await new Promise((r) => setTimeout(r, 10));
    expect(popover.state).toBe('card');
    expect(popover.currentTranslation).toBe('精选译文：Instant phrase');

    const offCfg = structuredClone(config);
    offCfg.selection.triggerMode = 'off';
    popover.updateConfig(offCfg);
    expect(popover.state).toBe('closed');

    popover.destroy();
  });

  it('allows selecting text inside <a href> links without navigating while preserving normal link clicks', () => {
    const config = createDefaultMarginConfig();
    config.selection.enabled = true;
    config.selection.triggerMode = 'icon';

    let fakeNow = 5000;
    const popover = new SelectionPopover({
      config,
      now: () => fakeNow,
      transport: async (req) => ({
        ok: true,
        requestId: req.requestId,
        providerId: 'google-free',
        model: 'gtx',
        items: [{ id: 1, trans: '链接内译文' }],
        diagnostic: mockSelectionDiag(),
      }),
    });
    popover.mount();

    const link = document.createElement('a');
    link.href = 'https://example.com/article';
    link.textContent = 'Read the complete distributed systems paper';
    document.body.appendChild(link);

    // A) Normal click with collapsed selection -> NOT prevented
    dispatchTrusted(link, new PointerEvent('pointerdown', { bubbles: true }));
    dispatchTrusted(link, new PointerEvent('pointerup', { bubbles: true }));
    const normalClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    dispatchTrusted(link, normalClick);
    expect(normalClick.defaultPrevented).toBe(false);

    // B) Drag-selecting text inside `<a href>` -> opens trigger AND prevents synthetic click navigation!
    const range = document.createRange();
    range.selectNodeContents(link);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    dispatchTrusted(link,
      new PointerEvent('pointerdown', { bubbles: true, clientX: 20, clientY: 20 }),
    );
    fakeNow += 80;
    dispatchTrusted(link,
      new PointerEvent('pointerup', { bubbles: true, clientX: 160, clientY: 20 }),
    );

    expect(popover.state).toBe('trigger');

    fakeNow += 10;
    const postSelectClick = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    dispatchTrusted(link, postSelectClick);
    expect(postSelectClick.defaultPrevented).toBe(true);

    popover.destroy();
  });

  it.each(['lostpointercapture', 'blur', 'close'])('ends only the captured header drag on %s', end => {
    const config = createDefaultMarginConfig();
    config.selection.enabled = true;
    config.selection.triggerMode = 'instant';
    const popover = new SelectionPopover({ config, transport: () => new Promise(() => {}) });
    popover.mount();
    try {
      popover.presentForSelection('First', { x: 10, y: 10 });
      const header = popover.getShadowRoot()!.querySelector<HTMLElement>('.card-header')!;
      header.setPointerCapture = vi.fn();
      header.hasPointerCapture = () => true;
      header.releasePointerCapture = vi.fn();
      dispatchTrusted(header, new PointerEvent('pointerdown', { pointerId: 7 }));
      expect(header.setPointerCapture).toHaveBeenCalledWith(7);
      dispatchTrusted(window, new PointerEvent('pointerup', { pointerId: 8 }));
      expect(popover.isDragging).toBe(true);
      if (end === 'close') popover.close();
      else if (end === 'blur') window.dispatchEvent(new Event('blur'));
      else dispatchTrusted(header, new PointerEvent(end, { pointerId: 7 }));
      expect(popover.isDragging).toBe(false);
      expect(header.releasePointerCapture).toHaveBeenCalledWith(7);
      expect(popover.state).toBe(end === 'close' ? 'closed' : 'card');
      window.dispatchEvent(new Event('blur'));
      expect(header.releasePointerCapture).toHaveBeenCalledTimes(1);
    } finally {
      popover.destroy();
    }
  });

  it.each(['close', 'destroy', 'replace', 'reopen'])('discards pending glossary feedback on %s', action => {
    const config = createDefaultMarginConfig();
    config.selection.enabled = true;
    config.selection.triggerMode = 'instant';
    const popover = new SelectionPopover({ config, transport: () => new Promise(() => {}) });
    popover.mount();
    popover.presentForSelection('First', { x: 10, y: 10 });
    expect(popover.toggleGlossaryEditor()).toBe(true);
    const save = popover.saveGlossaryEntry();
    if (action === 'close') popover.close();
    if (action === 'destroy') popover.destroy();
    if (action === 'reopen') popover.toggleGlossaryEditor();
    if (action !== 'reopen') popover.presentForSelection('Second', { x: 20, y: 20 });
    expect(popover.toggleGlossaryEditor()).toBe(true);
    return save.then(saved => {
      expect(saved).toBe(true);
      expect(popover['glossaryFeedbackTimer']).toBeNull();
      expect(popover['glossaryStatusEl']?.hidden).toBe(true);
      expect(popover['glossaryEditorOpen']).toBe(true);
    }).finally(() => popover.destroy());
  });

  it('releases card header dragging on both window pointerup and window pointercancel, and hides during fullscreen', async () => {
    const config = createDefaultMarginConfig();
    config.selection.enabled = true;
    config.selection.triggerMode = 'instant';

    const popover = new SelectionPopover({
      config,
      transport: async (req) => ({
        ok: true,
        requestId: req.requestId,
        providerId: 'google-free',
        model: 'gtx',
        items: [{ id: 1, trans: '可拖拽卡片译文' }],
        diagnostic: mockSelectionDiag(),
      }),
    });
    popover.mount();

    popover.presentForSelection('Draggable text', { x: 50, y: 50 });
    await new Promise((r) => setTimeout(r, 10));

    const shadow = popover.getShadowRoot()!;
    const header = shadow.querySelector('[data-part="card-header"]') as HTMLElement;
    const card = shadow.querySelector('[data-part="card"]') as HTMLElement;

    // 1. Drag and release via window `pointerup`
    dispatchTrusted(header,
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        clientX: 60,
        clientY: 60,
      }),
    );
    expect(popover.isDragging).toBe(true);

    dispatchTrusted(window,
      new PointerEvent('pointermove', { clientX: 160, clientY: 130 }),
    );
    expect(parseFloat(card.style.left)).toBeGreaterThan(50);

    dispatchTrusted(window, new PointerEvent('pointerup'));
    expect(popover.isDragging).toBe(false);

    // 2. Drag and release via window `pointercancel`
    dispatchTrusted(header,
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        clientX: 160,
        clientY: 130,
      }),
    );
    expect(popover.isDragging).toBe(true);

    dispatchTrusted(window, new PointerEvent('pointercancel'));
    expect(popover.isDragging).toBe(false);

    // 3. Auto-hide floating Margin popovers when document.fullscreenElement is active
    const host = document.querySelector(
      '[data-margin-host="selection-popover"]',
    ) as HTMLElement;
    expect(host.hasAttribute('data-margin-fullscreen-hidden')).toBe(false);

    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      value: document.body,
    });
    syncFullscreenFloatingVisibility(document);
    expect(host.getAttribute('data-margin-fullscreen-hidden')).toBe('true');

    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      value: null,
    });
    syncFullscreenFloatingVisibility(document);
    expect(host.hasAttribute('data-margin-fullscreen-hidden')).toBe(false);

    popover.destroy();
  });

  it('passes pageContext in selection TranslateBatchRequest and supports + 存术语 quick-collect (Mapped + Keep-Original upsert & invalidated context guard)', async () => {
    const config = createDefaultMarginConfig();
    config.selection.enabled = true;
    config.selection.triggerMode = 'instant';
    config.uiColorMode = 'night';
    await saveMarginConfig(config);

    document.title = 'Scaling Laws for Compute-Optimal LLMs';
    const capturedRequests: TranslateBatchRequest[] = [];

    const popover = new SelectionPopover({
      config,
      getUrl: () => 'https://arxiv.org/abs/2203.15556',
      transport: async (req): Promise<TranslateBatchResponse> => {
        capturedRequests.push(req);
        return {
          ok: true,
          requestId: req.requestId,
          providerId: 'google-free',
          model: 'gtx',
          items: [{ id: 1, trans: '上下文窗口' }],
          diagnostic: mockSelectionDiag(),
        };
      },
    });
    popover.mount();

    // 1. Short crisp term (<= 80 chars) shows `+ 存术语` and passes arxiv.org pageContext
    popover.presentForSelection('Context Window', { x: 100, y: 120 });
    await new Promise((r) => setTimeout(r, 15));

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]?.context?.domain).toBe('arxiv.org');
    expect(capturedRequests[0]?.context?.title).toBe(
      'Scaling Laws for Compute-Optimal LLMs',
    );
    expect(capturedRequests[0]?.context?.styleGuide).toContain(
      'Academic & research',
    );

    const host = document.querySelector(
      '[data-margin-host="selection-popover"]',
    ) as HTMLElement;
    expect(host.getAttribute('data-display-mode')).toBe('night');

    const shadow = popover.getShadowRoot()!;
    const collectBtn = shadow.querySelector(
      '[data-action="collect-glossary"]',
    ) as HTMLButtonElement;
    const editorRow = shadow.querySelector(
      '[data-part="glossary-editor"]',
    ) as HTMLElement;
    const sourceLabel = shadow.querySelector(
      '[data-part="glossary-source"]',
    ) as HTMLElement;
    const targetInput = shadow.querySelector(
      '[data-part="glossary-target-input"]',
    ) as HTMLInputElement;
    const keepOrigBtn = shadow.querySelector(
      '[data-action="glossary-keep-original"]',
    ) as HTMLButtonElement;
    const saveBtn = shadow.querySelector(
      '[data-action="glossary-save"]',
    ) as HTMLButtonElement;
    const statusEl = shadow.querySelector(
      '[data-part="glossary-status"]',
    ) as HTMLElement;

    expect(collectBtn.hidden).toBe(false);
    expect(editorRow.hidden).toBe(true);

    // 2. Click `+ 存术语` -> opens compact editor pre-filled with current translation, save Mapped entry
    dispatchTrusted(collectBtn);
    expect(editorRow.hidden).toBe(false);
    expect(sourceLabel.textContent).toBe('Context Window');
    expect(targetInput.value).toBe('上下文窗口');
    expect(keepOrigBtn.getAttribute('aria-pressed')).toBe('false');

    targetInput.value = '上下文视窗';
    dispatchTrusted(targetInput, new Event('input', { bubbles: true }));
    dispatchTrusted(saveBtn);
    await new Promise((r) => setTimeout(r, 15));

    expect(statusEl.textContent).toBe('已存入术语库 ✓');
    expect(collectBtn.textContent).toBe('已存入术语库 ✓');

    const afterMapped = await getMarginConfig();
    const mappedMatches = afterMapped.glossary.filter(
      (g) => g.k.toLowerCase() === 'context window' && !g.domain,
    );
    expect(mappedMatches).toHaveLength(1);
    expect(mappedMatches[0]).toMatchObject({
      k: 'Context Window',
      v: '上下文视窗',
      enabled: true,
      group: 'custom',
    });

    // 3. Re-select case-variant `context window`, click `保留原文` -> sets target to "" and updates existing entry without duplicating!
    popover.presentForSelection('context window', { x: 100, y: 120 });
    await new Promise((r) => setTimeout(r, 15));

    dispatchTrusted(collectBtn);
    dispatchTrusted(keepOrigBtn);
    expect(targetInput.value).toBe('');
    expect(keepOrigBtn.getAttribute('aria-pressed')).toBe('true');

    dispatchTrusted(saveBtn);
    await new Promise((r) => setTimeout(r, 15));

    const afterKeepOrig = await getMarginConfig();
    const keepOrigMatches = afterKeepOrig.glossary.filter(
      (g) => g.k.toLowerCase() === 'context window' && !g.domain,
    );
    expect(keepOrigMatches).toHaveLength(1);
    expect(keepOrigMatches[0]).toMatchObject({
      k: 'context window',
      v: '',
      enabled: true,
      group: 'custom',
    });

    // 4. Long selections (> 80 chars) hide `+ 存术语` cleanly
    popover.presentForSelection('Long passage selection '.repeat(5), {
      x: 100,
      y: 120,
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(collectBtn.hidden).toBe(true);
    expect(editorRow.hidden).toBe(true);
    expect(capturedRequests[0]?.priority).toBe(-1);

    popover.destroy();
  });

  it('renders proportional shimmer skeleton, streams partial: true tokens live via chrome.runtime.connect with VIP priority (-1), and falls back cleanly when stream port is absent', async () => {
    const config = createDefaultMarginConfig();
    config.selection.enabled = true;
    config.selection.triggerMode = 'instant';

    // Part A: Shimmer skeleton (1 line < 80 chars, 2 lines >= 80 chars) + partial: true live Text node streaming
    let emitItem!: (item: { id: number; trans: string; partial?: boolean }) => void;
    let finishTransport!: (res: TranslateBatchResponse) => void;

    const streamingPopover = new SelectionPopover({
      config,
      transport: (req, callbacks) => {
        expect(req.priority).toBe(-1);
        emitItem = (item) => callbacks.onItemReady?.(item);
        return new Promise<TranslateBatchResponse>((resolve) => {
          finishTransport = resolve;
        });
      },
    });
    streamingPopover.mount();

    streamingPopover.presentForSelection('Short phrase for shimmer check', {
      x: 80,
      y: 90,
    });

    const shadow = streamingPopover.getShadowRoot()!;
    const bodyEl = shadow.querySelector('.mp-sel-body') as HTMLElement;
    expect(bodyEl).not.toBeNull();
    expect(bodyEl.getAttribute('data-status')).toBe('loading');
    expect(bodyEl.getAttribute('aria-busy')).toBe('true');
    expect(bodyEl.querySelectorAll('.sel-shimmer-line')).toHaveLength(1);

    // Emit partial token with raw <m0> marker -> stripped immediately & mounts single Text node
    emitItem({ id: 1, trans: '实时<m0>流式片段', partial: true });
    expect(bodyEl.getAttribute('data-status')).toBe('streaming');
    expect(bodyEl.textContent).toBe('实时流式片段');
    expect(bodyEl.childNodes).toHaveLength(1);
    const streamTextNode = bodyEl.firstChild!;
    expect(streamTextNode.nodeType).toBe(Node.TEXT_NODE);

    // Finalize -> reuses Text node cleanly and marks data-status="ready"
    finishTransport({
      ok: true,
      requestId: 'sel-1',
      providerId: 'google-free',
      model: 'gtx',
      items: [{ id: 1, trans: '实时流式片段已收敛。' }],
      diagnostic: mockSelectionDiag(),
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(bodyEl.getAttribute('data-status')).toBe('ready');
    expect(bodyEl.hasAttribute('aria-busy')).toBe(false);
    expect(bodyEl.textContent).toBe('实时流式片段已收敛。');
    expect(bodyEl.firstChild).toBe(streamTextNode);

    // Long selection (>= 80 chars) mounts 2 proportional shimmer lines
    streamingPopover.presentForSelection(
      'Longer academic selection sentence exceeding eighty characters to verify two-line proportional shimmer skeleton.',
      { x: 80, y: 90 },
    );
    expect(bodyEl.getAttribute('data-status')).toBe('loading');
    expect(bodyEl.querySelectorAll('.sel-shimmer-line')).toHaveLength(2);
    streamingPopover.destroy();

    // Part B: Default transport uses streamBatchTranslation when chrome.runtime.connect exists, and requestBatchTranslation otherwise
    const origChrome = (globalThis as Record<string, unknown>).chrome;
    try {
      const portMessageListeners = new Set<(msg: unknown) => void>();
      let portStartPayload = null as TranslateBatchRequest | null;

      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          id: 'margin-test-ext-id',
          connect: () => ({
            onMessage: {
              addListener: (fn: (msg: unknown) => void) =>
                portMessageListeners.add(fn),
              removeListener: (fn: (msg: unknown) => void) =>
                portMessageListeners.delete(fn),
            },
            onDisconnect: {
              addListener: () => {},
              removeListener: () => {},
            },
            postMessage: (msg: {
              type: string;
              payload: TranslateBatchRequest;
            }) => {
              if (msg.type === 'start') {
                portStartPayload = msg.payload;
                queueMicrotask(() => {
                  for (const fn of portMessageListeners) {
                    fn({
                      type: 'item-ready',
                      requestId: msg.payload.requestId,
                      item: { id: 1, trans: '端口流式首词', partial: true },
                    });
                  }
                });
              }
            },
            disconnect: () => {},
          }),
        },
      };

      const portPopover = new SelectionPopover({ config });
      portPopover.mount();
      portPopover.presentForSelection('Port streamed selection', { x: 40, y: 40 });
      await new Promise((r) => setTimeout(r, 10));

      expect(portStartPayload).not.toBeNull();
      expect(portStartPayload!.priority).toBe(-1);
      const portBody = portPopover
        .getShadowRoot()!
        .querySelector('.mp-sel-body') as HTMLElement;
      expect(portBody.getAttribute('data-status')).toBe('streaming');
      expect(portBody.textContent).toBe('端口流式首词');

      for (const fn of portMessageListeners) {
        fn({
          type: 'done',
          response: {
            ok: true,
            requestId: portStartPayload!.requestId,
            providerId: 'google-free',
            model: 'gtx',
            items: [{ id: 1, trans: '端口流式完整译文' }],
            diagnostic: mockSelectionDiag(),
          },
        });
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(portBody.getAttribute('data-status')).toBe('ready');
      expect(portBody.textContent).toBe('端口流式完整译文');
      portPopover.destroy();

      // Remove chrome.runtime.connect -> falls back cleanly to requestBatchTranslation (sendMessage)
      let fallbackBatchReq = null as TranslateBatchRequest | null;
      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          id: 'margin-test-ext-id',
          sendMessage: async (msg: {
            type: string;
            payload: TranslateBatchRequest;
          }): Promise<TranslateBatchResponse> => {
            fallbackBatchReq = msg.payload;
            return {
              ok: true,
              requestId: msg.payload.requestId,
              providerId: 'google-free',
              model: 'gtx',
              items: [{ id: 1, trans: '回退单次请求译文' }],
              diagnostic: mockSelectionDiag(),
            };
          },
        },
      };

      const fallbackPopover = new SelectionPopover({ config });
      fallbackPopover.mount();
      fallbackPopover.presentForSelection('Fallback RPC selection', {
        x: 40,
        y: 40,
      });
      await new Promise((r) => setTimeout(r, 10));

      expect(fallbackBatchReq).not.toBeNull();
      expect(fallbackBatchReq!.priority).toBe(-1);
      expect(fallbackPopover.currentTranslation).toBe('回退单次请求译文');
      fallbackPopover.destroy();
    } finally {
      (globalThis as Record<string, unknown>).chrome = origChrome;
    }
  });

  it('aborts and restarts active selection translation when targetLang changes while popover card is open', async () => {
    const config = createDefaultMarginConfig();
    config.selection.enabled = true;
    config.selection.triggerMode = 'instant';
    config.targetLang = 'zh-CN';

    const calls: Array<{
      toLang: string;
      signal: AbortSignal;
      resolve: (res: TranslateBatchResponse) => void;
    }> = [];

    const popover = new SelectionPopover({
      config,
      transport: (req, _cb, signal) =>
        new Promise<TranslateBatchResponse>((resolve) => {
          calls.push({ toLang: req.toLang, signal, resolve });
        }),
    });
    popover.mount();

    popover.presentForSelection('Speculative decoding throughput', { x: 60, y: 80 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.toLang).toBe('zh-CN');
    expect(calls[0]?.signal.aborted).toBe(false);

    // Switch targetLang to Japanese while zh-CN request is still pending
    const nextCfg = structuredClone(config);
    nextCfg.targetLang = 'ja';
    popover.updateConfig(nextCfg);

    expect(calls[0]?.signal.aborted).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.toLang).toBe('ja');

    // Stale zh-CN resolution MUST be ignored; ja resolution renders cleanly under `→ ja`
    calls[0]!.resolve({
      ok: true,
      requestId: 'stale-zh',
      providerId: 'google-free',
      model: 'gtx',
      items: [{ id: 1, trans: '投机解码吞吐量' }],
      diagnostic: mockSelectionDiag(),
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(popover.currentTranslation).not.toBe('投机解码吞吐量');

    calls[1]!.resolve({
      ok: true,
      requestId: 'fresh-ja',
      providerId: 'google-free',
      model: 'gtx',
      items: [{ id: 1, trans: '投機的デコーディングのスループット' }],
      diagnostic: mockSelectionDiag(),
    });
    await new Promise((r) => setTimeout(r, 10));

    const shadow = popover.getShadowRoot()!;
    const langPill = shadow.querySelector('.lang-pill');
    expect(langPill?.textContent).toContain('ja');
    expect(popover.currentTranslation).toBe('投機的デコーディングのスループット');

    popover.destroy();
  });
});
