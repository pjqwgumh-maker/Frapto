// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type Theme = 'light' | 'dark';
export type Lang = 'ja' | 'en';

export const shotsDir = join(import.meta.dirname, '..', '__shots__');

export async function openGallery(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number; height?: number },
): Promise<void> {
  await page.setViewportSize({ width: o.width ?? 1280, height: o.height ?? 900 });
  await page.goto(`/gallery?lang=${o.lang}&theme=${o.theme}`);
  await page.waitForSelector('main h1');
  await page.evaluate(() => document.fonts.ready);
}

/** Simple screenshot helper until the full harness (Task 15). Full page, PNG into e2e/__shots__/. */
export async function gallery(
  page: Page,
  name: string,
  o: { theme: Theme; lang: Lang; width?: number; grayscale?: boolean },
): Promise<string> {
  await openGallery(page, o);
  // CSSOM, not an injected <style>: the strict CSP would refuse the latter.
  if (o.grayscale)
    await page.evaluate(() => (document.documentElement.style.filter = 'grayscale(1)'));
  mkdirSync(shotsDir, { recursive: true });
  const path = join(shotsDir, `${name}.png`);
  await page.screenshot({ path, fullPage: true });
  return path;
}
