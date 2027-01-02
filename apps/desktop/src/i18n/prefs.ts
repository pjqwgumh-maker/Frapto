// SPDX-License-Identifier: Apache-2.0
import type { ThemeChoice } from '@frapto/ui';

export type Lang = 'ja' | 'en';
export interface Prefs {
  lang?: Lang;
  theme?: ThemeChoice;
}

/** The only thing the app ever writes to localStorage: `{lang, theme}`. */
export const PREFS_KEY = 'frapto.ui';

const isLang = (v: unknown): v is Lang => v === 'ja' || v === 'en';
const isTheme = (v: unknown): v is ThemeChoice => v === 'light' || v === 'dark' || v === 'system';

/** Reads the stored choice; every field is validated, anything else is dropped. */
export function loadPrefs(storage: Storage | undefined = safeStorage()): Prefs {
  try {
    const raw = storage?.getItem(PREFS_KEY);
    if (!raw) return {};
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'object' || v === null) return {};
    const o = v as Record<string, unknown>;
    const out: Prefs = {};
    if (isLang(o['lang'])) out.lang = o['lang'];
    if (isTheme(o['theme'])) out.theme = o['theme'];
    return out;
  } catch {
    return {};
  }
}

/** Merges into the stored choice and writes exactly `{lang?, theme?}`. */
export function savePrefs(storage: Storage | undefined, next: Prefs): void {
  const merged: Prefs = { ...loadPrefs(storage), ...next };
  const out: Record<string, string> = {};
  if (merged.lang) out['lang'] = merged.lang;
  if (merged.theme) out['theme'] = merged.theme;
  try {
    storage?.setItem(PREFS_KEY, JSON.stringify(out));
  } catch {
    // Storage may be unavailable (private mode); the choice then lasts for this session only.
  }
}

export function safeStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}
