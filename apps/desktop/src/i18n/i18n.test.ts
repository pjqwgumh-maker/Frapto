// SPDX-License-Identifier: Apache-2.0
import { ESLint } from 'eslint';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import en from './en.json';
import ja from './ja.json';
import { createI18n, detectLanguage, i18n, t } from './index';
import { loadPrefs, PREFS_KEY, savePrefs } from './prefs';

describe('i18n', () => {
  it('ja and en have the same key set', () => {
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());
    expect(Object.keys(en).length).toBeGreaterThan(30);
  });

  it('keys are namespaced as <area>.<key> and no value is empty', () => {
    for (const [k, v] of [...Object.entries(ja), ...Object.entries(en)]) {
      expect(k).toMatch(/^[a-z][A-Za-z]*(\.[A-Za-z0-9_]+)+$/);
      expect(typeof v === 'string' && v.trim() !== '', k).toBe(true);
    }
  });

  it('keeps the same {{placeholders}} (and their formats) in both languages', () => {
    const ph = (s: string) => (s.match(/{{[^}]*}}/g) ?? []).sort().join(',');
    for (const k of Object.keys(en) as (keyof typeof en)[]) expect(ph(ja[k]), k).toBe(ph(en[k]));
  });

  it('detects ja from navigator.language, everything else is en', () => {
    expect(detectLanguage('ja')).toBe('ja');
    expect(detectLanguage('ja-JP')).toBe('ja');
    expect(detectLanguage('JA-jp')).toBe('ja');
    expect(detectLanguage('en-US')).toBe('en');
    expect(detectLanguage('fr')).toBe('en');
    expect(detectLanguage(undefined)).toBe('en');
  });

  it('a stored choice wins over the OS language', () => {
    savePrefs(localStorage, { lang: 'en' });
    expect(createI18n({ navigatorLanguage: 'ja-JP' }).language).toBe('en');
    localStorage.clear();
    expect(createI18n({ navigatorLanguage: 'ja-JP' }).language).toBe('ja');
    expect(createI18n({ navigatorLanguage: 'de' }).language).toBe('en');
  });

  it('flat keys with dots resolve (keySeparator is off), and a missing key falls back to en, not to a blank', () => {
    const i = createI18n({ navigatorLanguage: 'ja' });
    expect(i.t('error.unexpected')).toBe(ja['error.unexpected']);
    const gap = createI18n({ navigatorLanguage: 'ja' });
    gap.addResource('en', 'translation', 'test.onlyEn', 'only in en');
    expect(gap.t('test.onlyEn')).toBe('only in en');
  });

  it('persists only {lang, theme} in localStorage, and nothing in sessionStorage', async () => {
    const i = createI18n({ navigatorLanguage: 'en' });
    await i.changeLanguage('ja');
    savePrefs(localStorage, { lang: 'ja', theme: 'dark' });
    expect(Object.keys(localStorage)).toEqual([PREFS_KEY]);
    expect(PREFS_KEY).toBe('frapto.ui');
    expect(JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}')).toEqual({
      lang: 'ja',
      theme: 'dark',
    });
    expect(Object.keys(sessionStorage)).toEqual([]);
  });

  it('stored preferences contain only lang and theme, whatever was put in', () => {
    localStorage.setItem(
      PREFS_KEY,
      '{"lang":"en","theme":"dark","token":"frl_secret","chat":"hi"}',
    );
    expect(loadPrefs(localStorage)).toEqual({ lang: 'en', theme: 'dark' });
    savePrefs(localStorage, { lang: 'ja' });
    expect(JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}')).toEqual({
      lang: 'ja',
      theme: 'dark',
    });
    expect(localStorage.getItem(PREFS_KEY)).not.toContain('frl_secret');
  });

  it('ignores a corrupt or hostile stored value', () => {
    localStorage.setItem(PREFS_KEY, '{"lang":"xx","theme":"neon","token":"t"}');
    expect(loadPrefs(localStorage)).toEqual({});
    localStorage.setItem(PREFS_KEY, 'not json');
    expect(loadPrefs(localStorage)).toEqual({});
    localStorage.setItem(PREFS_KEY, '[1,2]');
    expect(loadPrefs(localStorage)).toEqual({});
    localStorage.setItem(PREFS_KEY, 'null');
    expect(loadPrefs(localStorage)).toEqual({});
  });

  it('works when storage is unavailable or throws (nothing is stored, nothing breaks)', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    } as unknown as Storage;
    expect(loadPrefs(broken)).toEqual({});
    expect(() => savePrefs(broken, { lang: 'ja' })).not.toThrow();
    expect(loadPrefs(undefined)).toEqual({});
  });

  it('formats numbers with Intl for the language', () => {
    const e = createI18n({ navigatorLanguage: 'en' });
    expect(e.t('stamp.attemptsMany', { count: 1234 })).toContain('1,234');
    const j = createI18n({ navigatorLanguage: 'ja' });
    expect(j.t('stamp.attemptsMany', { count: 1234 })).toContain('1,234');
  });

  it('the app instance and the exported t() agree', () => {
    expect(t('error.unexpected')).toBe(i18n.t('error.unexpected'));
  });
});

describe('hard-coded string lint rule covers this app', () => {
  const root = join(import.meta.dirname, '..', '..', '..', '..');
  const eslint = new ESLint({ cwd: root });
  const file = join(root, 'apps/desktop/src/features/chat/Probe.tsx');

  it('the eslint rule flags literals in JSX text and text attributes under apps/desktop/src', async () => {
    const bad = `export const A = () => <p title="x y" aria-label="ラベル">こんにちは</p>;`;
    const [r] = await eslint.lintText(bad, { filePath: file });
    expect(r?.messages.filter((m) => m.ruleId === 'no-restricted-syntax').length).toBeGreaterThan(
      2,
    );
    const ok = `export const A = ({ t }: { t: (k: string) => string }) => <p>{t('error.auth')}</p>;`;
    const [g] = await eslint.lintText(ok, { filePath: file });
    expect(g?.messages.filter((m) => m.ruleId === 'no-restricted-syntax')).toEqual([]);
  }, 60_000);
});
