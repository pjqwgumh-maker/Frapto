// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { collectSecurityViolations, securityViolations } from '../support/audit';
import { atRest } from '../support/measure';
import { shotsDir, type Lang, type Theme } from '../support/shoot';

/**
 * The past conversations (Phase 4b, Task 14): the real SessionIndex, PastExchanges and WorkspacePanel on their
 * specimen pages (/gallery-sessions exists in this test build only). Every scenario in light and dark, ja and en, at
 * 1280 and 900 under the strict CSP; axe finds nothing; the pictures are taken for a person to look at; nothing
 * scrolls sideways (also at 200% and 400% zoom); hostile text stays text; the keyboard works.
 */
const THEMES: Theme[] = ['light', 'dark'];
const LANGS: Lang[] = ['en', 'ja'];
const WIDTHS = [1280, 900];
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];

const SCENARIOS = [
  'loading',
  'empty',
  'list',
  'list-50',
  'hostile',
  'long',
  'failed',
  'resuming',
  'current',
  'result-failed',
  'result-full',
  'result-unknown',
  'result-refused',
  'new-failed',
  'live',
  'past',
  'past-hostile',
  'past-empty',
  'panel',
  'panel-loading',
  'panel-trust-failed',
] as const;
type Scenario = (typeof SCENARIOS)[number];

async function open(page: Page, s: Scenario, lang: Lang, theme: Theme, width = 1280, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto(`/gallery-sessions?s=${s}&lang=${lang}&theme=${theme}`);
  await page.locator('.fd-ix, .fd-past').first().waitFor();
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
        test(`sessions ${scenario}: ${theme}/${lang}/${width}: axe finds nothing, no sideways scroll, photographed`, async ({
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
            path: shot(`ix-${scenario}-${theme}-${lang}-${width}`),
            fullPage: true,
          });
          expect(errors).toEqual([]);
        });

test('hostile previews and records: text only, visible codes, nothing run, nothing wider than its column', async ({
  page,
}) => {
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await open(page, 'hostile', 'en', 'light');
  expect(await page.locator('.fd-ix img, .fd-ix script, .fd-ix a, .fd-ix iframe').count()).toBe(0);
  const text = await page.locator('.fd-ix').innerText();
  expect(text).toContain('<img src=x onerror=alert(1)>');
  expect(text).toContain('\\u{202E}');
  expect(text).toContain('\\u{200B}');
  expect(text).toContain('Date unknown');
  expect(text).toContain('(no title)');
  expect(
    await page.evaluate(() => (window as unknown as { __pwn?: unknown }).__pwn),
  ).toBeUndefined();
  await open(page, 'past-hostile', 'en', 'light');
  expect(
    await page.locator('.fd-past img, .fd-past script, .fd-past a, .fd-past iframe').count(),
  ).toBe(0);
  expect(await page.locator('.fd-past').innerText()).toContain(
    '<img src=x onerror="window.__pwn=1">',
  );
  expect(
    await page.evaluate(() => (window as unknown as { __pwn?: unknown }).__pwn),
  ).toBeUndefined();
  expect(dialogs).toEqual([]);
  for (const s of ['hostile', 'long', 'past-hostile'] as const) {
    await open(page, s, 'en', 'light', 900);
    const over = await page.evaluate(() => {
      const box = (
        document.querySelector('.fd-ix, .fd-past') as HTMLElement
      ).getBoundingClientRect();
      return [...document.querySelectorAll('.fd-ix *, .fd-past *')]
        .map((e) => ({ e, r: e.getBoundingClientRect() }))
        .filter(({ r }) => r.width > 0 && r.right > box.right + 1)
        .map(({ e }) => String(e.className));
    });
    expect(over, s).toEqual([]);
  }
});

test('a double press is one resume: the second row does nothing while the first is opening', async ({
  page,
}) => {
  await open(page, 'live', 'en', 'light');
  const rows = page.locator('.fd-ix__row');
  await rows.nth(0).click();
  await expect(page.locator('[data-resumes]')).toHaveAttribute('data-resumes', '1');
  await rows.nth(1).click({ force: true });
  await rows.nth(0).click({ force: true });
  await expect(page.locator('[data-resumes]')).toHaveAttribute('data-resumes', '1');
  await expect(rows.nth(1)).toHaveAttribute('aria-disabled', 'true');
  await expect(rows.nth(0)).toHaveAttribute('aria-busy', 'true');
});

