// SPDX-License-Identifier: Apache-2.0
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from '../support/fixtures';
import { atRest, measure } from '../support/measure';
import { LANGS, THEMES, WIDTHS, eachScene, lookIn } from '../support/scenes';
import { shotsDir } from '../support/shoot';

/**
 * Every screen and state x light|dark x ja|en x 900|1280|1600. Each picture is written to e2e/__shots__
 * (not committed) for the critique; here only what a machine can judge is asserted: the page never
 * scrolls sideways, the page really is in the language and the theme asked for, and the screen still
 * has its one main landmark.
 */
eachScene(
  {
    title: (s) =>
      `matrix: ${s.name}: no horizontal scroll from 900 to 1600 px in ja and en, light and dark`,
  },
  async (s, c) => {
    const { page } = c;
    mkdirSync(shotsDir, { recursive: true });
    const problems: string[] = [];
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      for (const lang of LANGS) {
        for (const theme of THEMES) {
          await lookIn(s, c, theme, lang);
          await expect(page.locator('html')).toHaveAttribute('lang', lang);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          await page.evaluate(() => document.fonts.ready);
          await atRest(page);
          await page.screenshot({
            path: join(shotsDir, `matrix-${s.name}-${theme}-${lang}-${width}.png`),
            fullPage: true,
          });
          const m = await measure(page);
          for (const h of m.hscroll) problems.push(`${theme}/${lang}/${width}: ${h}`);
          await expect(page.locator('main')).toHaveCount(1);
        }
      }
    }
    expect(problems).toEqual([]);
  },
);

/**
 * The ledger scrolls inside the window and opens at its end, so the pictures above show the last entries. For
 * the screens whose point is the whole page of entries, the window is made tall enough to show all of them.
 */
eachScene(
  {
    title: (s) => `matrix: ${s.name}: the whole ledger in one picture`,
    pick: (s) => ['chat-outcomes', 'chat-ja-prose', 'chat-long-content'].includes(s.name),
  },
  async (s, c) => {
    mkdirSync(shotsDir, { recursive: true });
    await c.page.setViewportSize({ width: 1280, height: 2600 });
    for (const [theme, lang] of [
      ['light', 'en'],
      ['dark', 'ja'],
    ] as const) {
      await lookIn(s, c, theme, lang);
      await atRest(c.page);
      await c.page.screenshot({
        path: join(shotsDir, `tall-${s.name}-${theme}-${lang}.png`),
      });
      expect((await measure(c.page)).hscroll).toEqual([]);
    }
  },
);
