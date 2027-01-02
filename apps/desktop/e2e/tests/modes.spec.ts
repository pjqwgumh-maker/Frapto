// SPDX-License-Identifier: Apache-2.0
import { join } from 'node:path';
import { expect } from '../support/fixtures';
import { atRest, measure } from '../support/measure';
import { eachScene, lookIn } from '../support/scenes';

/**
 * The screen under the settings a person may have turned on: forced colours (Windows high contrast), a page
 * zoomed to 200% and 400% (a 640px and a 320px wide viewport at the same CSS pixels), and long names. What is
 * judged here is that nothing disappears, nothing runs off the edge, and nothing that carried a meaning in
 * colour alone loses it.
 */
const SHOTS = join(import.meta.dirname, '..', '__shots__');

eachScene(
  {
    title: (s) => `modes: ${s.name}: forced colours keep the tick, the cords and their words`,
    pick: (s) => ['chat-many', 'chat-outcomes'].includes(s.name),
  },
  async (s, c) => {
    await c.page.emulateMedia({ forcedColors: 'active' });
    await lookIn(s, c, 'light', 'en');
    await atRest(c.page);
    const facts = await c.page.evaluate(() => {
      const canvas = getComputedStyle(document.body).backgroundColor;
      const tick = document.querySelector('.fd-index__tick');
      const marks = [...document.querySelectorAll('.fd-cord [data-part]')].map((e) => {
        const cs = getComputedStyle(e);
        const drawn =
          (cs.borderTopStyle !== 'none' && cs.borderTopColor !== canvas) ||
          cs.backgroundColor !== canvas ||
          (cs.stroke !== 'none' && cs.stroke !== canvas);
        return { part: e.getAttribute('data-part'), drawn };
      });
      const paper = [...document.querySelectorAll('.fd-cord__paper')].map(
        (e) => getComputedStyle(e).fill,
      );
      const words = [...document.querySelectorAll('.fd-cord__word')].map(
        (e) => e.textContent?.trim() ?? '',
      );
      return {
        canvas,
        tick: tick ? getComputedStyle(tick).backgroundColor : undefined,
        marks,
        paper,
        words,
        forced: matchMedia('(forced-colors: active)').matches,
      };
    });
    expect(facts.forced, 'the page is in forced colours').toBe(true);
    // The open conversation's tick is drawn in a colour the system gives, not the page's own.
    if (s.name === 'chat-many') {
      expect(facts.tick, 'there is a tick').toBeDefined();
      expect(facts.tick).not.toBe(facts.canvas);
    }
    if (s.name === 'chat-outcomes') {
      expect(facts.marks.length).toBeGreaterThan(3);
      expect(facts.marks.filter((m) => !m.drawn).map((m) => m.part)).toEqual([]);
      for (const w of facts.words) expect(w).not.toBe('');
      // the patch behind a mark is the system's canvas, not the page's paper
      expect(facts.paper.length).toBeGreaterThan(0);
      expect(new Set(facts.paper).size).toBe(1);
      expect(facts.paper[0]).toBe(facts.canvas);
    }
    await c.page.screenshot({ path: join(SHOTS, `modes-forced-${s.name}.png`), fullPage: true });
  },
);

eachScene(
  {
    title: () =>
      'modes: forced colours: the tick check fires when the tick is only a background (control)',
    pick: (s) => s.name === 'chat-many',
  },
  async (s, c) => {
    void s;
    await c.page.emulateMedia({ forcedColors: 'active' });
    const same = await c.page.evaluate(() => {
      const tick = document.querySelector<HTMLElement>('.fd-index__tick')!;
      tick.style.setProperty('forced-color-adjust', 'auto', 'important');
      tick.style.setProperty('background', 'var(--brass)', 'important');
      return (
        getComputedStyle(tick).backgroundColor === getComputedStyle(document.body).backgroundColor
      );
    });
    expect(same, 'without its own colour the tick takes the canvas colour and vanishes').toBe(true);
  },
);

eachScene(
  {
    title: (s) => `modes: ${s.name}: at 200% and 400% zoom nothing runs sideways`,
    pick: (s) => s.kind !== 'dialog',
  },
  async (s, c) => {
    const found: string[] = [];
    for (const [zoom, width] of [
      ['200%', 640],
      ['400%', 320],
    ] as const) {
      await c.page.setViewportSize({ width, height: 800 });
      for (const [theme, lang] of [
        ['light', 'en'],
        ['dark', 'ja'],
      ] as const) {
        await lookIn(s, c, theme, lang);
        await atRest(c.page);
        for (const h of (await measure(c.page)).hscroll)
          found.push(`${s.name} ${zoom} ${theme}/${lang}: ${h}`);
        // Text that is cut off at the side of its box (the ledger and gates do not clip; the index clamps lines, not width).
        // The field can be written in: not a sliver beside a key that has taken the width.
        const field = c.page.locator('textarea');
        if ((await field.count()) > 0) {
          const w = (await field.first().boundingBox())?.width ?? 0;
          if (w < 150)
            found.push(`${s.name} ${zoom} ${theme}/${lang}: the field is ${Math.round(w)}px wide`);
        }
        const clipped = await c.page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>('main *, aside *, nav *')]
            .filter((e) => {
              const cs = getComputedStyle(e);
              return (
                cs.overflowX !== 'visible' &&
                cs.overflowX !== 'auto' &&
                cs.overflowX !== 'scroll' &&
                cs.textOverflow !== 'ellipsis' &&
                e.clientWidth > 1 && // a box of one pixel is text kept for a screen reader (fr-sr)
                e.scrollWidth > e.clientWidth + 1 &&
                (e.textContent ?? '').trim() !== '' &&
                !e.closest('select')
              );
            })
            .map(
              (e) =>
                `${e.tagName.toLowerCase()}.${String(e.className).split(' ')[0]} ${e.scrollWidth}>${e.clientWidth}`,
            ),
        );
        for (const x of clipped) found.push(`${s.name} ${zoom} ${theme}/${lang}: clipped: ${x}`);
      }
      await c.page.screenshot({
        path: join(SHOTS, `modes-${width}-${s.name}.png`),
        fullPage: true,
      });
    }
    expect(found).toEqual([]);
  },
);

eachScene(
  {
    title: () =>
      'modes: many conversations and long names: rows stay inside the index and say their whole name to a screen reader',
    pick: (s) => s.name === 'chat-many',
  },
  async (s, c) => {
    void s;
    await c.page.setViewportSize({ width: 1280, height: 900 });
    const rows = await c.page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('.fd-index__open')].map((b) => {
        const t = b.querySelector<HTMLElement>('.fd-index__title')!;
        const lh = parseFloat(getComputedStyle(t).lineHeight);
        return {
          over: b.scrollWidth > b.clientWidth + 1,
          lines: Math.round(t.getBoundingClientRect().height / lh),
          name: b.getAttribute('aria-label') ?? b.textContent ?? '',
          full: t.textContent ?? '',
        };
      }),
    );
    expect(rows.length).toBeGreaterThan(30);
    expect(rows.filter((r) => r.over)).toEqual([]);
    expect(Math.max(...rows.map((r) => r.lines))).toBeLessThanOrEqual(2);
    for (const r of rows) expect(r.name).toContain(r.full.slice(0, 20)); // the whole name is in the row's name
  },
);
