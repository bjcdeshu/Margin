import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import {
  isExtensionContextValid,
  requestImageTranslation,
} from '@shared/messaging';
import { SHADOW_HOST_RESET_CSS } from '@shared/shadow-styles';
import { getMarginConfig, onMarginConfigChanged } from '@shared/storage';
import type {
  HoverModifierKey,
  MarginConfig,
  TabCommandMessage,
} from '@shared/types';
import {
  isUnsupportedBrowserUrl,
  matchesAnyUrlGlob,
} from '@shared/url-match';
import {
  captureImageDataUrl,
  mountVisionImageOverlay,
  type MountedImageOverlayController,
} from './vision-overlay';

export * from './vision-overlay';

const MIN_HOVER_IMG_WIDTH = 200;
const MIN_HOVER_IMG_HEIGHT = 160;

function matchesModifier(e: MouseEvent | PointerEvent, key: HoverModifierKey): boolean {
  switch (key) {
    case 'none':
      return true;
    case 'ctrl':
      return e.ctrlKey;
    case 'alt':
      return e.altKey;
    case 'shift':
      return e.shiftKey;
    case 'meta':
      return e.metaKey;
  }
}

function findMatchingImageOnPage(srcUrl: string): HTMLImageElement | null {
  // A stale context-menu command must never capture an unrelated image.
  try {
    const normalized = new URL(srcUrl, window.location.href).href;
    for (const img of document.querySelectorAll('img')) {
      const src = img.currentSrc || img.src;
      if (src === srcUrl || src === normalized) return img;
    }
  } catch {
    return null;
  }
  return null;
}

function isImageTestEnvironment(): boolean {
  const proc = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process;
  return Boolean(
    (globalThis as Record<string, unknown>).__VITEST_WORKER_ID__ ||
      proc?.env?.VITEST ||
      proc?.env?.VITEST_WORKER_ID ||
      proc?.env?.NODE_ENV === 'test',
  );
}

export interface InitImageTranslatorOptions {
  forceProductionMode?: boolean;
}

