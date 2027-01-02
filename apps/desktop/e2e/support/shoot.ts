// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type Theme = 'light' | 'dark';
export type Lang = 'ja' | 'en';

/** Where the PNGs go (git-ignored). */
export const shotsDir = join(import.meta.dirname, '..', '__shots__');

/** The minimum every screen is photographed in (common rules, UI step 2). */
export const MINIMUM_MATRIX: [Theme, Lang, number][] = [
  ['light', 'en', 1280],
  ['dark', 'ja', 1280],
  ['light', 'ja', 900],
];

export interface ShootMatrix {
  themes?: Theme[];
  langs?: Lang[];
  widths?: number[];
  height?: number;
  /** Full page (default) or just the viewport. */
  fullPage?: boolean;
}

/** The language key of the screen's own controls (PrefControls): its name starts with "Language:" / "言語". */
const LANG_BUTTON = 'button[aria-label^="Language:"], button[aria-label^="言語"]';
const THEME_BUTTON = 'button[aria-label^="Theme:"], button[aria-label^="テーマ"]';

/** Pressed like a person would, so the stored choice and the document attributes end up as theirs. No reload: the screen keeps its state. */
export async function setLang(page: Page, lang: Lang): Promise<void> {
  if ((await page.locator('html').getAttribute('lang')) === lang) return;
  await page.locator(LANG_BUTTON).first().click();
  await page.waitForFunction((l) => document.documentElement.lang === l, lang);
}

/** The theme key cycles system, light, dark: at most three presses reach any of them. */
export async function setTheme(page: Page, theme: Theme): Promise<void> {
  for (let i = 0; i < 3; i++) {
    if ((await page.locator('html').getAttribute('data-theme')) === theme) return;
    await page.locator(THEME_BUTTON).first().click();
  }
  throw new Error(`could not reach theme ${theme}`);
}

/**
 * One PNG per theme x language x width into e2e/__shots__/, named `<name>-<theme>-<lang>-<width>.png`.
 * Returns the written paths. Widths are set on the viewport, so media queries and the folded index apply.
 */
export async function shoot(page: Page, name: string, m: ShootMatrix = {}): Promise<string[]> {
  const themes = m.themes ?? ['light'];
  const langs = m.langs ?? ['en'];
  const widths = m.widths ?? [1280];
  mkdirSync(shotsDir, { recursive: true });
  const paths: string[] = [];
  for (const lang of langs) {
    await setLang(page, lang);
    for (const theme of themes) {
      await setTheme(page, theme);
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
