// SPDX-License-Identifier: Apache-2.0
import { expect } from '../support/fixtures';
import { atRest, proseLines } from '../support/measure';
import { eachScene, lookIn, WIDTHS } from '../support/scenes';

/**
 * Japanese prose in the ledger: a line is at most 34 full-width characters, no line starts with a mark that must
 * not start one, no paragraph ends on a scrap of a few characters, and nothing runs past its box. The measure is
 * taken from the browser's own layout of each character, at the three widths the design is judged at.
 */
const MAX_UNITS = 34;

eachScene(
  {
    title: (s) =>
      `ja-wrap: ${s.name}: long Japanese lines wrap within 34 characters per line and never overflow`,
    pick: (s) => ['chat-ja-prose', 'chat-outcomes', 'chat-long-content'].includes(s.name),
  },
  async (s, c) => {
    const found: string[] = [];
    let seen = 0;
    let longest = 0;
    for (const width of WIDTHS) {
      await c.page.setViewportSize({ width, height: 900 });
      await lookIn(s, c, 'light', 'ja');
      await atRest(c.page);
      const p = await proseLines(c.page);
      const where = `${s.name} ja/${width}`;
      seen += p.lines.length;
      for (const l of p.lines) {
        longest = Math.max(longest, l.units);
        if (l.units > MAX_UNITS) found.push(`${where}: ${l.units} units: "${l.text}"`);
      }
      for (const x of p.scraps) found.push(`${where}: a scrap at the end: ${x}`);
      for (const x of p.badStarts) found.push(`${where}: a line starts with a closing mark: ${x}`);
      for (const x of p.overflow) found.push(`${where}: overflows: ${x}`);
    }
    expect(seen, `${s.name}: the test read lines`).toBeGreaterThan(10);
    if (s.name === 'chat-ja-prose')
      expect(longest, 'the Japanese prose has lines that really are long').toBeGreaterThan(20);
    expect(found).toEqual([]);
  },
);
