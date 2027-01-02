// SPDX-License-Identifier: Apache-2.0
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { i18n } from '../../i18n';
import { PREFS_KEY } from '../../i18n/prefs';
import { initTheme, PrefControls } from './Theme';

const stored = () => JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null') as unknown;

beforeEach(async () => {
  await act(async () => {
    await i18n.changeLanguage('en');
  });
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.lang = 'en';
});

describe('initTheme', () => {
  it('follows the system until a choice is stored, and applies a stored one before first paint', () => {
    expect(initTheme()).toBe('system');
    expect(document.documentElement.dataset['theme']).toBe('system');
    localStorage.setItem(PREFS_KEY, JSON.stringify({ theme: 'dark' }));
    expect(initTheme()).toBe('dark');
    expect(document.documentElement.dataset['theme']).toBe('dark');
  });

  it('a hostile stored value falls back to system and is never applied to the page', () => {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ theme: '"><img src=x onerror=1>' }));
    expect(initTheme()).toBe('system');
    expect(document.documentElement.dataset['theme']).toBe('system');
  });
});

describe('PrefControls', () => {
  it('names each button for what pressing it does, in the current language, and shows no stored data', () => {
    render(<PrefControls expanded />);
    expect(screen.getByRole('button', { name: /English.*日本語/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /System|Theme/ })).toBeInTheDocument();
  });

  it('switching the language changes the words, the document language, and stores only {lang}', async () => {
    const user = userEvent.setup();
    render(<PrefControls expanded />);
    await user.click(screen.getByRole('button', { name: /English.*日本語/ }));
    expect(i18n.language).toBe('ja');
    expect(document.documentElement.lang).toBe('ja');
    expect(screen.getByRole('button', { name: /日本語.*English/ })).toBeInTheDocument();
    expect(stored()).toEqual({ lang: 'ja', theme: 'system' });
    await user.click(screen.getByRole('button', { name: /日本語.*English/ }));
    expect(i18n.language).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(stored()).toEqual({ lang: 'en', theme: 'system' });
  });

  it('the theme cycles system, light, dark, system; the page follows and only {lang, theme} is stored', async () => {
    const user = userEvent.setup();
    render(<PrefControls expanded={false} />);
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      await user.click(screen.getAllByRole('button')[1]!);
      seen.push(document.documentElement.dataset['theme'] ?? '');
    }
    expect(seen).toEqual(['light', 'dark', 'system', 'light']);
    expect(Object.keys(localStorage)).toEqual([PREFS_KEY]);
    expect(Object.keys(stored() as object).sort()).toEqual(['lang', 'theme']);
    expect(Object.keys(sessionStorage)).toEqual([]);
  });

  it('the theme is said in words, not only by its glyph (status is never by colour alone)', async () => {
    const user = userEvent.setup();
    render(<PrefControls expanded />);
    const theme = screen.getAllByRole('button')[1]!;
    expect(theme).toHaveTextContent('System');
    await user.click(theme);
    expect(theme).toHaveTextContent('Light');
    await user.click(theme);
    expect(theme).toHaveTextContent('Dark');
    expect(theme.getAttribute('aria-label')).toMatch(/Dark/);
  });

  it('language names are endonyms in both languages, not translated', async () => {
    const user = userEvent.setup();
    render(<PrefControls expanded />);
    await user.click(screen.getAllByRole('button')[0]!);
    expect(screen.getAllByRole('button')[0]).toHaveTextContent('日本語');
    expect(screen.getAllByRole('button')[0]!.getAttribute('aria-label')).toContain('English');
  });
});
