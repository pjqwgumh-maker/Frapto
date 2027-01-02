// SPDX-License-Identifier: Apache-2.0
import i18next, { type i18n as I18n } from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './en.json';
import ja from './ja.json';
import { loadPrefs, safeStorage, type Lang } from './prefs';

export type { Lang } from './prefs';

/** The OS language decides: `ja…` is Japanese, everything else English. */
export function detectLanguage(navigatorLanguage: string | undefined): Lang {
  return navigatorLanguage?.toLowerCase().startsWith('ja') ? 'ja' : 'en';
}

export interface CreateI18nOptions {
  navigatorLanguage?: string | undefined;
  storage?: Storage | undefined;
  /** Only the app's singleton binds react-i18next; test instances must not take it over. */
  bindReact?: boolean;
}

export function createI18n(o: CreateI18nOptions = {}): I18n {
  const instance = i18next.createInstance();
  if (o.bindReact) instance.use(initReactI18next);
  const lng =
    loadPrefs(o.storage ?? safeStorage()).lang ??
    detectLanguage(
      'navigatorLanguage' in o
        ? o.navigatorLanguage
        : typeof navigator === 'undefined'
          ? undefined
          : navigator.language,
    );
  void instance.init({
    lng,
    fallbackLng: 'en',
    initAsync: false,
    resources: { en: { translation: en }, ja: { translation: ja } },
    // Keys are flat strings such as "error.auth"; the dots are part of the name.
    keySeparator: false,
    nsSeparator: false,
    // React escapes on render, and escaping here would double-encode.
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
  return instance;
}

export const i18n: I18n = createI18n({ bindReact: true });

/** For code outside React (it does not re-render on a language change; components use useTranslation). */
export const t: I18n['t'] = i18n.t.bind(i18n);

export default i18n;
