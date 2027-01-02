import { dispatchTrusted } from './trusted-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { createDefaultMarginConfig } from '@shared/constants';
import type {
  DiagnosticSnapshot,
  TranslateBatchRequest,
  TranslateBatchResponse,
} from '@shared/types';
import {
  INPUT_PILL_CSS,
  InputQuickTranslator,
  computeCjkRatio,
  deepActiveElement,
  resolveEditableTarget,
  resolveInputTargetLanguage,
} from '../../src/content/input-translate';

function mockDiag(): DiagnosticSnapshot {
  return {
    schemaVersion: 1,
    product: 'Margin',
    version: '2.0.0',
    time: new Date().toISOString(),
    scene: 'input',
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
    latencyMs: 25,
  };
}

describe('input-translate: Triple-Space, Alt+I, CJK direction, ShadowRoot, Escape cancel & Ctrl+Z undo', () => {
  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  it('computes CJK character ratios and selects en vs zh-CN target direction accurately', () => {
    const config = createDefaultMarginConfig();
    expect(computeCjkRatio('请帮我审查这个 PR')).toBeGreaterThanOrEqual(0.15);
    expect(resolveInputTargetLanguage('请帮我审查这个 PR', config)).toBe('en');
    expect(resolveInputTargetLanguage('今天 fix 了一个 bug', config)).toBe('en');

    expect(
      computeCjkRatio('Please review this pull request before merging'),
    ).toBe(0);
    expect(
      resolveInputTargetLanguage(
        'Please review this pull request before merging',
        config,
      ),
    ).toBe('zh-CN');
  });

  it('triggers on Triple-Space within 650ms, updates controlled input listeners, and restores original text on Ctrl+Z', async () => {
    const config = createDefaultMarginConfig();
    let fakeNow = 1000;
    const sentRequests: TranslateBatchRequest[] = [];

    const translator = new InputQuickTranslator({
      config,
      now: () => fakeNow,
      transport: async (req): Promise<TranslateBatchResponse> => {
        sentRequests.push(req);
        return {
          ok: true,
          requestId: req.requestId,
          providerId: 'google-free',
          model: 'gtx',
          items: [
            {
              id: 1,
              trans: 'We need to refactor the authentication middleware.',
            },
          ],
          diagnostic: mockDiag(),
        };
      },
    });
    translator.mount();

    const textarea = document.createElement('textarea');
    textarea.value = '我们需要重构认证中间件  ';
    document.body.appendChild(textarea);
    textarea.focus();

    const inputEvents: string[] = [];
    textarea.addEventListener('input', () => {
      inputEvents.push(textarea.value);
    });

    // Spread outside 650ms window -> should NOT trigger
    dispatchTrusted(textarea,
      new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }),
    );
    fakeNow += 400;
    dispatchTrusted(textarea,
      new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }),
    );
    fakeNow += 400; // 800ms since 1st press -> 1st press pruned
    dispatchTrusted(textarea,
      new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }),
    );
    expect(sentRequests).toHaveLength(0);

    // Reset with non-space key, then 3 consecutive Spaces within 650ms!
    dispatchTrusted(textarea,
      new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', bubbles: true }),
    );
    fakeNow += 50;
    dispatchTrusted(textarea,
      new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }),
    );
    fakeNow += 180;
    dispatchTrusted(textarea,
      new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }),
    );
    fakeNow += 180;
    dispatchTrusted(textarea,
      new KeyboardEvent('keydown', {
        key: ' ',
        code: 'Space',
        bubbles: true,
        cancelable: true,
      }),
    );

    await new Promise((r) => setTimeout(r, 10));

    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0]?.toLang).toBe('en');
    expect(sentRequests[0]?.items[0]?.text).toBe('我们需要重构认证中间件');
    expect(textarea.value).toBe(
      'We need to refactor the authentication middleware.',
    );
    expect(inputEvents).toContain(
      'We need to refactor the authentication middleware.',
    );

    // Press Ctrl+Z -> restores exact original Chinese text and fires InputEvent!
    dispatchTrusted(textarea,
      new KeyboardEvent('keydown', {
        key: 'z',
        code: 'KeyZ',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(textarea.value).toBe('我们需要重构认证中间件');
    expect(inputEvents[inputEvents.length - 1]).toBe('我们需要重构认证中间件');

    translator.destroy();
  });

  it('supports [contenteditable] editors, open ShadowRoot inputs via deepActiveElement, and skips password inputs', async () => {
    const config = createDefaultMarginConfig();
    const translator = new InputQuickTranslator({
      config,
      transport: async (req) => ({
        ok: true,
        requestId: req.requestId,
        providerId: 'google-free',
        model: 'gtx',
        items: [{ id: 1, trans: `Translated:${req.items[0]?.text}` }],
        diagnostic: mockDiag(),
      }),
    });
    translator.mount();

    // 1. Password input MUST be rejected
    const pwd = document.createElement('input');
    pwd.type = 'password';
    pwd.value = 'super-secret-password';
    document.body.appendChild(pwd);
    pwd.focus();
    expect(resolveEditableTarget(pwd)).toBeNull();
    expect(await translator.translateActiveElement()).toBe(false);
    expect(pwd.value).toBe('super-secret-password');

    // 2. Rich [contenteditable="true"] editor (ProseMirror / Discourse style)
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    const innerP = document.createElement('p');
    innerP.textContent = '起草一条论坛回复';
    editor.appendChild(innerP);
    document.body.appendChild(editor);
    editor.focus();

    expect(resolveEditableTarget(innerP)).toBe(editor);
    expect(await translator.translateTarget(editor)).toBe(true);
    expect(editor.textContent).toBe('Translated:起草一条论坛回复');

    // Cmd+Z (Mac metaKey) undo on contenteditable
    dispatchTrusted(editor,
      new KeyboardEvent('keydown', {
        key: 'z',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(editor.textContent).toBe('起草一条论坛回复');

    // 3. Input nested inside an open ShadowRoot (`Alt+I` / `translateActiveElement`)
    const webComponentHost = document.createElement('div');
    const openShadow = webComponentHost.attachShadow({ mode: 'open' });
    const shadowInput = document.createElement('input');
    shadowInput.type = 'search';
    shadowInput.value = '分布式事务一致性';
    openShadow.appendChild(shadowInput);
    document.body.appendChild(webComponentHost);
    shadowInput.focus();

    expect(deepActiveElement(document)).toBe(shadowInput);
    expect(await translator.translateActiveElement()).toBe(true);
    expect(shadowInput.value).toBe('Translated:分布式事务一致性');

    translator.destroy();
  });

  it('shows non-focus-stealing Shadow DOM status pill and aborts cleanly on Escape without mutating draft', async () => {
    const config = createDefaultMarginConfig();
    const captured: { signal: AbortSignal | null } = { signal: null };

    const translator = new InputQuickTranslator({
      config,
      transport: (_req, _cb, signal) => {
        captured.signal = signal;
        return new Promise<TranslateBatchResponse>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      },
    });
    translator.mount();

    const input = document.createElement('input');
    input.type = 'text';
    input.value = '保留未完成草稿原文';
    document.body.appendChild(input);
    input.focus();

    const pendingPromise = translator.translateActiveElement();

    // Pill is mounted inside ShadowRoot without stealing focus from `input`
    expect(document.activeElement).toBe(input);
    const pillShadow = translator.getPillShadowRoot();
    expect(pillShadow).not.toBeNull();
    expect(pillShadow?.querySelector('.label')?.textContent).toBe(
      'Margin · Translating…',
    );
    expect(pillShadow?.querySelector('.cancel-btn')?.textContent).toBe('Esc');

    // Press Escape -> aborts request, hides pill, preserves original input value!
    dispatchTrusted(window,
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );

    const completed = await pendingPromise;
    expect(completed).toBe(false);
    expect(captured.signal?.aborted).toBe(true);
    expect(input.value).toBe('保留未完成草稿原文');

    translator.destroy();
  });

  it('preserves multi-line [contenteditable] line breaks across translation & undo, and hides Shadow pill host via [hidden] on settle', async () => {
    const config = createDefaultMarginConfig();
    const sentTexts: string[] = [];

    const translator = new InputQuickTranslator({
      config,
      transport: async (req) => {
        sentTexts.push(req.items[0]?.text ?? '');
        return {
          ok: true,
          requestId: req.requestId,
          providerId: 'google-free',
          model: 'gtx',
          items: [{ id: 1, trans: 'First paragraph\nSecond paragraph' }],
          diagnostic: mockDiag(),
        };
      },
    });
    translator.mount();

    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.innerHTML = '<div>第一段草稿</div><div>第二段草稿</div>';
    document.body.appendChild(editor);
    editor.focus();

    expect(await translator.translateTarget(editor)).toBe(true);
    expect(sentTexts).toEqual(['第一段草稿\n第二段草稿']);
    expect(editor.querySelectorAll('br').length).toBeGreaterThanOrEqual(1);

    const pillHost = document.querySelector(
      '[data-margin-host="input-pill"]',
    ) as HTMLElement | null;
    expect(pillHost?.hidden).toBe(true);

    // Ctrl+Z restores multi-line original text cleanly
    dispatchTrusted(editor,
      new KeyboardEvent('keydown', {
        key: 'z',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(editor.querySelectorAll('br').length).toBeGreaterThanOrEqual(1);

    translator.destroy();
  });

  it('attaches pageContext (domain, title, summary, and automatic domain styleGuide) on input TranslateBatchRequest', async () => {
    const config = createDefaultMarginConfig();
    document.title = 'Pull Request #42 · openai/openai-node';
    const descMeta = document.createElement('meta');
    descMeta.name = 'description';
    descMeta.content = 'Add streaming tool-call delta helpers.';
    document.head.appendChild(descMeta);

    const capturedRequests: TranslateBatchRequest[] = [];
    const translator = new InputQuickTranslator({
      config,
      getUrl: () => 'https://github.com/openai/openai-node/pull/42',
      transport: async (req) => {
        capturedRequests.push(req);
        return {
          ok: true,
          requestId: req.requestId,
          providerId: 'google-free',
          model: 'gtx',
          items: [{ id: 1, trans: 'Looks good to merge after CI passes.' }],
          diagnostic: mockDiag(),
        };
      },
    });
    translator.mount();

    const textarea = document.createElement('textarea');
    textarea.value = 'CI 通过后就可以合并了';
    document.body.appendChild(textarea);
    textarea.focus();

    expect(await translator.translateActiveElement()).toBe(true);
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]?.priority).toBe(-1);
    expect(capturedRequests[0]?.context?.domain).toBe('github.com');
    expect(capturedRequests[0]?.context?.title).toBe(
      'Pull Request #42 · openai/openai-node',
    );
    expect(capturedRequests[0]?.context?.summary).toContain(
      'Add streaming tool-call delta helpers.',
    );
    expect(capturedRequests[0]?.context?.styleGuide).toContain(
      'Software engineering',
    );

    expect(INPUT_PILL_CSS).toContain('all: initial !important');
    expect(INPUT_PILL_CSS).toContain('#8c5a21');
    expect(INPUT_PILL_CSS).toContain('#c99455');
    expect(INPUT_PILL_CSS).toContain('tabular-nums');
    expect(INPUT_PILL_CSS).not.toMatch(/\d(?:\.\d+)?rem\b/);

    translator.destroy();
  });

  it.each(['compositionend', 'blur', 'focusout', 'keydown', 'window blur'])(
    'tracks nested IME on the editable root and releases it on %s', async end => {
      const editor = document.createElement('div');
      editor.setAttribute('contenteditable', 'true');
      editor.tabIndex = 0;
      const child = document.createElement('span');
      child.textContent = '译写草稿';
      editor.append(child);
      document.body.append(editor);
      editor.focus();
      let calls = 0;
      const translator = new InputQuickTranslator({
        config: createDefaultMarginConfig(),
        transport: async req => {
          calls++;
          return { ok: true, requestId: req.requestId, providerId: 'mock', model: 'mock',
            items: [{ id: 1, trans: 'Draft' }], diagnostic: mockDiag() };
        },
      });
      translator.mount();
      try {
        child.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        dispatchTrusted(child, new KeyboardEvent('keydown', { key: 'a', isComposing: true, bubbles: true }));
        const processKey = new KeyboardEvent('keydown', { key: 'Process', bubbles: true });
        Object.defineProperty(processKey, 'keyCode', { value: 229 });
        dispatchTrusted(child, processKey);
        expect(await translator.translateActiveElement()).toBe(false);
        expect(calls).toBe(0);
        if (end === 'window blur') window.dispatchEvent(new Event('blur'));
        else if (end === 'keydown') dispatchTrusted(child, new KeyboardEvent(end, { key: 'a', bubbles: true }));
        else editor.dispatchEvent(new Event(end, { bubbles: end !== 'blur' }));
        expect(await translator.translateActiveElement()).toBe(true);
        expect(calls).toBe(1);
      } finally {
        translator.destroy();
      }
    },
  );

  it('recovers the focused Shadow DOM field on a normal key after a missing compositionend', async () => {
    const host = document.createElement('div');
    const input = document.createElement('textarea');
    input.value = 'Pending draft';
    host.attachShadow({ mode: 'open' }).append(input);
    document.body.append(host);
    input.focus();
    const translator = new InputQuickTranslator({
      config: createDefaultMarginConfig(),
      transport: async req => ({
        ok: true, requestId: req.requestId, providerId: 'mock', model: 'mock',
        items: [{ id: 1, trans: '待译草稿' }], diagnostic: mockDiag(),
      }),
    });
    translator.mount();
    try {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, composed: true }));
      expect(await translator.translateActiveElement()).toBe(false);
      dispatchTrusted(window, new KeyboardEvent('keydown', { key: 'a' }));
      expect(await translator.translateActiveElement()).toBe(true);
      expect(input.value).toBe('待译草稿');
    } finally {
      translator.destroy();
    }
  });

  it('aborts in-flight input translation and never overwrites user typing or IME composition started while waiting', async () => {
    const config = createDefaultMarginConfig();
    const signals: AbortSignal[] = [];
    let resolvePending!: (res: TranslateBatchResponse) => void;

    const translator = new InputQuickTranslator({
      config,
      transport: (_req, _cb, signal) => {
        signals.push(signal);
        return new Promise<TranslateBatchResponse>((resolve) => {
          resolvePending = resolve;
        });
      },
    });
    translator.mount();

    // 1. User types additional text while LLM request is in-flight -> aborts & preserves typed edits
    const textarea = document.createElement('textarea');
    textarea.value = '初始待翻译草稿';
    document.body.appendChild(textarea);
    textarea.focus();

    const flight1 = translator.translateActiveElement();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    textarea.value = '初始待翻译草稿，用户继续补充的新内容';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(signals[0]?.aborted).toBe(true);

    resolvePending({
      ok: true,
      requestId: 'late-1',
      providerId: 'google-free',
      model: 'gtx',
      items: [{ id: 1, trans: 'Initial draft to translate' }],
      diagnostic: mockDiag(),
    });
    expect(await flight1).toBe(false);
    expect(textarea.value).toBe('初始待翻译草稿，用户继续补充的新内容');

    // 2. User starts IME composition while LLM request is in-flight -> aborts & preserves text
    textarea.value = '第二段草稿';
    const flight2 = translator.translateActiveElement();
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);

    textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(signals[1]?.aborted).toBe(true);

    resolvePending({
      ok: true,
      requestId: 'late-2',
      providerId: 'google-free',
      model: 'gtx',
      items: [{ id: 1, trans: 'Second draft' }],
      diagnostic: mockDiag(),
    });
    expect(await flight2).toBe(false);
    expect(textarea.value).toBe('第二段草稿');

    textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    translator.destroy();
  });
});
