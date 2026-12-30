# Margin — Product Context, Security & Quality Contract (`product.md`)

## 1. Product Overview
**Margin** is a clean-room, lightweight Chrome Manifest V3 bilingual reading and AI translation extension designed around a **Quiet Paper / Warm Editorial** aesthetic—deliberately avoiding floating page widgets, persistent sidebars, telemetry bloat, and heavy WASM bundles.

- **Repository**: `https://github.com/bjcdeshu/Margin`
- **Core Capabilities**:
  1. Controlled rich-text webpage bilingual translation (`<mN>` placeholder DOM reconstruction across dynamic SPAs like Discourse, X, Reddit, GitHub).
  2. Input-box quick translation (`Triple-Space` or `Alt+I` with native `Ctrl+Z` / `Cmd+Z` undo preservation across `<input>`, `<textarea>`, `contenteditable`, and Shadow DOM).
  3. Protocol-decoupled multi-provider engine (`openai-chat`, `anthropic-messages`, `deeplx`, `google-web`) with multi-key rotation, `<yaml>` / `%%` streaming codecs, glossary term preservation, and 4-layer `temperature` self-healing.
  4. YouTube subtitle timeline alignment, paragraph sub-cue segmentation, ASR-rewrite cache guards, and native Document Picture-in-Picture (`Document PiP`).
  5. Lazy-loaded two-column bilingual PDF reader (`pdf.html` via `pdfjs-dist`) and 3-tier anti-hotlink multimodal image/manga translation.

---

## 2. Mandatory Sandbox Verification Gates (Every PR Must Pass)
Before submitting any Pull Request, run the full verification pipeline in Node.js `>= 22`:

```bash
npm ci
npm run typecheck
npm test
npm run build
```

- All existing Vitest test suites under `tests/` (`385+` unit tests) must pass with zero regressions.
- Every security fix, bug fix, or performance optimization **must include new deterministic unit/regression tests** in `tests/`.

---

## 3. Hard Architectural Guardrails (Never Violate)
1. **Strict Zero-`innerHTML` DOM Reconstruction**: Never render translated webpage text, LLM output, `<mN>` markers, subtitles, or error banners via `innerHTML`, `outerHTML`, or `insertAdjacentHTML`. Always construct DOM nodes explicitly (`createElement` / `createTextNode`) and gracefully fall back to plain text per-paragraph if an LLM omits or mangles placeholders.
2. **Fixed Extension ID Invariant**: Never modify or remove the RSA-2048 SPKI `"key"` in `public/manifest.json` (extension ID `gdkbmfndollgfmblnielgfdpeoabekbf`), and never widen host/API permissions unnecessarily.
3. **Zero Feature/UI Bloat**: Stitch Loop operates on Margin strictly as a **Security, Performance, Accessibility, and Edge-Case Reliability Engineer**—do **not** add floating page balls, persistent sidebars, analytics/telemetry, or new runtime npm dependencies, and preserve the Quiet Paper warm editorial visual identity.
4. **Preserve Protocol & Subtitle Contracts**: Do not break default `omit` temperature behavior, reasoning-model temperature omission (`gpt-5*`, `gpt-6*`, `o1/o3/o4`, `*codex*`, `*reasoner*`), `400/422` parameter-strip auto-retry, ID-locked `<yaml>` / `%%` response alignment, or Japanese/source-language ASR-rewrite cache interception.

---

## 4. Standing Optimization Objectives for Stitch Loop

### Objective A — Extension & Parser Security Hardening (CodeMender)
- Audit untrusted data boundaries across webpage DOM extraction, `<mN>` placeholder reconstruction, `<yaml>` and `%%` streaming parsers (preventing catastrophic regex backtracking `ReDoS`, prototype pollution, or marker spoofing), content-script ↔ background `chrome.runtime` messaging, `pdf.html` URL/file loading, DNR referer rule lifecycle cleanup, and strict API-key / token redaction in exported configs and diagnostic JSON reports.

### Objective B — SPA Latency, Streaming Smoothness & Memory Bounds
- Identify and eliminate memory leaks, detached DOM references, or redundant `MutationObserver` / `IntersectionObserver` / event-listener work on long-lived infinite-scroll SPAs (YouTube navigation transitions, X timelines, Discourse threads).
- Optimize streaming translation perceived latency, bounded LRU / IndexedDB subtitle & translation cache eviction, and idle background worker footprint.

### Objective C — Accessibility & Real-World Edge-Case Resilience
- Improve keyboard navigation, focus trapping/restoration, high-contrast legibility, and ARIA semantics across `popup.html`, `options.html`, `pdf.html`, Shadow DOM image overlays, and YouTube Document PiP controls.
- Harden tricky real-world DOM edge cases (nested inline math/code tags, ProseMirror/Lexical `contenteditable` undo transactions, multi-track YouTube/HTML5 `<track>` hydration races).
