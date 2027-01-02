// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { collectSecurityViolations, securityViolations } from '../support/audit';
import { atRest } from '../support/measure';
import { shotsDir, type Lang, type Theme } from '../support/shoot';

/**
 * The ledger flow (Phase 4b, Task 15): the real Ledger and ToolEntry on their specimen page (/gallery-ledger exists in this
 * test build only). Every scenario in light and dark, ja and en, at 1280 and 900 under the strict CSP; axe finds nothing;
 * the pictures are taken for a person to look at; nothing scrolls sideways (also at 200% and 400% zoom); hostile text stays
 * text; the keyboard reaches every fold.
 */
const THEMES: Theme[] = ['light', 'dark'];
const LANGS: Lang[] = ['en', 'ja'];
const WIDTHS = [1280, 900];
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];

const SCENARIOS = [
  'empty',
  'sending',
  'working',
  'approving',
  'done',
  'rejected',
  'denied',
  'cancelled',
  'failed',
  'unknown',
  'stopped',
  'stopping',
  'earlier',
  'long-output',
  'long-diff',
  'many-paths',
  'command',
  'hostile',
  'incomplete',
  'dropped',
  'past',
] as const;
type Scenario = (typeof SCENARIOS)[number];

async function open(page: Page, s: Scenario, lang: Lang, theme: Theme, width = 1280, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto(`/gallery-ledger?s=${s}&lang=${lang}&theme=${theme}`);
  await page.locator('.fd-cl').waitFor();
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
        test(`ledger ${scenario}: ${theme}/${lang}/${width}: axe finds nothing, no sideways scroll, photographed`, async ({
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
            path: shot(`cl-${scenario}-${theme}-${lang}-${width}`),
            fullPage: true,
          });
          expect(errors).toEqual([]);
        });

test('hostile text: text only, visible codes, nothing run, nothing wider than its column', async ({
  page,
}) => {
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await open(page, 'hostile', 'en', 'light', 900);
  expect(await page.locator('.fd-cl img, .fd-cl script, .fd-cl a, .fd-cl iframe').count()).toBe(0);
  const text = await page.locator('.fd-cl').innerText();
  expect(text).toContain('<img src=x onerror=alert(1)>');
  expect(text).toContain('\\u{202E}');
  expect(text).toContain('\\u{200B}');
  expect(
    await page.evaluate(() => (window as unknown as { __pwn?: unknown }).__pwn),
  ).toBeUndefined();
  expect(dialogs).toEqual([]);
  for (const s of ['hostile', 'long-output', 'long-diff', 'many-paths', 'command'] as const) {
    await open(page, s, 'en', 'light', 900);
    const over = await page.evaluate(() => {
      const box = (document.querySelector('.fd-cl') as HTMLElement).getBoundingClientRect();
      return [...document.querySelectorAll('.fd-cl *:not(.fd-patch *)')]
        .map((e) => ({ e, r: e.getBoundingClientRect() }))
        .filter(({ r }) => r.width > 0 && r.right > box.right + 1)
        .map(({ e }) => String(e.className));
    });
    expect(over, s).toEqual([]);
  }
});

test('an unknown result is words and a shape, with no word of completion', async ({ page }) => {
  await open(page, 'unknown', 'ja', 'light');
  await expect(page.locator('.fd-cl')).toContainText(
    '結果不明: ファイルが変わっている可能性があります',
  );
  expect(await page.locator('.fd-cord[data-shape="unknown"]').count()).toBeGreaterThan(0);
  await expect(page.locator('.fd-cl')).not.toContainText('完了');
  await open(page, 'working', 'ja', 'light');
  await expect(page.locator('.fd-cl__turn .fd-cord[data-shape="flowing"]').first()).toBeVisible();
  await expect(page.locator('.fd-cl')).toContainText('作業中');
});

test('an earlier request is not the current one', async ({ page }) => {
  await open(page, 'earlier', 'en', 'light');
  await expect(page.locator('.fd-cl__turn')).toHaveCount(2);
  await expect(page.locator('.fd-cl__turn').nth(0)).toContainText('Earlier request');
  await expect(page.locator('.fd-cl__turn').nth(1)).toContainText('This request');
  await expect(page.locator('.fd-cl__turn[data-current="true"]')).toHaveCount(1);
});

test('keyboard: the folds are stops, Enter and Space open them, the ring is drawn', async ({
  page,
}) => {
  await open(page, 'long-output', 'en', 'light');
  const fold = page.getByRole('button', { name: /Show all \(\d+ more characters\)/ });
  await fold.focus();
  expect(await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle)).toBe(
    'solid',
  );
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Show less' }).first()).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await open(page, 'long-diff', 'en', 'light');
  await expect(page.getByRole('button', { name: /Show the other \d+ lines/ })).toBeVisible();
  const diff = page.locator('.fd-work__diff .fd-diff__fold');
  await diff.focus();
  await page.keyboard.press('Space');
  await expect(diff).toHaveAttribute('aria-expanded', 'true');
});

for (const lang of LANGS)
  for (const zoom of [200, 400])
    test(`zoom ${zoom}% (${lang}): no sideways scroll`, async ({ page }) => {
      for (const s of ['done', 'hostile', 'approving', 'long-diff'] as const) {
        await open(page, s, lang, 'light', 1280 / (zoom / 100), 900 / (zoom / 100));
        expect(await sideways(page), `${s} at ${zoom}%`).toBeLessThanOrEqual(0);
        expect(await axeFindings(page), `${s} at ${zoom}%`).toEqual([]);
        if (s === 'done')
          await page.screenshot({ path: shot(`cl-zoom${zoom}-${lang}`), fullPage: true });
      }
    });

test('forced colours and reduced motion: the edges and marks remain, nothing moves', async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await open(page, 'unknown', 'ja', 'dark');
  expect(await axeFindings(page, ['color-contrast'])).toEqual([]);
  await page.screenshot({ path: shot('cl-forced-unknown-dark-ja'), fullPage: true });
  expect(
    await page.evaluate(
      () => document.getAnimations().filter((a) => a.playState === 'running').length,
    ),
  ).toBe(0);
  await open(page, 'done', 'en', 'light');
  await page.screenshot({ path: shot('cl-forced-done-light-en'), fullPage: true });
});

test('design facts: no shadow, gradient or large radius', async ({ page }) => {
  await open(page, 'done', 'en', 'light');
  const facts = await page.evaluate(() => {
    const out = { shadow: 0, gradient: 0, bigRadius: 0 };
    for (const e of document.querySelectorAll('.fd-gate *')) {
      const cs = getComputedStyle(e);
      if (cs.boxShadow !== 'none' || cs.textShadow !== 'none') out.shadow++;
      if (cs.backgroundImage.includes('gradient')) out.gradient++;
      if (parseFloat(cs.borderTopLeftRadius) > 6) out.bigRadius++;
    }
    return out;
  });
  expect(facts).toEqual({ shadow: 0, gradient: 0, bigRadius: 0 });
});
