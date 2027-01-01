import { BRAND } from './brand';
import {
  BUILTIN_ASSISTANTS,
  cloneAssistantConfig,
  cloneBuiltinAssistants,
  createDefaultMarginConfig,
  normalizeSubtitleLearningSettings,
} from './constants';
import type {
  AssistantConfig,
  DiagnosticSnapshot,
  MarginConfig,
  ModelCapabilityEntry,
  ModelCapabilityMap,
  StatusCorner,
} from './types';

const CAPABILITY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const memoryFallback = new Map<string, unknown>();
const memoryListeners = new Set<(config: MarginConfig) => void>();
const storageKeyLocks = new Map<string, Promise<void>>();

function runWithOptionalWebLock<T>(
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  try {
    if (globalThis.location?.protocol === 'chrome-extension:') {
      const locks = globalThis.navigator?.locks;
      if (locks && typeof locks.request === 'function') {
        return locks.request(`margin:storage:${key}`, () => task()) as Promise<T>;
      }
    }
  } catch {
    // Fall back to in-process lock queue when Web Locks API is unavailable
  }
  return task();
}

function withStorageKeyLock<T>(
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const prev = storageKeyLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(
    () => gate,
    () => gate,
  );
  storageKeyLocks.set(key, tail);

  const invoke = () => runWithOptionalWebLock(key, task);
  const run = prev.then(invoke, invoke);
  return run.finally(() => {
    release();
    if (storageKeyLocks.get(key) === tail) {
      storageKeyLocks.delete(key);
    }
  });
}

function hasChromeStorage(): boolean {
  try {
    return (
      typeof globalThis.chrome !== 'undefined' &&
      Boolean(globalThis.chrome?.storage?.local)
    );
  } catch {
    return false;
  }
}

