// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect } from '../support/fixtures';
import { atRest, measure } from '../support/measure';
import { eachScene, lookIn, type Scene } from '../support/scenes';
import type { Lang, Theme } from '../support/shoot';

/**
 * axe (WCAG 2.0 and 2.1, A and AA) on every gate, every state of the chat and every dialog, in light and
 * dark and in both languages; the chat also folded (900px). There is no exception table: an empty list is
 * the state this test holds. Reduced motion is checked as well: with it on, nothing animates anywhere.
 */
const COMBOS: [Theme, Lang][] = [
  ['light', 'en'],
  ['dark', 'ja'],
  ['dark', 'en'],
  ['light', 'ja'],
];

eachScene(
  {
    title: (s) =>
      `a11y: ${s.name}: axe finds no wcag2a, wcag2aa or wcag21aa violation in light and dark, ja and en`,
  },
  async (s, c) => {
    const found: string[] = [];
    const widths = s.kind === 'gate' ? [1280] : [1280, 900];
    for (const width of widths) {
      await c.page.setViewportSize({ width, height: 900 });
      for (const [theme, lang] of COMBOS) {
        await lookIn(s, c, theme, lang);
        await atRest(c.page);
        const r = await new AxeBuilder({ page: c.page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
          .analyze();
        // axe ran over something: the page is not an empty shell
        expect(
          r.passes.length,
          `${s.name} ${theme}/${lang}/${width}: axe passed nothing`,
        ).toBeGreaterThan(5);
        for (const v of r.violations)
          found.push(
            `${s.name} ${theme}/${lang}/${width} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`,
          );
      }
    }
    expect(found).toEqual([]);
  },
);

const animated = (s: Scene) =>
  s.name === 'chat-streaming' || s.name === 'chat-outcomes' || s.kind === 'gate';

eachScene(
  { title: (s) => `a11y: ${s.name}: with reduced motion nothing animates`, pick: animated },
  async (s, c) => {
    await c.page.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(async () => (await measure(c.page)).running, { message: s.name }).toEqual([]);
    // and the cord says so itself
    for (const cord of await c.page.locator('.fd-cord').all())
      await expect(cord).toHaveAttribute('data-motion', 'reduce');
  },
);
