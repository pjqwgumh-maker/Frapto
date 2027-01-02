// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { collectSecurityViolations, securityViolations } from '../support/audit';
import { atRest } from '../support/measure';
import { shotsDir, type Lang, type Theme } from '../support/shoot';

/**
 * Undo (Phase 4b, Task 18): the real panel, its real slips and model on their specimen page (/gallery-undo exists in this test build
 * only). The page runs on a clock that moves by hand and on scripted answers, so nothing here waits for time: a scenario is done when
 * the page says data-ready. Every scenario in light and dark, ja and en, at 1280 and 900 under the strict CSP, axe finds nothing; the
 * keyboard flows press real keys, including keys held down and repeating.
 */
const THEMES: Theme[] = ['light', 'dark'];
const LANGS: Lang[] = ['en', 'ja'];
const WIDTHS = [1280, 900];
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];

const SCENARIOS = [
  'idle',
  'running-turn',
  'unsupported',
  'nothing',
  'ask',
  'unarmed',
  'working',
  'undone',
  'partial',
  'conflict',
  'needs',
  'needs-slip',
  'blocked',
  'outside',
  'shell',
  'many',
  'hostile',
  'long-paths',
  'unknown',
  'refused',
  'nothing-restored',
  'japanese',
] as const;
type Scenario = (typeof SCENARIOS)[number];

