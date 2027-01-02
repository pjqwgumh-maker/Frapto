// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';

export interface Measure {
  /** The page or a region scrolls sideways (the screen must not, 900 to 1600 px). */
  hscroll: string[];
  /** Animations running right now (reduced motion must leave none). */
  running: string[];
}

/**
 * The first measurements of the screen, for the smoke test; Task 19 adds line length, the left edge of the
 * entries, the focus ring and contrast on top of this.
 */
export async function measure(page: Page): Promise<Measure> {
  return page.evaluate(() => {
    const out: Measure = { hscroll: [], running: [] };
    const de = document.documentElement;
    if (de.scrollWidth > de.clientWidth)
      out.hscroll.push(`html ${de.scrollWidth}>${de.clientWidth}`);
    for (const e of document.querySelectorAll('main, aside, nav, section, ul, ol, article')) {
      const cs = getComputedStyle(e);
      if (
        e.scrollWidth > e.clientWidth + 1 &&
        cs.overflowX !== 'visible' &&
        cs.overflowX !== 'hidden'
      ) {
        out.hscroll.push(
          `${e.tagName.toLowerCase()}.${String(e.className)} ${e.scrollWidth}>${e.clientWidth}`,
        );
      }
    }
    for (const a of document.getAnimations()) {
      if (a.playState === 'running') out.running.push(a.id || String(a.constructor.name));
    }
    return out;
  });
}
