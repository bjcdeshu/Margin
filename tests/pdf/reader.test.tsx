import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultMarginConfig } from '@shared/constants';
import * as storage from '@shared/storage';
import { resetMemoryStorageForTests, saveMarginConfig } from '@shared/storage';
import { PdfApp } from '../../src/pdf/PdfApp';

const getDocument = vi.fn();
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  getDocument: () => getDocument(),
}));

function makePort() {
  let receive!: (message: unknown) => void;
  return {
    postMessage: vi.fn(),
    disconnect: vi.fn(),
    onDisconnect: { addListener: vi.fn() },
    onMessage: { addListener: (listener: typeof receive) => { receive = listener; } },
    reply: (message: unknown) => receive(message),
  };
}

describe('PDF reader lifecycle', () => {
  const root = document.createElement('div');
  const ports: ReturnType<typeof makePort>[] = [];
  let intersect: (visible: boolean) => void;
  const disconnect = vi.fn();
  const draw = vi.fn(() => ({ cancel: vi.fn(), promise: Promise.resolve() }));
  const extract = vi.fn(async () => ({
    items: [{
      str: 'A real text layer long enough to start translation of this PDF page.',
      transform: [1, 0, 0, 12, 72, 700], width: 380, height: 12, hasEOL: true,
    }],
  }));

  beforeEach(async () => {
    resetMemoryStorageForTests();
    vi.clearAllMocks();
    ports.length = 0;
    document.body.appendChild(root);
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        intersect = (visible) => callback([{ isIntersecting: visible }]);
      }
      observe() {}
      disconnect = disconnect;
    });
    vi.stubGlobal('chrome', { runtime: { connect: () => {
      const port = makePort();
      ports.push(port);
      return port;
    } } });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      setTransform: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    getDocument.mockImplementation(() => ({
      promise: Promise.resolve({
        numPages: 1,
        destroy: vi.fn(),
        getPage: async () => ({
          getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
          getTextContent: extract,
          render: draw,
        }),
      }),
    }));
    await act(async () => { render(<PdfApp />, root); });
    await act(async () => {
      await saveMarginConfig({ ...createDefaultMarginConfig(), interfaceLang: 'en' });
    });
  });

  afterEach(() => {
    render(null, root);
    root.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function openPdf(file = new File(['data'], 'sample.pdf')) {
    const input = root.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.dynamicImportSettled();
    });
    await act(async () => {});
  }

  function expectCancelled(port: ReturnType<typeof makePort>) {
    const start = port.postMessage.mock.calls[0][0];
    expect(start).toMatchObject({ type: 'start', stream: false, payload: { scene: 'pdf' } });
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'cancel', requestId: start.payload.requestId });
    expect(port.disconnect).toHaveBeenCalledOnce();
  }

  it('cancels on zoom, renders only the final scale, cancels before replacement bytes arrive and on unmount', async () => {
    await openPdf();
    expect(ports).toHaveLength(1);
    expect(draw).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    const zoom = root.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!;
    for (let i = 0; i < 3; i++) {
      await act(async () => { zoom.click(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(30); });
    }
    expectCancelled(ports[0]);
    expect(ports).toHaveLength(1);
    expect(draw).toHaveBeenCalledOnce();
    expect(root.textContent).toContain('160%');
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(draw).toHaveBeenCalledTimes(2);
    expect(root.querySelector('canvas')!.style.width).toBe('960px');
    expect(ports).toHaveLength(2);
    vi.useRealTimers();

    const replacement = new File(['data'], 'sample.pdf');
    let finish!: (bytes: ArrayBuffer) => void;
    vi.spyOn(replacement, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await openPdf(replacement);
    expectCancelled(ports[1]);
    expect(getDocument).toHaveBeenCalledOnce();
    await act(async () => {
      finish(new ArrayBuffer(2));
      await vi.dynamicImportSettled();
    });
    await act(async () => {});
    expect(ports).toHaveLength(3);
    expect(root.querySelector('[role=alert]')).toBeNull();
    render(null, root);
    expectCancelled(ports[2]);
  });

  it('resumes only the interrupted chunk after zoom and retains completed paragraphs', async () => {
    extract.mockResolvedValueOnce({
      items: Array.from({ length: 11 }, (_, i) => ({
        str: `This is a separate paragraph number ${i + 1}.`,
        transform: [1, 0, 0, 12, 72, 700 - i * 42], width: 340, height: 12, hasEOL: true,
      })),
    });
    await openPdf();
    const { requestId, items } = ports[0].postMessage.mock.calls[0][0].payload;
    expect(items).toHaveLength(10);
    await act(async () => {
      ports[0].reply({ type: 'done', response: {
        ok: true, requestId, items: items.map(({ id }: { id: number }) => ({ id, trans: `Done ${id}` })),
      } });
    });
    vi.useFakeTimers();
    await act(async () => { root.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click(); });
    expectCancelled(ports[1]);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(ports[2].postMessage.mock.calls[0][0].payload.items).toMatchObject([{ id: 11 }]);
    expect(root.textContent).toContain('Done 10');
    expect(extract).toHaveBeenCalledOnce();
  });

  it('requires a manual text request on each short scanned page, even across same-name file replacements', async () => {
    const short = { items: [{ str: 'Short title', transform: [1, 0, 0, 12, 72, 700], width: 70, height: 12, hasEOL: true }] };
    extract.mockResolvedValueOnce(short).mockResolvedValueOnce(short);
    await openPdf();
    expect(ports).toHaveLength(0);
    const retranslate = () => root.querySelector<HTMLButtonElement>('[aria-label="Retranslate page 1"]')!;
    await act(async () => { retranslate().click(); });
    expect(ports).toHaveLength(1);
    const start = ports[0].postMessage.mock.calls[0][0];
    expect(start).toMatchObject({ type: 'start', payload: { scene: 'pdf', items: [{ text: 'Short title' }] } });
    await act(async () => {
      ports[0].reply({ type: 'done', response: { ok: true, requestId: start.payload.requestId, items: [{ id: 1, trans: '短标题' }] } });
    });
    expect(root.textContent).toContain('短标题');
    await openPdf();
    expect(root.textContent).not.toContain('短标题');
    expect(ports).toHaveLength(1);
    await act(async () => { retranslate().click(); });
    expect(ports).toHaveLength(2);
  });

  it('drops offscreen bitmaps, preserves layout and completed translations, and redraws on re-entry', async () => {
    await openPdf();
    const canvas = root.querySelector('canvas')!;
    const size = [canvas.width, canvas.height];
    const height = canvas.style.height;
    expect(size[0]).toBeGreaterThan(0);
    const requestId = ports[0].postMessage.mock.calls[0][0].payload.requestId;
    await act(async () => {
      ports[0].reply({ type: 'done', response: { ok: true, requestId, items: [{ id: 1, trans: '已完成' }] } });
    });
    await act(async () => { intersect(false); });
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    expect(canvas.style.height).toBe(height);
    expect(root.textContent).toContain('已完成');
    const mask = root.querySelectorAll<HTMLButtonElement>('[aria-label="PDF Translation Theme"] button')[1];
    await act(async () => { mask.click(); });
    const translation = root.querySelector<HTMLElement>('.mp-pdf-para-trans--mask')!;
    expect(translation.tabIndex).toBe(0);
    translation.focus();
    expect(document.activeElement).toBe(translation);
    await act(async () => { intersect(true); });
    expect([canvas.width, canvas.height]).toEqual(size);
    expect(draw).toHaveBeenCalledTimes(2);
    expect(extract).toHaveBeenCalledOnce();
    expect(ports).toHaveLength(1);
    render(null, root);
    expect(disconnect).toHaveBeenCalledOnce();
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it('cancels a Vision port on zoom without showing a translation error', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/webp;base64,AA==');
    await openPdf();
    const vision = root.querySelectorAll<HTMLButtonElement>('.mp-pdf-page-head button')[1];
    await act(async () => { vision.click(); });
    const start = ports[1].postMessage.mock.calls[0][0];
    expect(start.type).toBe('start-image');
    await act(async () => { root.querySelector<HTMLButtonElement>('[aria-label="Zoom out"]')!.click(); });
    expect(ports[1].postMessage).toHaveBeenLastCalledWith({ type: 'cancel', requestId: start.payload.requestId });
    expect(ports[1].disconnect).toHaveBeenCalledOnce();
    expect(root.querySelector('[role=alert]')).toBeNull();
  });

  it('localizes controls and announces a rejected remote URL', async () => {
    expect(document.documentElement.lang).toBe('en');
    const input = root.querySelector<HTMLInputElement>('[aria-label="PDF URL"]')!;
    await act(async () => {
      input.value = 'file:///local.pdf';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { input.parentElement!.querySelector('button')!.click(); });
    expect(root.querySelector('[role=alert][aria-live=assertive]')?.textContent).toContain('http');
    expect(getDocument).not.toHaveBeenCalled();
  });

  it('reports reader preference saves and failures through live regions', async () => {
    const select = root.querySelector('select')!;
    async function choose(value: string) {
      await act(async () => {
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise<void>((resolve) => setImmediate(resolve));
      });
    }
    await choose('ja');
    expect(root.querySelector('[role=status]')?.textContent).toBe('Settings saved');
    vi.spyOn(storage, 'updateMarginConfig').mockRejectedValueOnce(new Error('storage failed'));
    await choose('en');
    expect(root.querySelector('[role=alert]')?.textContent).toContain('Could not save');
    expect(root.querySelector('[role=status]')?.textContent).toBe('');
  });
});