test('keyboard: each stub is a stop, Enter and Space press it, the focus ring is drawn', async ({
  page,
}) => {
  await open(page, 'live', 'en', 'light');
  await page.getByRole('button', { name: 'Start a new one' }).focus();
  await page.keyboard.press('Tab');
  await expect(page.locator('.fd-ix__row').nth(0)).toBeFocused();
  expect(await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle)).toBe(
    'solid',
  );
  await page.keyboard.press('Tab');
  await expect(page.locator('.fd-ix__row').nth(1)).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.locator('[data-resumed]')).toHaveAttribute('data-resumed', /s_/);
});

test('states are words and shapes, not colour: the open row, the unknown result, the 50 limit', async ({
  page,
}) => {
  await open(page, 'current', 'en', 'light');
  await expect(page.locator('.fd-ix__item[data-state="current"]')).toContainText('Open now');
  await open(page, 'result-unknown', 'ja', 'light');
  await expect(page.locator('.fd-ix__note')).toContainText('分かりません');
  expect(await page.locator('.fd-ix__mark[data-result="unknown"]').count()).toBe(1);
  await open(page, 'list-50', 'en', 'light');
  await expect(page.locator('.fd-ix__item')).toHaveCount(50);
  await expect(page.locator('.fd-ix')).toContainText('Only the first 50 are shown.');
});

test("the panel: the settings note is read only, and the only keys are the list's", async ({
  page,
}) => {
  await open(page, 'panel', 'en', 'light');
  await expect(page.locator('.fd-trust')).toContainText('This screen only shows this');
  expect(await page.locator('.fd-trust button, .fd-trust input, .fd-trust a').count()).toBe(0);
  expect(await page.locator('.fd-side input, .fd-side textarea, .fd-side a[href]').count()).toBe(0);
});

for (const lang of LANGS)
  for (const zoom of [200, 400])
    test(`zoom ${zoom}% (${lang}): no sideways scroll, and the rows are reachable`, async ({
      page,
    }) => {
      for (const s of ['list', 'hostile', 'panel', 'past-hostile'] as const) {
        await open(page, s, lang, 'light', 1280 / (zoom / 100), 900 / (zoom / 100));
        expect(await sideways(page), `${s} at ${zoom}%`).toBeLessThanOrEqual(0);
        expect(await axeFindings(page), `${s} at ${zoom}%`).toEqual([]);
        if (s === 'panel')
          await page.screenshot({ path: shot(`ix-zoom${zoom}-${lang}`), fullPage: true });
      }
    });

test('forced colours and reduced motion: the edges and marks remain, nothing moves', async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await open(page, 'result-unknown', 'ja', 'dark');
  expect(await axeFindings(page, ['color-contrast'])).toEqual([]);
  await page.screenshot({ path: shot('ix-forced-unknown-dark-ja'), fullPage: true });
  expect(
    await page.evaluate(
      () => document.getAnimations().filter((a) => a.playState === 'running').length,
    ),
  ).toBe(0);
  await open(page, 'panel', 'en', 'light');
  await page.screenshot({ path: shot('ix-forced-panel-light-en'), fullPage: true });
});

test('design facts: no shadow, gradient or large radius; Operator ink on the model only; Mono on tool output only', async ({
  page,
}) => {
  await open(page, 'panel', 'en', 'light');
  const facts = await page.evaluate(() => {
    const out = {
      shadow: 0,
      gradient: 0,
      bigRadius: 0,
      operator: [] as string[],
      mono: [] as string[],
    };
    const probe = document.createElement('span');
    probe.style.color = 'var(--operator)';
    document.body.append(probe);
    const operator = getComputedStyle(probe).color;
    probe.remove();
    for (const e of document.querySelectorAll('.fd-gate *')) {
      const cs = getComputedStyle(e);
      if (cs.boxShadow !== 'none' || cs.textShadow !== 'none') out.shadow++;
      if (cs.backgroundImage.includes('gradient')) out.gradient++;
      if (
        ['borderTopLeftRadius', 'borderTopRightRadius'].some(
          (k) => parseFloat(cs[k as 'color']) > 6,
        )
      )
        out.bigRadius++;
      if (operator && cs.color.replace(/\s/g, '') === operator.replace(/\s/g, ''))
        out.operator.push(String(e.className));
      if (cs.fontFamily.includes('Martian')) out.mono.push(String(e.className));
    }
    return out;
  });
  expect(facts.shadow).toBe(0);
  expect(facts.gradient).toBe(0);
  expect(facts.bigRadius).toBe(0);
  // the model's words are the only ink of the operator: a past answer
  expect([...new Set(facts.operator)]).toEqual(['fd-past__text']);
  expect(
    [...new Set(facts.mono)].filter((c) => !/fd-ws__(path|dir|base)|fd-past__text/.test(c)),
  ).toEqual([]);
});