export function initMarginImageTranslator(
  options?: InitImageTranslatorOptions,
): () => void {
  if (typeof document === 'undefined' || !document.documentElement) {
    return () => {};
  }
  const globalBag = globalThis as Record<string, unknown>;
  const bootKey = `__${BRAND.slug}_image_translator_booted__`;
  const cleanupKey = `__${BRAND.slug}_image_translator_destroy__`;
  if (globalBag[bootKey] === true) {
    if (
      options?.forceProductionMode !== undefined &&
      typeof globalBag[cleanupKey] === 'function'
    ) {
      (globalBag[cleanupKey] as () => void)();
    } else {
      return typeof globalBag[cleanupKey] === 'function'
        ? (globalBag[cleanupKey] as () => void)
        : () => {};
    }
  }
  globalBag[bootKey] = true;
  // Clear legacy v2.1.1 cross-world DOM dataset flag if present on `<html>`
  delete document.documentElement.dataset.marginImageReady;

  const hadRuntimeIdAtMount = Boolean(globalThis.chrome?.runtime?.id);
  let destroyed = false;
  let config: MarginConfig = createDefaultMarginConfig();
  const activeOverlays = new Map<HTMLImageElement, MountedImageOverlayController>();
  const imageRequestSeq = new WeakMap<HTMLImageElement, number>();

  const clearAllActiveOverlays = () => {
    for (const ctrl of Array.from(activeOverlays.values())) {
      ctrl.destroy();
    }
    activeOverlays.clear();
  };

  const isCurrentPageAllowed = (): boolean =>
    !isUnsupportedBrowserUrl(window.location.href) &&
    !matchesAnyUrlGlob(window.location.href, config.urlRules.excludeMatches);

  const configReady = getMarginConfig()
    .then((loaded) => {
      if (!destroyed) {
        config = loaded;
        if (!isCurrentPageAllowed()) {
          hideHoverPill();
          clearAllActiveOverlays();
        }
      }
    })
    .catch(() => {});

  let unsubscribeConfig: (() => void) | null = onMarginConfigChanged((next) => {
    if (destroyed) return;
    config = next;
    if (!isCurrentPageAllowed()) {
      hideHoverPill();
      clearAllActiveOverlays();
    }
  });

  // Subtle Shadow-isolated hover action pill for large comic / article images
  let hoverPillHost: HTMLElement | null = null;
  let hoveredImg: HTMLImageElement | null = null;
  let hoveredSrc = '';
  let pillLabelEl: HTMLButtonElement | null = null;
  const pendingImages = new WeakSet<HTMLImageElement>();
  let busyImg: HTMLImageElement | null = null;
  let hoverHideTimer: ReturnType<typeof setTimeout> | null = null;

  const clearHoverHideTimer = () => {
    if (hoverHideTimer !== null) {
      clearTimeout(hoverHideTimer);
      hoverHideTimer = null;
    }
  };

  const scheduleHoverPillHide = () => {
    clearHoverHideTimer();
    hoverHideTimer = setTimeout(() => {
      hoverHideTimer = null;
      if (hoveredImg && document.activeElement !== hoverPillHost) {
        hideHoverPill();
      }
    }, 160);
  };

  const ensureHoverPill = () => {
    if (hoverPillHost?.isConnected && hoverPillHost.ownerDocument === document && pillLabelEl) return;
    hoverPillHost?.remove();
    hoverPillHost = document.createElement('div');
    hoverPillHost.setAttribute(`${BRAND.domAttrPrefix}-injected`, 'image-hover-pill');
    hoverPillHost.setAttribute('data-margin-host', 'image-hover-pill');
    hoverPillHost.hidden = true;
    hoverPillHost.style.cssText =
      'position:absolute !important;z-index:2147483639 !important;display:none;margin:0 !important;padding:0 !important;border:0 !important;';
    const shadow = hoverPillHost.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `${SHADOW_HOST_RESET_CSS}
      :host {
        position: absolute !important;
        display: block !important;
        top: var(--margin-pill-top, 0px) !important;
        left: var(--margin-pill-left, 0px) !important;
        z-index: 2147483639 !important;
        margin: 0 !important;
        padding: 0 !important;
        border: 0 !important;
        pointer-events: auto !important;
      }
      :host([hidden]) {
        display: none !important;
      }
      .pill {
        appearance: none;
        border: 1px solid var(--rule-strong);
        background: var(--paper);
        color: var(--ink);
        border-radius: 999px;
        padding: 4px 10px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        box-shadow: 0 2px 8px rgba(17, 17, 15, 0.16);
      }
      .pill[hidden] {
        display: none !important;
      }
      .pill:hover {
        background: var(--action-solid);
        color: var(--action-solid-ink);
        border-color: var(--action-solid);
      }
      .pill:focus-visible {
        outline: 2px solid var(--focus-ring);
        outline-offset: 2px;
      }
    `;
    pillLabelEl = document.createElement('button');
    pillLabelEl.type = 'button';
    pillLabelEl.className = 'pill';
    pillLabelEl.hidden = true;
    pillLabelEl.addEventListener('pointerenter', (ev) => {
      if (ev.isTrusted && ev.currentTarget === pillLabelEl) clearHoverHideTimer();
    });
    pillLabelEl.addEventListener('pointerleave', (ev) => {
      if (ev.isTrusted && ev.currentTarget === pillLabelEl && shadow.activeElement !== pillLabelEl) {
        scheduleHoverPillHide();
      }
    });
    pillLabelEl.addEventListener('focus', (ev) => {
      if (ev.currentTarget === pillLabelEl) clearHoverHideTimer();
    });
    pillLabelEl.addEventListener('blur', (ev) => {
      if (ev.currentTarget === pillLabelEl && hoveredImg) scheduleHoverPillHide();
    });
    pillLabelEl.addEventListener('click', (ev) => {
      if (
        !ev.isTrusted || destroyed || !pillLabelEl || ev.currentTarget !== pillLabelEl ||
        pillLabelEl.disabled || pillLabelEl.hidden || pillLabelEl.getRootNode() !== shadow ||
        shadow.host !== hoverPillHost || !hoverPillHost.isConnected || hoverPillHost.hidden ||
        hoverPillHost.ownerDocument !== document || !hoveredImg
      ) return;
      ev.preventDefault();
      ev.stopPropagation();
      const target = hoveredImg;
      const src = hoveredSrc;
      hideHoverPill();
      void configReady.then(() => translateTargetImage(target, src));
    });
    shadow.append(style, pillLabelEl);
    document.body.appendChild(hoverPillHost);
  };

  const showHoverPillAt = (top: number, left: number, label: string) => {
    ensureHoverPill();
    if (!hoverPillHost || !pillLabelEl) return;
    clearHoverHideTimer();
    const topPx = `${Math.round(top)}px`;
    const leftPx = `${Math.round(left)}px`;
    hoverPillHost.setAttribute('data-display-mode', config.uiColorMode);
    hoverPillHost.style.setProperty('--margin-pill-top', topPx);
    hoverPillHost.style.setProperty('--margin-pill-left', leftPx);
    hoverPillHost.style.setProperty('top', topPx, 'important');
    hoverPillHost.style.setProperty('left', leftPx, 'important');
    hoverPillHost.hidden = false;
    hoverPillHost.style.display = 'block';
    pillLabelEl.hidden = false;
    pillLabelEl.disabled = !hoveredImg;
    pillLabelEl.setAttribute('aria-label', label);
    pillLabelEl.textContent = label;
  };

  const hideHoverPill = () => {
    clearHoverHideTimer();
    hoveredImg = null;
    hoveredSrc = '';
    busyImg = null;
    if (pillLabelEl) {
      pillLabelEl.hidden = true;
    }
    if (hoverPillHost) {
      hoverPillHost.hidden = true;
      hoverPillHost.style.display = 'none';
    }
  };

  const translateTargetImage = async (
    targetImg: HTMLImageElement,
    srcUrl: string,
  ) => {
    const isValidTarget = () =>
      !destroyed && isExtensionContextValid(hadRuntimeIdAtMount) && isCurrentPageAllowed() &&
      targetImg.isConnected && targetImg.ownerDocument === document &&
      (targetImg.currentSrc || targetImg.src) === srcUrl;
    if (!srcUrl || !isValidTarget()) return;
    const reqGen = (imageRequestSeq.get(targetImg) ?? 0) + 1;
    imageRequestSeq.set(targetImg, reqGen);
    activeOverlays.get(targetImg)?.destroy();

    pendingImages.add(targetImg);
    hideHoverPill();
    busyImg = targetImg;
    try {
      const rect = targetImg.getBoundingClientRect();
      showHoverPillAt(
        rect.top + window.scrollY + 8,
        Math.max(8, rect.right + window.scrollX - 118),
        config.interfaceLang === 'en' ? 'Margin · Translating…' : 'Margin · 识图中…',
      );
      const captured = await captureImageDataUrl({
        img: targetImg,
        srcUrl,
        pageUrl: window.location.href,
      });
      if (!isValidTarget() || imageRequestSeq.get(targetImg) !== reqGen) return;

      const res = await requestImageTranslation({
        requestId: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        imageDataUrl: captured.dataUrl,
        fromLang: config.sourceLang,
        toLang: config.targetLang,
        pageUrl: window.location.href,
      });

      if (!res.ok || !isValidTarget() || imageRequestSeq.get(targetImg) !== reqGen) return;
      const controller = mountVisionImageOverlay({
        targetImg,
        response: res,
        uiColorMode: config.uiColorMode,
        interfaceLang: config.interfaceLang,
        onClose: () => {
          if (activeOverlays.get(targetImg) === controller) {
            activeOverlays.delete(targetImg);
          }
        },
      });
      activeOverlays.set(targetImg, controller);
    } catch {
      // Ignore failed capture/translation
    } finally {
      if (imageRequestSeq.get(targetImg) === reqGen) {
        pendingImages.delete(targetImg);
        if (busyImg === targetImg) hideHoverPill();
      }
    }
  };

  const onPointerOver = (e: PointerEvent) => {
    if (!isExtensionContextValid(hadRuntimeIdAtMount)) {
      destroyImageTranslator();
      return;
    }
    if (!e.isTrusted || !isCurrentPageAllowed()) return;
    const target = e.target;
    if (
      hoverPillHost &&
      (target === hoverPillHost ||
        (typeof e.composedPath === 'function' && e.composedPath().includes(hoverPillHost)))
    ) {
      clearHoverHideTimer();
      return;
    }
    if (!(target instanceof HTMLImageElement)) return;
    if (target.closest(`[${BRAND.domAttrPrefix}-injected]`)) return;
    if (activeOverlays.has(target) || pendingImages.has(target)) return;

    const modifierHeld =
      config.hover.modifierKey !== 'none' &&
      matchesModifier(e, config.hover.modifierKey);
    const allowHoverPill = config.hover.enabled
      ? matchesModifier(e, config.hover.modifierKey)
      : modifierHeld;

    if (!allowHoverPill) return;

    const rect = target.getBoundingClientRect();
    if (rect.width < MIN_HOVER_IMG_WIDTH || rect.height < MIN_HOVER_IMG_HEIGHT) {
      return;
    }
    busyImg = null;
    hoveredImg = target;
    hoveredSrc = target.currentSrc || target.src;
    showHoverPillAt(
      rect.top + window.scrollY + 8,
      Math.max(8, rect.right + window.scrollX - 126),
      config.interfaceLang === 'en' ? 'Translate Image' : '翻译图片 · Margin',
    );
  };

  const onPointerOut = (e: PointerEvent) => {
    if (!isExtensionContextValid(hadRuntimeIdAtMount)) {
      destroyImageTranslator();
      return;
    }
    if (!e.isTrusted || !hoveredImg) return;
    if (e.target === hoveredImg) {
      scheduleHoverPillHide();
    }
  };

  const onRuntimeMessage = (
    raw: unknown,
    sender?: chrome.runtime.MessageSender,
  ) => {
    if (destroyed) return;
    if (!isExtensionContextValid(hadRuntimeIdAtMount)) {
      destroyImageTranslator();
      return;
    }
    const runtimeId = globalThis.chrome?.runtime?.id;
    if (!runtimeId || sender?.id !== runtimeId) return;

    const msg = raw as TabCommandMessage;
    if (msg?.type === 'margin:cmd:translate-context-image' && typeof msg.srcUrl === 'string' && msg.srcUrl) {
      const requestedSrc = msg.srcUrl;
      void configReady.then(() => {
        if (destroyed || !isCurrentPageAllowed()) return;
        const img = findMatchingImageOnPage(requestedSrc);
        if (img) void translateTargetImage(img, img.currentSrc || img.src);
      });
    }
  };

  function destroyImageTranslator(): void {
    if (destroyed) return;
    destroyed = true;
    document.removeEventListener('pointerover', onPointerOver);
    document.removeEventListener('pointerout', onPointerOut);
    try {
      unsubscribeConfig?.();
    } catch {
      // Ignore storage unsubscribe errors when extension context is invalidated
    }
    unsubscribeConfig = null;
    try {
      globalThis.chrome?.runtime?.onMessage?.removeListener(onRuntimeMessage);
    } catch {
      // Ignore runtime message cleanup errors when extension context is invalidated
    }
    clearAllActiveOverlays();
    hideHoverPill();
    hoverPillHost?.remove();
    hoverPillHost = null;
    pillLabelEl = null;
    delete globalBag[bootKey];
    delete globalBag[cleanupKey];
  }

  globalBag[cleanupKey] = destroyImageTranslator;

  document.addEventListener('pointerover', onPointerOver, { passive: true });
  document.addEventListener('pointerout', onPointerOut, { passive: true });

  // Runtime message listener for context-menu image translation
  if (
    typeof globalThis.chrome !== 'undefined' &&
    globalThis.chrome?.runtime?.onMessage
  ) {
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
  }

  return destroyImageTranslator;
}

// Auto-initialize in browser content-script environment (skip automatic hook in Vitest unit runner)
if (
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  !isImageTestEnvironment()
) {
  initMarginImageTranslator();
}
