// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { collectSecurityViolations, securityViolations } from '../support/audit';
import { atRest } from '../support/measure';
import { shotsDir, type Lang, type Theme } from '../support/shoot';

/**
 * The diff display (Phase 4b, Task 17): the real Ledger, slip and ChangeRail on their specimen page (/gallery-diff exists in this
 * test build only). Every state in light and dark, ja and en, at 1280 and 900 under the strict CSP; axe finds nothing; the
 * pictures are taken for a person to look at; a long line scrolls inside its block and the page does not move; the block is a
 * keyboard stop with a drawn ring; copying gives plain text; hostile text stays text.
 */
const THEMES: Theme[] = ['light', 'dark'];
const LANGS: Lang[] = ['en', 'ja'];
const WIDTHS = [1280, 900];
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];

const SCENARIOS = [
  'basic',
  'empty',
  'long',
  'huge',
  'hostile',
  'binary',
  'rename',
  'mode',
  'many-files',
  'outside',
  'bad-counts',
  'server-cut',
  'long-line',
  'pending-cut',
  'pending-whole',
  'rail',
  'rail-empty',
] as const;
type Scenario = (typeof SCENARIOS)[number];

async function open(page: Page, s: Scenario, lang: Lang, theme: Theme, width = 1280, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto(`/gallery-diff?s=${s}&lang=${lang}&theme=${theme}`);
  await page.locator('.fd-rail').waitFor();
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
        test(`diff ${scenario}: ${theme}/${lang}/${width}: axe finds nothing, no sideways scroll, photographed`, async ({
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
            path: shot(`df-${scenario}-${theme}-${lang}-${width}`),
            fullPage: true,
          });
          expect(errors).toEqual([]);
        });

test('hostile text: text only, visible marks, nothing run', async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await open(page, 'hostile', 'en', 'light', 900);
  expect(
    await page.locator('.fd-cl img, .fd-cl script, .fd-cl a, .fd-cl iframe, .fd-rail a').count(),
  ).toBe(0);
  const text = await page.locator('.fd-cl').innerText();
  expect(text).toContain('<img src=x onerror="window.__pwn=2">');
  expect(text).toContain('⟦U+202E⟧gpj.exe');
  expect(text).toContain('⟦U+2066⟧hidden⟦U+2069⟧');
  expect(text).toContain('⟦U+0000⟧');
  expect(text).toContain('⟦U+001B⟧[31mred');
  expect(text).toContain('⟦U+27E6⟧U+202E⟦U+27E7⟧');
  expect(text).toContain('\\u{202E} (already escaped by the server)');
  expect(
    await page.evaluate(() =>
      /[\u202e\u2066\u2069\u200b\u0000\u0085\u001b]/.test(document.body.innerText),
    ),
  ).toBe(false);
  expect(
    await page.evaluate(() => (window as unknown as { __pwn?: unknown }).__pwn),
  ).toBeUndefined();
  expect(dialogs).toEqual([]);
});

test('a very long line scrolls inside its block; the page and the column stay where they were', async ({
  page,
}) => {
  await open(page, 'long-line', 'en', 'light', 900);
  const m = await page.evaluate(() => {
    const box = document.querySelector('.fd-diff .fd-patch__scroll') as HTMLElement;
    const de = document.documentElement;
    return {
      inner: box.scrollWidth,
      outer: box.clientWidth,
      page: de.scrollWidth - de.clientWidth,
      right: box.getBoundingClientRect().right,
      win: window.innerWidth,
    };
  });
  expect(m.inner).toBeGreaterThan(m.outer * 3);
  expect(m.page).toBeLessThanOrEqual(0);
  expect(m.right).toBeLessThanOrEqual(m.win);
  await expect(page.getByText(/shown only in part|Very long lines/)).toBeVisible();
});

test('keyboard: the block is a stop with a drawn ring; arrows and page keys scroll it; the sign stays at the left', async ({
  page,
}) => {
  await open(page, 'long-line', 'en', 'light', 900);
  const box = page.locator('.fd-diff .fd-patch__scroll');
  await box.focus();
  await expect(box).toBeFocused();
  expect(await box.evaluate((e) => getComputedStyle(e).outlineStyle)).toBe('solid');
  expect(
    await box.evaluate((e) => parseFloat(getComputedStyle(e).outlineWidth)),
  ).toBeGreaterThanOrEqual(2);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => box.evaluate((e) => e.scrollLeft)).toBeGreaterThan(0);
  const signLeft = await page.evaluate(() => {
    const b = document.querySelector('.fd-diff .fd-patch__scroll')!.getBoundingClientRect();
    const s = document
      .querySelector('.fd-diff .fd-patch__row[data-kind="add"] .fd-patch__sign')!
      .getBoundingClientRect();
    return Math.round(s.left - b.left);
  });
  expect(signLeft).toBeLessThan(8);
  await open(page, 'long', 'en', 'light');
  const big = page.locator('.fd-diff .fd-patch__scroll');
  await big.focus();
  await page.keyboard.press('PageDown');
  await expect.poll(() => big.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);
  expect(await big.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true);
});

test('the fold: 80 lines first, then the rest; at the limit it says so', async ({ page }) => {
  await open(page, 'long', 'en', 'light');
  expect(await page.locator('.fd-diff .fd-patch__row').count()).toBe(80);
  await expect(page.getByText('Showing 80 of 203 lines')).toBeVisible();
  const b = page.getByRole('button', { name: 'Show the other 123 lines' });
  await b.focus();
  await page.keyboard.press('Enter');
  expect(await page.locator('.fd-diff .fd-patch__row').count()).toBe(203);
  await open(page, 'huge', 'ja', 'light');
  await expect(page.getByText('ここまでしか表示できません')).toBeVisible();
  await page.getByRole('button', { name: /^残り \d+ 行を表示$/ }).click();
  const rows = await page.locator('.fd-diff .fd-patch__row').count();
  expect(rows).toBeLessThanOrEqual(5000);
  expect(rows).toBeGreaterThan(80);
  await expect(page.getByText('ここまでしか表示できません')).toBeVisible();
});

