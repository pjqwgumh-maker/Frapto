// SPDX-License-Identifier: Apache-2.0
import { ESLint } from 'eslint';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import en from './en.json';
import ja from './ja.json';
import { createI18n, detectLanguage } from './index';
import { loadPrefs, savePrefs, PREFS_KEY } from './prefs';

describe('i18n', () => {
  it('ja and en have identical key sets', () => {
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());
  });

  it('keys are namespaced as <screen>.<key> and no value is empty', () => {
    for (const [k, v] of [...Object.entries(ja), ...Object.entries(en)]) {
      expect(k).toMatch(/^[a-z][A-Za-z]*(\.[A-Za-z0-9_]+)+$/);
      expect(typeof v === 'string' && v.trim() !== '').toBe(true);
    }
  });

  it('keeps the same {{placeholders}} in both languages', () => {
    const ph = (s: string) => (s.match(/{{\s*\w+\s*}}/g) ?? []).sort().join(',');
    for (const k of Object.keys(en) as (keyof typeof en)[]) expect(ph(ja[k])).toBe(ph(en[k]));
  });

  it('detects ja from navigator.language', () => {
    expect(detectLanguage('ja')).toBe('ja');
    expect(detectLanguage('ja-JP')).toBe('ja');
    expect(detectLanguage('en-US')).toBe('en');
    expect(detectLanguage('fr')).toBe('en');
    expect(detectLanguage(undefined)).toBe('en');
  });

  it('a stored choice wins over the OS language', () => {
    savePrefs(localStorage, { lang: 'en' });
    expect(createI18n({ navigatorLanguage: 'ja-JP' }).language).toBe('en');
  });

  it('persists only {lang, theme} in localStorage', async () => {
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

  it('ignores a corrupt or hostile stored value', () => {
    localStorage.setItem(PREFS_KEY, '{"lang":"xx","theme":"neon","token":"t"}');
    expect(loadPrefs(localStorage)).toEqual({});
    localStorage.setItem(PREFS_KEY, 'not json');
    expect(loadPrefs(localStorage)).toEqual({});
  });

  it('formats numbers and dates with Intl for the language', () => {
    const i = createI18n({ navigatorLanguage: 'en' });
    expect(i.t('shell.liveRequests', { count: 1234 })).toContain('1,234');
  });
});

describe('hard-coded string lint', () => {
  const root = join(import.meta.dirname, '..', '..', '..', '..');
  const eslint = new ESLint({ cwd: root });
  const file = join(root, 'apps/relay-desktop/src/features/connect/Probe.tsx');

  it('has no hard-coded user-facing string in features (lint)', async () => {
    const bad = `export const A = () => <p title="x y" aria-label="ラベル">こんにちは</p>;`;
    const [r] = await eslint.lintText(bad, { filePath: file });
    expect(r?.messages.filter((m) => m.ruleId === 'no-restricted-syntax').length).toBeGreaterThan(
      2,
    );
    const ok = `export const A = ({ t }: { t: (k: string) => string }) => <p>{t('connect.title')}</p>;`;
    const [g] = await eslint.lintText(ok, { filePath: file });
    expect(g?.messages.filter((m) => m.ruleId === 'no-restricted-syntax')).toEqual([]);
  }, 60_000);

  it('the real source tree passes the rule', async () => {
    const results = await eslint.lintFiles(['apps/relay-desktop/src/**/*.{ts,tsx}']);
    const msgs = results.flatMap((r) =>
      r.messages
        .filter((m) => m.ruleId === 'no-restricted-syntax')
        .map((m) => `${r.filePath}:${m.line}`),
    );
    expect(msgs).toEqual([]);
  }, 60_000);
});