async function open(page: Page, s: Scenario, lang: Lang, theme: Theme, width = 1280, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto(`/gallery-undo?s=${s}&lang=${lang}&theme=${theme}`);
  await page.locator('main[data-ready="true"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await atRest(page);
}

const shot = (name: string) => {
  mkdirSync(shotsDir, { recursive: true });
  return join(shotsDir, `${name}.png`);
};

async function axeFindings(page: Page, skip: string[] = []): Promise<string[]> {
  const r = await new AxeBuilder({ page }).withTags(TAGS).disableRules(skip).analyze();
  expect(r.passes.length, 'axe passed nothing: the page is an empty shell').toBeGreaterThan(5);
  return r.violations.map(
    (v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`,
  );
}

const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const act = (page: Page) =>
  page.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    return a?.getAttribute('data-act') ?? a?.getAttribute('data-undo') ?? a?.tagName ?? '';
  });
const panel = (page: Page) => page.locator('.fd-undo').innerText();
const requests = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __galleryRequests?: unknown[] }).__galleryRequests ?? [],
  );
const advance = (page: Page, ms: number) =>
  page.evaluate(
    (n) => (window as unknown as { __galleryAdvance: (ms: number) => void }).__galleryAdvance(n),
    ms,
  );

test.beforeEach(async ({ context }) => {
  await collectSecurityViolations(context);
});
test.afterEach(async ({ page }) => {
  expect(await securityViolations(page), 'CSP violations').toEqual([]);
});

for (const scenario of SCENARIOS)
  for (const lang of LANGS)
    for (const theme of THEMES)
      for (const width of WIDTHS)
        test(`undo ${scenario}: ${theme}/${lang}/${width}: axe finds nothing, no sideways scroll, photographed`, async ({
          page,
        }) => {
          const errors: string[] = [];
          page.on('pageerror', (e) => errors.push(e.message));
          page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
          page.on('dialog', (d) => {
            errors.push(`dialog: ${d.message()}`);
            void d.dismiss();
          });
          await open(page, scenario, lang, theme, width);
          expect(await axeFindings(page), 'axe').toEqual([]);
          expect(await sideways(page), 'the page scrolls sideways').toBeLessThanOrEqual(0);
          await page.screenshot({
            path: shot(`undo-${scenario}-${theme}-${lang}-${width}`),
            fullPage: true,
          });
          expect(errors).toEqual([]);
        });

test('keyboard only: Enter opens the slip, the focus is on Cancel, Enter on Restore sends nothing, a whole Space after the wait sends one empty request', async ({
  page,
}) => {
  await open(page, 'idle', 'en', 'light');
  await page.locator('[data-undo="open"]').focus();
  await page.keyboard.press('Enter');
  expect(await act(page)).toBe('reject');
  await expect(page.locator('.fd-undo .fd-slip')).toBeVisible();
  await page.keyboard.press('Tab');
  expect(await act(page)).toBe('approve');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await page.keyboard.press('Space'); // before the wait: nothing
  expect(await requests(page)).toEqual([]);
  await advance(page, 700);
  await page.keyboard.down('Space');
  await page.keyboard.down('Space'); // a repeat spoils the press
  await page.keyboard.up('Space');
  expect(await requests(page)).toEqual([]);
  await page.keyboard.press('Space');
  await expect(page.locator('.fd-undo__result')).toBeVisible();
  expect(await requests(page)).toEqual([{}]);
  await expect(page.locator('.fd-undo__result')).toBeFocused();
});

test('Cancel with Enter sends nothing and the focus goes back to the Undo button', async ({
  page,
}) => {
  await open(page, 'ask', 'en', 'light');
  expect(await act(page)).toBe('reject');
  await page.keyboard.press('Enter');
  expect(await requests(page)).toEqual([]);
  expect(await act(page)).toBe('open');
});

test('a path that needs a go-ahead: its own slip, Cancel focused, Enter confirms nothing, Space sends exactly that one path', async ({
  page,
}) => {
  await open(page, 'needs-slip', 'en', 'light');
  expect(await act(page)).toBe('reject');
  const slip = page.locator('.fd-undo__item .fd-slip');
  await expect(slip).toContainText('.env');
  await expect(slip).not.toContainText('.bashrc');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  expect(await requests(page)).toEqual([{}]); // only the first undo, which the scenario made
  await page.keyboard.press('Space');
  await expect.poll(async () => (await requests(page)).length).toBe(2);
  expect(await requests(page)).toEqual([{}, { confirmPaths: ['.env'] }]);
});

test('there is no control for "all", no checkbox, no overwrite and no outside restore anywhere', async ({
  page,
}) => {
  for (const s of ['needs', 'conflict', 'outside', 'blocked', 'partial'] as const)
    for (const lang of LANGS) {
      await open(page, s, lang, 'light');
      const names = await page
        .locator('.fd-undo button')
        .evaluateAll((bs) => bs.map((b) => b.textContent ?? ''));
      expect(names.join('|'), `${s}/${lang}`).not.toMatch(
        /all|every|overwrite|force|すべて|全部|上書きして/i,
      );
      expect(await page.locator('.fd-undo input').count()).toBe(0);
    }
  await open(page, 'outside', 'en', 'light');
  expect(await page.locator('.fd-undo__outside button').count()).toBe(0);
  await open(page, 'conflict', 'en', 'light');
  expect(await page.locator('.fd-undo__left button').count()).toBe(0);
});

test('the limits are said on every state of the panel: outside the folder, a changed file, a command', async ({
  page,
}) => {
  for (const s of ['idle', 'undone', 'unknown', 'unsupported'] as const) {
    await open(page, s, 'en', 'light');
    const text = await panel(page);
    expect(text, s).toContain('Files outside the work folder are never touched by Undo.');
    expect(text, s).toContain('never writes over it');
    expect(text, s).toContain('Changes made by a command cannot be undone');
    await open(page, s, 'ja', 'light');
    const ja = await panel(page);
    expect(ja, s).toContain('作業フォルダの外にあるファイルは、元に戻す操作では一切さわりません');
  }
});

test('the disabled reasons are in words and a press opens nothing', async ({ page }) => {
  for (const [s, text] of [
    ['running-turn', 'still running'],
    ['unsupported', 'not available in this conversation'],
    ['nothing', 'no changes to undo'],
  ] as const) {
    await open(page, s, 'en', 'light');
    const b = page.locator('[data-undo="open"]');
    await expect(b).toHaveAttribute('aria-disabled', 'true');
    expect(await panel(page)).toContain(text);
    await b.click({ force: true });
    await page.keyboard.press('Enter');
    await expect(page.locator('.fd-undo .fd-slip')).toHaveCount(0);
    expect(await requests(page)).toEqual([]);
  }
});

test('results are honest: done only for a full undo; partial, nothing restored, unknown and refused say so', async ({
  page,
}) => {
  const cases: [Scenario, string, RegExp | null][] = [
    ['undone', 'Undone.', null],
    ['partial', 'Only part of it was undone', /\bUndone\./],
    ['nothing-restored', 'No file was restored.', /\bUndone\./],
    ['unknown', 'Unknown outcome', /Undone\.|Files put back/],
    ['refused', 'refused', /\bUndone\./],
    ['shell', 'Changes made by a command cannot be undone.', null],
    ['many', 'The list is shown only in part.', null],
  ];
  for (const [s, yes, no] of cases) {
    await open(page, s, 'en', 'light');
    const text = await page.locator('.fd-undo__result').innerText();
    expect(text, s).toContain(yes);
    if (no) expect(text, s).not.toMatch(no);
  }
  await open(page, 'unknown', 'en', 'light');
  expect(await requests(page)).toEqual([{}]); // once, never again on its own
  await advance(page, 600_000);
  expect(await requests(page)).toEqual([{}]);
  await expect(page.locator('[data-undo="again"]')).toBeVisible();
});

test('while the request is in flight the button is locked and the words say so', async ({
  page,
}) => {
  await open(page, 'working', 'ja', 'light');
  await expect(page.locator('[data-undo="open"]')).toHaveAttribute('aria-disabled', 'true');
  expect(await panel(page)).toContain('ファイルを戻しています');
  await page.locator('[data-undo="open"]').click({ force: true });
  await page.keyboard.press('Enter');
  expect(await requests(page)).toEqual([{}]);
});

test('hostile paths are text: nothing runs, nothing becomes an element, the hidden characters show as codes', async ({
  page,
}) => {
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await open(page, 'hostile', 'en', 'light');
  expect(await page.locator('.fd-undo img, .fd-undo a, .fd-undo script').count()).toBe(0);
  const text = await panel(page);
  expect(text).toContain('<img src=x onerror=alert(1)>');
  expect(text).toContain('⟦U+202E⟧');
  expect(text).toContain('⟦U+200B⟧');
  expect(text).not.toContain('\u202E');
  expect(text).not.toContain('<b>x</b>');
  expect(dialogs).toEqual([]);
  expect(await sideways(page)).toBeLessThanOrEqual(0);
});

test('a long path scrolls nowhere and a list of 300 folds to ten, and opens from the keyboard', async ({
  page,
}) => {
  await open(page, 'long-paths', 'en', 'light', 900);
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await open(page, 'many', 'en', 'light');
  expect(await page.locator('.fd-undo__restored li').count()).toBe(10);
  const fold = page.getByRole('button', { name: /Show the other 290/ });
  await fold.focus();
  await page.keyboard.press('Enter');
  expect(await page.locator('.fd-undo__restored li').count()).toBe(300);
  await expect(page.getByRole('button', { name: 'Show fewer' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
});

test('focus rings are drawn on the buttons', async ({ page }) => {
  await open(page, 'idle', 'en', 'light');
  await page.locator('[data-undo="open"]').focus();
  const r = await page.evaluate(() => {
    const cs = getComputedStyle(document.activeElement!);
    return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
  });
  expect(r.style).toBe('solid');
  expect(r.width).toBeGreaterThanOrEqual(2);
});

for (const lang of LANGS)
  for (const zoom of [200, 400])
    test(`zoom ${zoom}% (${lang}): no sideways scroll, axe clean, the buttons are inside the view`, async ({
      page,
    }) => {
      for (const s of ['ask', 'needs-slip', 'partial', 'hostile'] as const) {
        await open(page, s, lang, 'light', 1280 / (zoom / 100), 900 / (zoom / 100));
        expect(await sideways(page), `${s} at ${zoom}%`).toBeLessThanOrEqual(0);
        expect(await axeFindings(page), `${s} at ${zoom}%`).toEqual([]);
        const out = await page.evaluate(
          () =>
            [...document.querySelectorAll('.fd-slip__btn, .fd-undo__btn')].filter((b) => {
              const r = b.getBoundingClientRect();
              return r.right > document.documentElement.clientWidth + 1 || r.left < -1;
            }).length,
        );
        expect(out, `${s} buttons outside at ${zoom}%`).toBe(0);
        if (s === 'needs-slip')
          await page.screenshot({ path: shot(`undo-zoom${zoom}-${lang}`), fullPage: true });
      }
    });

test('forced colours and reduced motion: the edges, marks and words remain, nothing moves', async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await open(page, 'needs-slip', 'ja', 'dark');
  expect(await axeFindings(page, ['color-contrast'])).toEqual([]);
  await page.screenshot({ path: shot('undo-forced-needs-dark-ja'), fullPage: true });
  expect(
    await page.evaluate(
      () => document.getAnimations().filter((a) => a.playState === 'running').length,
    ),
  ).toBe(0);
  await open(page, 'blocked', 'en', 'light');
  await page.screenshot({ path: shot('undo-forced-blocked-light-en'), fullPage: true });
  const dashed = await page.evaluate(
    () =>
      getComputedStyle(document.querySelector('.fd-undo__item[data-reason="blocked"]')!)
        .borderInlineStartStyle,
  );
  expect(dashed).toBe('dashed');
});

test('a pointer press on Cancel works at once; on Restore only when armed', async ({ page }) => {
  await open(page, 'unarmed', 'en', 'light');
  await page.locator('.fd-undo .fd-slip [data-act="approve"]').click({ force: true });
  expect(await requests(page)).toEqual([]);
  await page.locator('.fd-undo .fd-slip [data-act="reject"]').click();
  await expect(page.locator('.fd-undo .fd-slip')).toHaveCount(0);
  expect(await requests(page)).toEqual([]);
});
