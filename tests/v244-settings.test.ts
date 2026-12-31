import { h, render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportMarginConfig } from '@core/migration/exporter';
import { importLegacyConfig } from '@core/migration/importer';
import { BRAND } from '@shared/brand';
import { createDefaultMarginConfig } from '@shared/constants';
import {
  backfillStoredConfig,
  getMarginConfig,
  resetMemoryStorageForTests,
  saveMarginConfig,
  updateMarginConfig,
} from '@shared/storage';
import type { MarginConfig } from '@shared/types';
import { createSaveTracker, normalizeConfigForSave } from '../src/ui/components/save-tracker';
import { ScenesRulesTab } from '../src/ui/options/tabs/ScenesRulesTab';

const defaults = {
  lockOriginalAudio: true,
  nativeVideoLearning: true,
  secondaryTargetLang: 'en',
};

afterEach(() => {
  vi.unstubAllGlobals();
  resetMemoryStorageForTests();
});

describe('YouTube learning settings', () => {
  it('persists missing fields exactly once, retaining the existing typography', async () => {
    const original = createDefaultMarginConfig();
    expect(original.subtitles).toMatchObject(defaults);
    delete original.subtitles.lockOriginalAudio;
    delete original.subtitles.nativeVideoLearning;
    delete original.subtitles.secondaryTargetLang;
    original.subtitles.translationTint = 'amber';
    original.subtitles.sourceScalePercent = 115;
    const data = { [BRAND.storageKeyConfig]: original };
    const set = vi.fn(async (patch: typeof data) => {
      Object.assign(data, structuredClone(patch));
    });
    vi.stubGlobal('chrome', { storage: { local: { get: async () => structuredClone(data), set } } });

    const migrated = await getMarginConfig();
    expect(migrated.subtitles).toMatchObject({
      ...defaults, translationTint: 'amber', sourceScalePercent: 115,
    });
    expect(data[BRAND.storageKeyConfig]).toEqual(migrated);
    expect(await getMarginConfig()).toEqual(migrated);
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('round-trips disabled switches, custom language and styling through a native backup', () => {
    const config = createDefaultMarginConfig();
    Object.assign(config.subtitles, {
      lockOriginalAudio: false, nativeVideoLearning: false, secondaryTargetLang: 'ja',
      translationTint: 'cyan', translationScalePercent: 85, fontSizePercent: 85,
    });
    const imported = importLegacyConfig(exportMarginConfig(config)).config;
    expect(imported.subtitles).toEqual(config.subtitles);
    expect(backfillStoredConfig(imported).mutated).toBe(false);
    expect(normalizeConfigForSave(imported).subtitles).toEqual(config.subtitles);
  });

  it('keeps omitted settings on partial imports and validates against the new native language', () => {
    const base = createDefaultMarginConfig();
    base.subtitles.lockOriginalAudio = false;
    const native = importLegacyConfig({ schemaVersion: 2, targetLang: 'en-US' }, base).config;
    expect(native.subtitles).toMatchObject({ lockOriginalAudio: false, secondaryTargetLang: 'zh-CN' });
    const legacy = importLegacyConfig({
      targetLanguage: 'en',
      subtitleRule: { nativeVideoLearning: false, secondaryTargetLang: 'zh-Hant' },
    }, base).config;
    expect(legacy.subtitles).toMatchObject({
      lockOriginalAudio: false, nativeVideoLearning: false, secondaryTargetLang: 'zh-TW',
    });
    expect(base.subtitles.secondaryTargetLang).toBe('en');
  });

  it.each([
    ['zh-Hans', 'zh-TW', 'en'],
    ['EN_GB', 'en', 'zh-CN'],
    ['en', 'auto', 'zh-CN'],
    ['ja', 'unsupported', 'en'],
    ['ja', ' ZH_tw ', 'zh-TW'],
  ])('validates secondary %s / %s on read, import and save', (targetLang, input, expected) => {
    const draft = createDefaultMarginConfig();
    draft.targetLang = targetLang;
    Object.assign(draft.subtitles, {
      lockOriginalAudio: 'false', nativeVideoLearning: 0, secondaryTargetLang: input,
    });
    const valid = { ...defaults, secondaryTargetLang: expected };
    expect(importLegacyConfig(JSON.stringify(draft)).config.subtitles).toMatchObject(valid);
    const tracker = createSaveTracker();
    expect(tracker.beginUserSave(draft).subtitles).toMatchObject(valid);
    expect(draft.subtitles.secondaryTargetLang).toBe(input);
    const { config, mutated } = backfillStoredConfig(draft);
    expect(mutated).toBe(true);
    expect(config.subtitles).toMatchObject(valid);
    expect(tracker.observePersisted(config)).toBe(true);
    expect(backfillStoredConfig(config).mutated).toBe(false);
  });

  it('returns the persisted language when a direct update changes the native target', async () => {
    const config = createDefaultMarginConfig();
    config.subtitles.secondaryTargetLang = 'ja';
    await saveMarginConfig(config);
    const saved = await updateMarginConfig((draft) => {
      draft.targetLang = 'ja-JP';
    });
    expect(saved.subtitles.secondaryTargetLang).toBe('en');
    expect(await getMarginConfig()).toEqual(saved);
  });

  it('filters native variants and preserves the learning language while disabled in both locales', () => {
    const draft = createDefaultMarginConfig();
    const root = document.createElement('div');
    function refresh() {
      render(h(ScenesRulesTab, {
        draft,
        onMutate: (mutate: (d: MarginConfig) => void) => {
          mutate(draft);
          refresh();
        },
      }), root);
    }
    try {
      refresh();
      const select = root.querySelector<HTMLSelectElement>('select[aria-label="学习语言"]')!;
      expect(select.value).toBe('en');
      expect(Array.from(select.options, (o) => o.value)).not.toContain('auto');
      expect(Array.from(select.options).some((o) => o.value.startsWith('zh'))).toBe(false);
      select.value = 'ja';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      expect(draft.subtitles.secondaryTargetLang).toBe('ja');
      const sample = root.querySelector<HTMLSpanElement>('[data-testid="subtitle-preview-source"] span');
      expect(sample?.lang).toBe('ja');
      root.querySelector<HTMLButtonElement>('[aria-label="锁定原声音轨"]')!.click();
      root.querySelector<HTMLButtonElement>('[aria-label="用母语视频学外语"]')!.click();
      expect(select.disabled).toBe(true);
      expect(draft.subtitles.lockOriginalAudio).toBe(false);
      draft.interfaceLang = 'en';
      refresh();
      root.querySelector<HTMLButtonElement>('[aria-label="Learn from native-language videos"]')!.click();
      expect(select.disabled).toBe(false);
      expect(select.value).toBe('ja');
      expect(root.textContent).toContain('Learning language size');
      expect(root.textContent).toContain('Native language tint');
      root.querySelector<HTMLButtonElement>('[aria-label="Learning language size presets"] button:nth-child(2)')!.click();
      root.querySelector<HTMLButtonElement>('[aria-label="Native language tint"] button:nth-child(3)')!.click();
      expect(draft.subtitles).toMatchObject({
        sourceScalePercent: 85, translationScalePercent: 70, translationTint: 'amber',
      });
      draft.targetLang = 'ja';
      refresh();
      expect(select.value).toBe('en');
      expect(normalizeConfigForSave(draft).subtitles.secondaryTargetLang).toBe(select.value);
    } finally {
      render(null, root);
    }
  });
});