function clonePlainValue<T>(val: T): T {
  if (val === null || typeof val !== 'object') {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => clonePlainValue(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = clonePlainValue(v);
  }
  return out as T;
}

async function rawGet<T>(key: string): Promise<T | undefined> {
  if (hasChromeStorage()) {
    const result = await chrome.storage.local.get(key);
    return result[key] as T | undefined;
  }
  const val = memoryFallback.get(key);
  return val !== undefined ? clonePlainValue(val as T) : undefined;
}

async function rawSet(key: string, value: unknown): Promise<void> {
  if (hasChromeStorage()) {
    await chrome.storage.local.set({ [key]: value });
    return;
  }
  memoryFallback.set(key, clonePlainValue(value));
}

const POSITION_KEY = 'margin:status-pill-pos:v1';

// Run in the worker: all tabs share one read/modify/write queue. A miss never
// records a browsing visit. Array order encodes recency without timestamps.
export function statusPosition(hostname: string, corner?: StatusCorner) {
  return withStorageKeyLock(POSITION_KEY, async (): Promise<StatusCorner | undefined> => {
    if (typeof hostname !== 'string' || !hostname || hostname.length > 255 || !/^[a-z0-9._:[\]-]+$/i.test(hostname)) return;
    const valid = (value: unknown): value is StatusCorner =>
      typeof value === 'string' && /^(?:(?:top|bottom)-(?:left|right)|bottom-center)$/.test(value);
    if (corner !== undefined && !valid(corner)) return;
    const raw = await rawGet<unknown>(POSITION_KEY);
    const entries: [string, StatusCorner][] = Array.isArray(raw)
      ? raw.filter(row => Array.isArray(row) && row.length === 2 &&
          typeof row[0] === 'string' && valid(row[1])) : [];
    const index = entries.findIndex(([host]) => host === hostname);
    const next = corner ?? entries[index]?.[1];
    if (!next || (index === 0 && entries[0][1] === next)) return next;
    if (index >= 0) entries.splice(index, 1);
    entries.unshift([hostname, next]);
    await rawSet(POSITION_KEY, entries.slice(0, 200));
    return next;
  });
}

function clampSubtitleScale(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(50, Math.min(160, Math.round(n)));
}

function normalizedSubtitles(config: MarginConfig) {
  const subtitles = config.subtitles ?? createDefaultMarginConfig().subtitles;
  const learning = normalizeSubtitleLearningSettings(config.targetLang, subtitles);
  if (
    subtitles.lockOriginalAudio === learning.lockOriginalAudio &&
    subtitles.nativeVideoLearning === learning.nativeVideoLearning &&
    subtitles.secondaryTargetLang === learning.secondaryTargetLang
  ) return subtitles;
  return { ...subtitles, ...learning };
}

function backfillScenePromptsOnAssistant(ast: AssistantConfig): boolean {
  let changed = false;
  let donor: Pick<
    AssistantConfig,
    'inputPrompt' | 'selectionPrompt' | 'subtitlePrompt'
  >;

  if (ast.codec === 'delimiter') {
    donor = BUILTIN_ASSISTANTS['builtin-delimiter'];
  } else if (ast.codec === 'yaml') {
    donor =
      ast.id === 'builtin-yaml-thinking'
        ? BUILTIN_ASSISTANTS['builtin-yaml-thinking']
        : BUILTIN_ASSISTANTS['builtin-yaml'];
  } else if (ast.codec === 'json-batch') {
    donor = {
      inputPrompt:
        '{{glossary_prompt}}Rewrite and translate into concise, idiomatic, native-speaker {{to}} ready to send or post. Respond ONLY with JSON `[{"id":1,"trans":"..."}]`:\n{{json}}',
      selectionPrompt:
        '{{title_prompt}}{{glossary_prompt}}Translate the selected passage into crisp, natural {{to}}. Respond ONLY with JSON `[{"id":1,"trans":"..."}]`:\n{{json}}',
      subtitlePrompt:
        '{{title_prompt}}{{glossary_prompt}}Translate each subtitle cue into natural spoken {{to}} keeping exact cue `id` alignment. Respond ONLY with JSON `[{"id":1,"trans":"..."}]`:\n{{json}}',
    };
  } else {
    donor = {
      inputPrompt: '{{text}}',
      selectionPrompt: '{{text}}',
      subtitlePrompt: '{{text}}',
    };
  }

  if (!ast.inputPrompt?.trim() && donor.inputPrompt) {
    ast.inputPrompt = donor.inputPrompt;
    changed = true;
  }
  if (!ast.selectionPrompt?.trim() && donor.selectionPrompt) {
    ast.selectionPrompt = donor.selectionPrompt;
    changed = true;
  }
  if (!ast.subtitlePrompt?.trim() && donor.subtitlePrompt) {
    ast.subtitlePrompt = donor.subtitlePrompt;
    changed = true;
  }

  return changed;
}

export function backfillStoredConfig(stored: MarginConfig): {
  config: MarginConfig;
  mutated: boolean;
} {
  let mutated = false;
  const defaults = createDefaultMarginConfig();

  for (const provider of Object.values(stored.providers ?? {})) {
    if (!provider) continue;
    if (!['provider-default', 'low', 'disabled', 'enabled'].includes(provider.thinkingPolicy?.mode) ||
        (provider.thinkingPolicy.mode === 'low' && provider.protocol !== 'openai-chat')) {
      provider.thinkingPolicy = { mode: 'provider-default' };
      mutated = true;
    }
    const id = provider.fallbackProviderId;
    if (id !== undefined && (typeof id !== 'string' || !id || id === provider.id || !Object.hasOwn(stored.providers, id))) {
      delete provider.fallbackProviderId;
      mutated = true;
    }
  }

  // 1. Subtitle scales & preset backfill
  if (!stored.subtitles) {
    stored.subtitles = structuredClone(defaults.subtitles);
    mutated = true;
  } else {
    const sub = stored.subtitles as Partial<MarginConfig['subtitles']>;
    const legacyTransScale = clampSubtitleScale(sub.fontSizePercent, 70);
    const nextSourceScale = clampSubtitleScale(sub.sourceScalePercent, 100);
    const nextTransScale = clampSubtitleScale(
      sub.translationScalePercent,
      legacyTransScale,
    );
    const nextPreset =
      sub.stylePreset === 'youtube-native' ||
      sub.stylePreset === 'cinema-outline' ||
      sub.stylePreset === 'warm-paper'
        ? sub.stylePreset
        : 'youtube-native';
    const nextBgOpacity =
      sub.bgOpacityPercent === null || sub.bgOpacityPercent === undefined
        ? null
        : Number.isFinite(Number(sub.bgOpacityPercent))
          ? Math.max(0, Math.min(100, Math.round(Number(sub.bgOpacityPercent))))
          : null;
    const nextTranslationTint =
      sub.translationTint === 'warm-ivory' ||
      sub.translationTint === 'amber' ||
      sub.translationTint === 'cyan' ||
      sub.translationTint === 'follow'
        ? sub.translationTint
        : 'follow';

    if (
      sub.sourceScalePercent !== nextSourceScale ||
      sub.translationScalePercent !== nextTransScale ||
      sub.fontSizePercent !== nextTransScale ||
      sub.stylePreset !== nextPreset ||
      sub.bgOpacityPercent !== nextBgOpacity ||
      sub.translationTint !== nextTranslationTint
    ) {
      stored.subtitles = {
        ...defaults.subtitles,
        ...sub,
        sourceScalePercent: nextSourceScale,
        translationScalePercent: nextTransScale,
        fontSizePercent: nextTransScale,
        stylePreset: nextPreset,
        bgOpacityPercent: nextBgOpacity,
        translationTint: nextTranslationTint,
      };
      mutated = true;
    }
  }

  const subtitles = normalizedSubtitles(stored);
  if (stored.subtitles !== subtitles) {
    stored.subtitles = subtitles;
    mutated = true;
  }

  // 2. Webpage auto-translate mode & language list backfill (v2.2.0 default: `'foreign'`)
  if (!stored.webpage) {
    stored.webpage = structuredClone(defaults.webpage);
    mutated = true;
  } else {
    const wp = stored.webpage as Partial<MarginConfig['webpage']>;
    const hasValidMode =
      wp.autoTranslateMode === 'off' ||
      wp.autoTranslateMode === 'whitelist' ||
      wp.autoTranslateMode === 'foreign';
    if (!hasValidMode) {
      stored.webpage.autoTranslateMode = 'foreign';
      stored.webpage.autoTranslateMatches = true;
      stored.webpage.autoTranslateLanguages ??= [];
      mutated = true;
    } else if (!Array.isArray(stored.webpage.autoTranslateLanguages)) {
      stored.webpage.autoTranslateLanguages = [];
      mutated = true;
    }
  }

  // 3. Enabled built-in glossary packs backfill
  if (!Array.isArray(stored.enabledGlossaryPacks)) {
    stored.enabledGlossaryPacks = [...(defaults.enabledGlossaryPacks ?? [])];
    mutated = true;
  }

  // 4. Ensure `assistants` map & `builtin-yaml-thinking` preset exist
  if (!stored.assistants || typeof stored.assistants !== 'object') {
    stored.assistants = cloneBuiltinAssistants();
    mutated = true;
  } else if (!stored.assistants['builtin-yaml-thinking']) {
    stored.assistants['builtin-yaml-thinking'] = cloneAssistantConfig(
      BUILTIN_ASSISTANTS['builtin-yaml-thinking'],
    );
    mutated = true;
  }

  // 5. Prompt System v2 Editorial Upgrade & stock Aloxaf `custom` channel migration
  if ((stored.promptSystemVersion ?? 1) < 2) {
    const customAst = stored.assistants['custom'];
    const customPromptBody = customAst
      ? `${customAst.multiplePrompt ?? customAst.prompt ?? ''}\n${customAst.systemPrompt ?? ''}\n${customAst.multipleSystemPrompt ?? ''}`
      : '';
    const isStockAloxafCustom = Boolean(
      customAst &&
        customAst.name?.includes('泛用翻译大师') &&
        ((customAst.multiplePrompt ?? customAst.prompt ?? '').includes('thinking:') ||
          /\bthinking\s*:|\bthinking\b[\s\S]*?\btrans\b/i.test(customPromptBody)),
    );

    stored.assistants['builtin-yaml'] = cloneAssistantConfig(
      BUILTIN_ASSISTANTS['builtin-yaml'],
    );
    stored.assistants['builtin-yaml-thinking'] = cloneAssistantConfig(
      BUILTIN_ASSISTANTS['builtin-yaml-thinking'],
    );
    stored.assistants['builtin-delimiter'] = cloneAssistantConfig(
      BUILTIN_ASSISTANTS['builtin-delimiter'],
    );

    for (const ast of Object.values(stored.assistants)) {
      if (ast && typeof ast === 'object') {
        backfillScenePromptsOnAssistant(ast);
      }
    }

    if (isStockAloxafCustom && stored.providers) {
      for (const prov of Object.values(stored.providers)) {
        if (prov && prov.assistantId === 'custom') {
          prov.assistantId = 'builtin-yaml';
        }
      }
    }

    stored.promptSystemVersion = 2;
    mutated = true;
  }

  // 6. Prompt System v3 Sliding Context (`thread_prompt` & `context_window_prompt`) non-destructive refresh
  if ((stored.promptSystemVersion ?? 1) < 3) {
    const v2StockPrompts: Readonly<Record<string, string>> = {
      'builtin-yaml':
        '{{title_prompt}}{{summary_prompt}}{{style_prompt}}{{glossary_prompt}}Translate into {{to}}:\n<yaml>\n{{yaml}}\n</yaml>',
      'builtin-yaml-thinking':
        '{{title_prompt}}{{summary_prompt}}{{style_prompt}}{{glossary_prompt}}Translate into {{to}} with brief `thinking` and polished `trans`:\n<yaml>\n{{yaml}}\n</yaml>',
      'builtin-delimiter':
        '{{title_prompt}}{{style_prompt}}{{glossary_prompt}}{{text}}',
    };

    for (const builtinId of [
      'builtin-yaml',
      'builtin-yaml-thinking',
      'builtin-delimiter',
    ] as const) {
      const targetBuiltin = BUILTIN_ASSISTANTS[builtinId];
      const existing = stored.assistants[builtinId];
      if (!existing) {
        stored.assistants[builtinId] = cloneAssistantConfig(targetBuiltin);
        continue;
      }
      existing.env ??= {};
      existing.env.thread_prompt ??= targetBuiltin.env.thread_prompt;
      existing.env.context_window_prompt ??=
        targetBuiltin.env.context_window_prompt;

      if (existing.prompt === v2StockPrompts[builtinId]) {
        existing.prompt = targetBuiltin.prompt;
      }
    }

    stored.promptSystemVersion = 3;
    mutated = true;
  }

  return { config: stored, mutated };
}

async function readAndBackfillMarginConfigUnlocked(): Promise<MarginConfig> {
  const stored = await rawGet<MarginConfig>(BRAND.storageKeyConfig);
  if (!stored || stored.schemaVersion !== 2) {
    const defaults = createDefaultMarginConfig();
    try {
      await rawSet(BRAND.storageKeyConfig, defaults);
    } catch {
      // Best-effort initial backfill write: never block config reads on storage quota errors
    }
    return defaults;
  }
  const { config, mutated } = backfillStoredConfig(stored);
  if (mutated) {
    try {
      await rawSet(BRAND.storageKeyConfig, config);
    } catch {
      // Best-effort migration backfill write: never block config reads on storage quota errors
    }
  }
  return config;
}

async function saveMarginConfigUnlocked(input: MarginConfig): Promise<MarginConfig> {
  const subtitles = normalizedSubtitles(input);
  const config = subtitles === input.subtitles ? input : { ...input, subtitles };
  await rawSet(BRAND.storageKeyConfig, config);
  invalidateSnapshot();
  if (!hasChromeStorage()) {
    for (const listener of memoryListeners) {
      listener(clonePlainValue(config));
    }
  }
  return config;
}

export async function getMarginConfig(): Promise<MarginConfig> {
  if (!storageKeyLocks.has(BRAND.storageKeyConfig)) {
    const stored = await rawGet<MarginConfig>(BRAND.storageKeyConfig);
    if (
      stored &&
      stored.schemaVersion === 2 &&
      !storageKeyLocks.has(BRAND.storageKeyConfig)
    ) {
      const { config, mutated } = backfillStoredConfig(clonePlainValue(stored));
      if (!mutated) {
        return config;
      }
    }
  }
  return withStorageKeyLock(BRAND.storageKeyConfig, () =>
    readAndBackfillMarginConfigUnlocked(),
  );
}

let snapshot: Promise<Readonly<MarginConfig>> | undefined;
let snapshotEvents: typeof chrome.storage.onChanged | undefined;
function invalidateSnapshot() {
  snapshot = undefined;
}
function onSnapshotChange(changes: Record<string, chrome.storage.StorageChange>, area: string) {
  if (area === 'local' && Object.hasOwn(changes, BRAND.storageKeyConfig)) invalidateSnapshot();
}
function freezeTree(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  for (const child of Object.values(value)) freezeTree(child);
  Object.freeze(value);
}

/** Worker-only hot path. Editors still receive private mutable getMarginConfig drafts. */
export function getMarginConfigSnapshot(): Promise<Readonly<MarginConfig>> {
  const events = globalThis.chrome?.storage?.onChanged;
  if (events !== snapshotEvents) {
    snapshotEvents?.removeListener?.(onSnapshotChange);
    events?.addListener(onSnapshotChange);
    snapshotEvents = events;
    invalidateSnapshot();
  }
  if (snapshot) return snapshot;
  const pending = getMarginConfig().then(config => {
    // An intervening save / storage event supersedes even a late read.
    if (snapshot !== pending) return getMarginConfigSnapshot();
    freezeTree(config);
    return config;
  });
  snapshot = pending;
  void pending.catch(() => {
    if (snapshot === pending) invalidateSnapshot();
  });
  return pending;
}

export async function saveMarginConfig(config: MarginConfig): Promise<void> {
  await withStorageKeyLock(BRAND.storageKeyConfig, () => saveMarginConfigUnlocked(config));
}

export async function updateMarginConfig(
  mutator: (draft: MarginConfig) => MarginConfig | void,
): Promise<MarginConfig> {
  return withStorageKeyLock(BRAND.storageKeyConfig, async () => {
    const current = await readAndBackfillMarginConfigUnlocked();
    const draft = clonePlainValue(current);
    const next = mutator(draft) ?? draft;
    return saveMarginConfigUnlocked(next);
  });
}

export function onMarginConfigChanged(
  listener: (config: MarginConfig) => void,
): () => void {
  if (hasChromeStorage() && chrome.storage.onChanged) {
    const handler = (
      changes: { [key: string]: chrome.storage.StorageChange },
      areaName: string,
    ) => {
      if (areaName === 'local' && changes[BRAND.storageKeyConfig]?.newValue) {
        listener(changes[BRAND.storageKeyConfig].newValue as MarginConfig);
      }
    };
    chrome.storage.onChanged.addListener(handler);
    return () => {
      try {
        globalThis.chrome?.storage?.onChanged?.removeListener(handler);
      } catch {
        // Ignore removal errors when extension context is invalidated
      }
    };
  }
  memoryListeners.add(listener);
  return () => {
    memoryListeners.delete(listener);
  };
}

async function readPrunedCapabilityCacheUnlocked(): Promise<ModelCapabilityMap> {
  const raw =
    (await rawGet<ModelCapabilityMap>(BRAND.storageKeyCapabilityCache)) ?? {};
  const now = Date.now();
  const pruned: ModelCapabilityMap = {};
  for (const [k, entry] of Object.entries(raw)) {
    if (entry && now - entry.updatedAt <= CAPABILITY_TTL_MS) {
      pruned[k] = entry;
    }
  }
  return pruned;
}

// Share cold reads. Learning is visible before best-effort persistence completes.
let capabilityRead: Promise<ModelCapabilityMap> | undefined;
let learned: ModelCapabilityMap = {};
let watchingCapabilities = false;

function invalidateCapabilities() {
  capabilityRead = undefined;
  learned = {};
}

function loadCapabilities(): Promise<ModelCapabilityMap> {
  if (!watchingCapabilities && typeof globalThis.chrome?.storage?.onChanged?.addListener === 'function') {
    chrome.storage.onChanged.addListener((changes, area) => {
      const change = changes[BRAND.storageKeyCapabilityCache];
      if (area !== 'local' || !change) return;
      if (!change.newValue || Object.keys(change.newValue).length === 0) invalidateCapabilities();
      else {
        const persisted = change.newValue as ModelCapabilityMap;
        for (const [key, local] of Object.entries(learned)) {
          if (persisted[key]?.updatedAt >= local.updatedAt) delete learned[key];
        }
        capabilityRead = Promise.resolve(persisted);
      }
    });
    watchingCapabilities = true;
  }
  capabilityRead ??= readPrunedCapabilityCacheUnlocked().catch(() => {
    capabilityRead = undefined;
    return {};
  });
  return capabilityRead;
}

export async function getModelCapability(key: string): Promise<ModelCapabilityEntry | undefined> {
  const saved = (await loadCapabilities())[key];
  const entry = learned[key] ? { ...saved, ...learned[key] } : saved;
  return entry && Date.now() - entry.updatedAt <= CAPABILITY_TTL_MS ? entry : undefined;
}

export async function getCapabilityCache(): Promise<ModelCapabilityMap> {
  const cache = { ...await loadCapabilities() };
  for (const [key, entry] of Object.entries(learned)) {
    cache[key] = { ...cache[key], ...entry };
  }
  for (const key of Object.keys(cache)) {
    if (Date.now() - cache[key].updatedAt > CAPABILITY_TTL_MS) delete cache[key];
  }
  return cache;
}

export async function recordModelCapability(
  capabilityKey: string,
  entry: ModelCapabilityEntry,
): Promise<void> {
  learned[capabilityKey] = { ...learned[capabilityKey], ...entry };
  try {
    await withStorageKeyLock(BRAND.storageKeyCapabilityCache, async () => {
      const cache = await readPrunedCapabilityCacheUnlocked();
      cache[capabilityKey] = {
        ...cache[capabilityKey],
        ...entry,
      };
      await rawSet(BRAND.storageKeyCapabilityCache, cache);
    });
  } catch {
    // Best-effort capability persistence: never fail live translations on storage quota errors
  }
}

export async function clearCapabilityCache(): Promise<void> {
  invalidateCapabilities();
  capabilityRead = Promise.resolve({});
  return withStorageKeyLock(BRAND.storageKeyCapabilityCache, () =>
    rawSet(BRAND.storageKeyCapabilityCache, {}),
  );
}

async function readDiagnosticsLogUnlocked(): Promise<DiagnosticSnapshot[]> {
  return (await rawGet<DiagnosticSnapshot[]>(BRAND.storageKeyDiagnostics)) ?? [];
}

let diagnosticTimer: ReturnType<typeof setTimeout> | undefined;
let pendingDiagnostics: DiagnosticSnapshot[] = [];
let diagnosticLimit = 50;

function flushDiagnostics(): Promise<void> {
  clearTimeout(diagnosticTimer);
  diagnosticTimer = undefined;
  const batch = pendingDiagnostics;
  if (!batch.length) return Promise.resolve();
  pendingDiagnostics = [];
  const limit = diagnosticLimit;
  return withStorageKeyLock(BRAND.storageKeyDiagnostics, async () => {
    const existing = await readDiagnosticsLogUnlocked();
    await rawSet(BRAND.storageKeyDiagnostics, batch.concat(existing).slice(0, limit));
  }).catch(() => {});
}

export async function getDiagnosticsLog(): Promise<DiagnosticSnapshot[]> {
  await flushDiagnostics();
  return withStorageKeyLock(BRAND.storageKeyDiagnostics, readDiagnosticsLogUnlocked);
}

export async function appendDiagnosticSnapshot(
  snapshot: DiagnosticSnapshot,
  maxEntries = 50,
): Promise<void> {
  diagnosticLimit = maxEntries;
  pendingDiagnostics.unshift(snapshot);
  if (pendingDiagnostics.length > maxEntries) pendingDiagnostics.length = maxEntries;
  diagnosticTimer ??= setTimeout(() => void flushDiagnostics(), 100);
}

export async function clearDiagnosticsLog(): Promise<void> {
  pendingDiagnostics = [];
  clearTimeout(diagnosticTimer);
  diagnosticTimer = undefined;
  return withStorageKeyLock(BRAND.storageKeyDiagnostics, () =>
    rawSet(BRAND.storageKeyDiagnostics, []),
  );
}

function pinHappyDomMutationObserverCallbacksForTests(): void {
  const win = (globalThis as unknown as { window?: Record<string, unknown> })
    .window;
  if (!win || !('happyDOM' in win) || typeof MutationObserver === 'undefined') {
    return;
  }
  const proto = MutationObserver.prototype as unknown as {
    observe: (target: Node, options?: MutationObserverInit) => void;
    __marginWeakRefPinned?: boolean;
  };
  if (proto.__marginWeakRefPinned) return;
  const origObserve = proto.observe;
  proto.observe = function patchedObserve(
    this: MutationObserver,
    target: Node,
    options?: MutationObserverInit,
  ) {
    origObserve.call(this, target, options);
    if (target && typeof target === 'object') {
      const mlSym = Object.getOwnPropertySymbols(target).find(
        (s) => s.description === 'mutationListeners',
      );
      const list = mlSym
        ? (target as unknown as Record<symbol, unknown>)[mlSym]
        : undefined;
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && typeof item === 'object') {
            const rec = item as {
              callback?: WeakRef<(...args: unknown[]) => void>;
              __strongCallback?: (...args: unknown[]) => void;
            };
            if (rec.callback instanceof WeakRef && !rec.__strongCallback) {
              rec.__strongCallback = rec.callback.deref();
            }
          }
        }
      }
    }
  };
  proto.__marginWeakRefPinned = true;
}

/** Test-only helper to reset in-memory storage between unit tests. */
export function resetMemoryStorageForTests(): void {
  invalidateSnapshot();
  snapshotEvents?.removeListener?.(onSnapshotChange);
  snapshotEvents = undefined;
  invalidateCapabilities();
  watchingCapabilities = false;
  clearTimeout(diagnosticTimer);
  diagnosticTimer = undefined;
  pendingDiagnostics = [];
  memoryFallback.clear();
  memoryListeners.clear();
  storageKeyLocks.clear();
  pinHappyDomMutationObserverCallbacksForTests();
}
