// SPDX-License-Identifier: Apache-2.0
import { setTheme, type ThemeChoice } from '@frapto/ui';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { loadPrefs, safeStorage, savePrefs, type Lang } from '../../i18n/prefs';

const THEMES: ThemeChoice[] = ['system', 'light', 'dark'];

/** Applies the stored theme before first paint. Called once from main.tsx. */
export function initTheme(): ThemeChoice {
  const theme = loadPrefs().theme ?? 'system';
  setTheme(theme);
  return theme;
}

function Glyph({ theme }: { theme: ThemeChoice }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="10" cy="10" r="6.5" />
      {theme === 'system' && <path d="M10 3.5a6.5 6.5 0 0 1 0 13z" fill="currentColor" />}
      {theme === 'dark' && <circle cx="10" cy="10" r="6.5" fill="currentColor" />}
    </svg>
  );
}

/**
 * Endonyms: each language is named in itself, on purpose, so they are not
 * translated and do not go through i18n. The no-restricted-syntax rule only
 * flags JSX text and text attributes, so this object literal is exempt by
 * design; i18n.test.ts pins both the rule scope and these two values.
 */
const NAMES: Record<Lang, string> = { ja: '日本語', en: 'English' };

/**
 * Language and theme. These are the only two things stored on this machine
 * (localStorage['frapto.ui']).
 */
export function PrefControls({ expanded }: { expanded: boolean }) {
  const { t, i18n } = useTranslation();
  const lang: Lang = i18n.language === 'ja' ? 'ja' : 'en';
  const [theme, setThemeState] = useState<ThemeChoice>(() => loadPrefs().theme ?? 'system');

  const switchLang = useCallback(() => {
    const next: Lang = lang === 'ja' ? 'en' : 'ja';
    void i18n.changeLanguage(next);
    document.documentElement.lang = next;
    savePrefs(safeStorage(), { lang: next, theme });
  }, [lang, theme, i18n]);

  const cycleTheme = useCallback(() => {
    const next = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length] ?? 'system';
    setTheme(next);
    setThemeState(next);
    savePrefs(safeStorage(), { lang, theme: next });
  }, [theme, lang]);

  return (
    <div className="app-prefs">
      <button
        type="button"
        className="app-prefs__button"
        onClick={switchLang}
        aria-label={t('shell.lang.button', {
          current: NAMES[lang],
          next: NAMES[lang === 'ja' ? 'en' : 'ja'],
        })}
      >
        <span className="app-prefs__code" aria-hidden="true">
          {lang === 'ja' ? 'JA' : 'EN'}
        </span>
        {expanded && <span className="app-prefs__text">{NAMES[lang]}</span>}
      </button>
      <button
        type="button"
        className="app-prefs__button"
        onClick={cycleTheme}
        aria-label={t('shell.theme.button', { current: t(`shell.theme.${theme}`) })}
      >
        <Glyph theme={theme} />
        {expanded && <span className="app-prefs__text">{t(`shell.theme.${theme}`)}</span>}
      </button>
    </div>
  );
}
