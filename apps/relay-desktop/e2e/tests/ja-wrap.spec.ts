// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';
import { SCREENS, visit, type Screen } from '../support/audit';
import { installTauriShim, test, expect } from '../support/fixtures';
import { RICH_VALUES, richExtra, seedRich } from '../support/rich';

/**
 * Task 15 (screenshot audit): Japanese prose in a narrow column broke in the middle of a word and
 * left a line of one or two characters ("でし" / "た。", "ください" / "さい。"). The page now asks the
 * engine to break at phrase boundaries. This measures the last line of every multi-line Japanese
 * paragraph on the screens that showed it; code (pre / code / the editor) is left out.
 */
test.use({ relayExtra: richExtra });

/**
 * A last line of five characters or fewer is one or two short words and the full stop. The
 * threshold was 4 at first, which let a four-character scrap through; 6 still passes every screen
 * here and catches the scraps the test is named for.
 */
const MIN_LAST_LINE = 6;

const screen = (name: string): Screen => {
  const s = SCREENS.find((x) => x.name === name);
  if (!s) throw new Error(`no audit screen ${name}`);
  return s;
};

/** For each element with Japanese text of its own that wraps, the length of its last line. */
async function lastLines(page: Page): Promise<{ where: string; last: string }[]> {
  return page.evaluate(() => {
    const JA = /[\u3040-\u30ff\u4e00-\u9fff]/;
    const out: { where: string; last: string }[] = [];
    const skip =
      'pre, code, textarea, .cm-editor, [data-cm], select, option, .fr-sr, [aria-hidden="true"]';
    for (const el of document.querySelectorAll<HTMLElement>('body *')) {
      if (el.closest(skip)) continue;
      if (el.getBoundingClientRect().width < 20) continue; // visually hidden text
      const texts = [...el.childNodes].filter((n): n is Text => n.nodeType === Node.TEXT_NODE);
      if (!texts.some((n) => JA.test(n.textContent ?? ''))) continue;
      const lines: { top: number; chars: string }[] = [];
      const range = document.createRange();
      for (const node of texts) {
        const text = node.textContent ?? '';
        for (let i = 0; i < text.length; i++) {
          if (/\s/.test(text[i]!)) continue;
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const r = range.getClientRects()[0];
          if (!r || r.width === 0) continue;
          const last = lines[lines.length - 1];
          if (last && Math.abs(last.top - r.top) < 4) last.chars += text[i];
          else lines.push({ top: r.top, chars: text[i]! });
        }
      }
      if (lines.length < 2) continue;
      const last = lines[lines.length - 1]!.chars;
      out.push({ where: `${el.tagName.toLowerCase()}.${el.className}`.slice(0, 60), last });
    }
    return out;
  });
}

for (const name of ['settings-proposal-draft', 'assistant-proposal-refused', 'routes-simulated']) {
  for (const width of [900, 1280]) {
    test(`ja prose does not end on a one- or two-word scrap: ${name} at ${width}`, async ({
      context,
      page,
      relay,
      watch,
    }) => {
      test.setTimeout(120_000);
      for (const v of Object.values(RICH_VALUES)) watch.secret(v, 'key');
      await installTauriShim(context, relay);
      await seedRich(relay);
      await visit(page, screen(name), { relay, theme: 'light', lang: 'ja', width });
      const lines = await lastLines(page);
      expect(lines.length).toBeGreaterThan(0); // the measurement saw wrapped Japanese at all
      const scraps = lines.filter((l) => [...l.last].length < MIN_LAST_LINE);
      expect(scraps).toEqual([]);
    });
  }
}