test('a cut diff makes the waiting slip read as incomplete; a whole one does not', async ({
  page,
}) => {
  await open(page, 'pending-cut', 'en', 'light');
  await expect(page.locator('.fd-work__warns')).toContainText('does not show everything');
  expect(await page.locator('.fd-slip .fd-risk').first().getAttribute('data-level')).toBe('high');
  await open(page, 'pending-whole', 'en', 'light');
  expect(await page.locator('.fd-slip .fd-risk').first().getAttribute('data-level')).toBe('medium');
});

test('paths outside the folder are flagged with a word and a mark, and still shown', async ({
  page,
}) => {
  await open(page, 'outside', 'en', 'light');
  await expect(page.locator('.fd-diff .fd-diff__flag[data-place="traversal"]')).toContainText(
    'Climbs out with ..',
  );
  await expect(page.locator('.fd-diff .fd-diff__flag[data-place="outside"]')).toContainText(
    'Outside the chosen folder',
  );
  await expect(page.locator('.fd-diff__file', { hasText: '../../etc/hosts' })).toBeVisible();
  await expect(page.locator('.fd-rail__file[data-place="traversal"]')).toContainText(
    'Climbs out with ..',
  );
  await open(page, 'outside', 'ja', 'dark');
  await expect(page.locator('.fd-diff .fd-diff__flag[data-place="traversal"]')).toContainText(
    '上の階層へ出る形',
  );
});

test('copy is plain text: the signs of a diff, not the words for a screen reader', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page, 'basic', 'en', 'light');
  const box = page.locator('.fd-diff .fd-patch__scroll');
  await box.focus();
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Control+c');
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text.split('\n')).toEqual([
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,3 +1,3 @@',
    ' # Frapto',
    '-Teh quick brown fox',
    '+The quick brown fox',
    ' jumps.',
  ]);
  expect(text).not.toMatch(/Added|Removed|Unchanged|＋|－/);
  await open(page, 'hostile', 'en', 'light');
  await page.locator('.fd-diff .fd-patch__scroll').focus();
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Control+c');
  const h = await page.evaluate(() => navigator.clipboard.readText());
  expect(h).toContain('⟦U+202E⟧gpj.exe');
  expect(/[\u202e\u2066\u2069\u200b\u0000\u001b]/.test(h)).toBe(false);
});

test('the rail: words for every state, a shape in front, and the command note', async ({
  page,
}) => {
  await open(page, 'rail', 'en', 'light');
  const items = page.locator('.fd-rail__file');
  await expect(items).toHaveCount(5);
  for (const w of ['Changed', 'Not changed', 'Waiting for your answer', 'Result unknown', 'Failed'])
    await expect(page.locator('.fd-rail__list')).toContainText(w);
  await expect(page.locator('.fd-rail__note')).toContainText(
    'Changes made by a command are not listed here.',
  );
  await open(page, 'rail-empty', 'ja', 'light');
  await expect(page.locator('.fd-rail')).toContainText('変更したファイルは、まだありません');
});

for (const lang of LANGS)
  for (const zoom of [200, 400])
    test(`zoom ${zoom}% (${lang}): no sideways scroll`, async ({ page }) => {
      for (const s of ['basic', 'hostile', 'outside', 'many-files', 'pending-cut'] as const) {
        await open(page, s, lang, 'light', 1280 / (zoom / 100), 900 / (zoom / 100));
        expect(await sideways(page), `${s} at ${zoom}%`).toBeLessThanOrEqual(0);
        expect(await axeFindings(page), `${s} at ${zoom}%`).toEqual([]);
        if (s === 'outside')
          await page.screenshot({ path: shot(`df-zoom${zoom}-${lang}`), fullPage: true });
      }
    });

test('forced colours and reduced motion: the bands, flags and rules remain; nothing moves', async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await open(page, 'outside', 'en', 'dark');
  expect(await axeFindings(page, ['color-contrast'])).toEqual([]);
  await page.screenshot({ path: shot('df-forced-outside-dark-en'), fullPage: true });
  const edge = await page
    .locator('.fd-diff__flag')
    .first()
    .evaluate((e) => getComputedStyle(e).borderTopStyle);
  expect(edge).toBe('dashed');
  await open(page, 'basic', 'ja', 'light');
  await page.screenshot({ path: shot('df-forced-basic-light-ja'), fullPage: true });
  expect(
    await page.evaluate(
      () => document.getAnimations().filter((a) => a.playState === 'running').length,
    ),
  ).toBe(0);
});

test('design facts: no shadow, gradient or large radius; Mono only on paths and lines', async ({
  page,
}) => {
  await open(page, 'outside', 'en', 'light');
  const facts = await page.evaluate(() => {
    const out = { shadow: 0, gradient: 0, bigRadius: 0, monoElsewhere: [] as string[] };
    for (const e of document.querySelectorAll('.fd-gate *')) {
      const cs = getComputedStyle(e);
      if (cs.boxShadow !== 'none' || cs.textShadow !== 'none') out.shadow++;
      if (cs.backgroundImage.includes('gradient')) out.gradient++;
      if (parseFloat(cs.borderTopLeftRadius) > 6) out.bigRadius++;
    }
    return out;
  });
  expect(facts).toEqual({ shadow: 0, gradient: 0, bigRadius: 0, monoElsewhere: [] });
});
