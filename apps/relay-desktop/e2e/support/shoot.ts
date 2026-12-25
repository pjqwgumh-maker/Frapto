// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { shotsDir, type Lang, type Theme } from './gallery';

/**
 * Screenshots of the CONNECTED app (a real relay behind it), one PNG per
 * theme x language x width, into e2e/__shots__/. Task 16 builds its screen
 * matrix on this. Language and theme are switched with the shell's own
 * buttons, so the stored prefs and the document attributes end up as a user's
 * would; the token stays in memory throughout (no reload).
 */
export interface ShootMatrix {
  themes?: Theme[];
  langs?: Lang[];
  widths?: number[];
  height?: number;
  /** Full page (default) or just the viewport. */
  fullPage?: boolean;
}

export const MINIMUM_MATRIX: Required<Pick<ShootMatrix, 'themes' | 'langs' | 'widths'>> & {
  combos: [Theme, Lang, number][];
} = {
  themes: ['light', 'dark'],
  langs: ['en', 'ja'],
  widths: [900, 1280, 1600],
  // The minimum the Phase 2a-2 plan asks of every screen.
  combos: [
    ['light', 'en', 1280],
    ['dark', 'ja', 1280],
    ['light', 'ja', 900],
  ],
};

export async function setLang(page: Page, lang: Lang): Promise<void> {
  const html = page.locator('html');
  if ((await html.getAttribute('lang')) === lang) return;
  await page.locator('button[aria-label^="Language:"], button[aria-label^="言語"]').first().click();
  await page.waitForFunction((l) => document.documentElement.lang === l, lang);
}

export async function setThemeChoice(page: Page, theme: Theme): Promise<void> {
  const btn = page.locator('button[aria-label^="Theme:"], button[aria-label^="テーマ"]').first();
  // system -> light -> dark -> system; at most three presses.
  for (let i = 0; i < 3; i++) {
    if ((await page.locator('html').getAttribute('data-theme')) === theme) return;
    await btn.click();
  }
  throw new Error(`could not reach theme ${theme}`);
}

/** Returns the written paths. */
export async function shoot(page: Page, name: string, m: ShootMatrix = {}): Promise<string[]> {
  const themes = m.themes ?? ['light'];
  const langs = m.langs ?? ['en'];
  const widths = m.widths ?? [1280];
  mkdirSync(shotsDir, { recursive: true });
  const paths: string[] = [];
  for (const theme of themes) {
    for (const lang of langs) {
      await setLang(page, lang);
      await setThemeChoice(page, theme);
      for (const width of widths) {
        await page.setViewportSize({ width, height: m.height ?? 900 });
        await page.evaluate(() => document.fonts.ready);
        const path = join(shotsDir, `${name}-${theme}-${lang}-${width}.png`);
        await page.screenshot({ path, fullPage: m.fullPage ?? true });
        paths.push(path);
      }
    }
  }
  return paths;
}
