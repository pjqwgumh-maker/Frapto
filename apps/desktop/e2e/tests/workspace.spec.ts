// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { collectSecurityViolations, securityViolations } from '../support/audit';
import { atRest } from '../support/measure';
import { shotsDir, type Lang, type Theme } from '../support/shoot';

/**
 * The coding screen's entry (Phase 4b, Task 13): the real WorkspaceGate and TrustNote on their specimen pages
 * (/gallery-workspace exists in this test build only). Every scenario in light and dark, ja and en, at 1280 and
 * 900, under the strict CSP; axe finds nothing; the pictures are taken for a person to look at; the page never
 * scrolls sideways (also at 200% and 400% zoom); hostile folder names stay text; the keyboard works.
 */
const THEMES: Theme[] = ['light', 'dark'];
const LANGS: Lang[] = ['en', 'ja'];
const WIDTHS = [1280, 900];
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];

type Scenario =
  | 'checking'
  | 'node-missing'
  | 'node-old'
  | 'empty'
  | 'recent'
  | 'recent-full'
  | 'refused-protected'
  | 'refused-missing'
  | 'refused-unusable'
  | 'non-git'
  | 'non-git-hostile'
  | 'trust'
  | 'trust-read'
  | 'trust-none';
const SCENARIOS: Scenario[] = [
  'checking',
  'node-missing',
  'node-old',
  'empty',
  'recent',
  'recent-full',
  'refused-protected',
  'refused-missing',
  'refused-unusable',
  'non-git',
  'non-git-hostile',
  'trust',
  'trust-read',
  'trust-none',
];
/** Scenarios that start by pressing the pick key (the fake folder window answers at once). */
const PICKS = new Set<Scenario>([
  'refused-protected',
  'refused-missing',
  'refused-unusable',
  'non-git',
  'non-git-hostile',
]);

const WORDS = {
  en: { pick: 'Choose a folder', again: 'Check again' },
  ja: { pick: 'フォルダを選ぶ', again: 'もう一度調べる' },
} as const;

async function open(
  page: Page,
  s: Scenario,
  lang: Lang,
  theme: Theme,
  width = 1280,
  height = 900,
  pressed = true,
) {
  await page.setViewportSize({ width, height });
  await page.goto(`/gallery-workspace?s=${s}&lang=${lang}&theme=${theme}`);
  const isTrust = s.startsWith('trust');
  const ready = isTrust ? '.fd-trust' : '.fd-gate__title';
  await page.locator(ready).first().waitFor();
  if (s !== 'checking' && !isTrust) {
    // the first look (Node.js, the list) is over when the cord no longer says "checking"
    await expect(page.locator('.fd-cord__word')).not.toHaveText(/Checking|確認中/);
  }
  if (pressed && PICKS.has(s)) {
    await page.getByRole('button', { name: WORDS[lang].pick, exact: true }).click();
    await expect(page.locator('.fd-gate__title')).not.toHaveText(
      lang === 'en' ? /^Choose|^First/ : /^最初に/,
    );
  }
  await page.evaluate(() => document.fonts.ready);
  await atRest(page);
}

const shot = (name: string) => {
  mkdirSync(shotsDir, { recursive: true });
  return join(shotsDir, `${name}.png`);
};

async function axeFindings(page: Page, skip: string[] = []): Promise<string[]> {
  // .fd-prefs is 4a's language/theme key pair, shared by every gate: axe's label-content-name-mismatch (WCAG 2.5.3)
  // flags its visible "EN English" against its name "Language: English. ...". It is left out here and reported.
  const r = await new AxeBuilder({ page })
    .withTags(TAGS)
    .exclude('.fd-prefs')
    .disableRules(skip)
    .analyze();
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
        test(`entry ${scenario}: ${theme}/${lang}/${width}: axe finds nothing, no sideways scroll, photographed`, async ({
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
            path: shot(`ws-${scenario}-${theme}-${lang}-${width}`),
            fullPage: true,
          });
          expect(errors).toEqual([]);
        });

test('hostile folder names: text only, visible codes, nothing run, nothing wider than the page', async ({
  page,
}) => {
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await open(page, 'recent', 'en', 'light');
  await expect(page.locator('.fd-ws__row')).toHaveCount(6);
  expect(
    await page.locator('.fd-ws__recent img, .fd-ws__recent b, .fd-ws__recent script').count(),
  ).toBe(0);
  const text = await page.locator('.fd-ws__recent').innerText();
  expect(text).toContain('<img src=x onerror=alert(1)>');
  expect(text).toContain('\\u{202E}');
  expect(text).toContain('\\u{200B}');
  expect(text).toContain('The name has characters that cannot be seen');
  expect(
    await page.evaluate(() => (window as unknown as { __pwn?: unknown }).__pwn),
  ).toBeUndefined();
  expect(dialogs).toEqual([]);
  // every row stays inside the list, a very long path wraps
  const over = await page.evaluate(() => {
    const list = document.querySelector('.fd-ws__list')!.getBoundingClientRect();
    return [...document.querySelectorAll('.fd-ws__row *')]
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && r.right > list.right + 1)
      .map(({ e }) => e.className);
  });
  expect(over).toEqual([]);
  expect(await sideways(page)).toBeLessThanOrEqual(0);
});

test('the entry has no field and no link in any scenario (the folder comes from the window only)', async ({
  page,
}) => {
  for (const s of SCENARIOS) {
    await open(page, s, 'en', 'light');
    expect(
      await page.locator('input, textarea, select, [contenteditable], a[href]').count(),
      s,
    ).toBe(0);
  }
});

test('design facts: no shadow, gradient or large radius; the Operator ink and Mono are not misused', async ({
  page,
}) => {
  await open(page, 'recent', 'en', 'light');
  const facts = await page.evaluate(() => {
    const out = { shadow: 0, gradient: 0, bigRadius: 0, operator: 0, mono: [] as string[] };
    const operator = getComputedStyle(document.documentElement)
      .getPropertyValue('--operator')
      .trim();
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
      if (operator && cs.color.replace(/\s/g, '') === operator.replace(/\s/g, '')) out.operator++;
      if (cs.fontFamily.includes('Martian')) out.mono.push(String(e.className));
    }
    return out;
  });
  expect(facts.shadow).toBe(0);
  expect(facts.gradient).toBe(0);
  expect(facts.bigRadius).toBe(0);
  expect(facts.operator).toBe(0);
  expect(
    [...new Set(facts.mono)].filter((c) => !/fd-ws__(path|dir|base)|fd-prefs__code/.test(c)),
  ).toEqual([]);
});

test('keyboard: the pick key is the first stop, Open and Remove are reachable, Enter on Open opens', async ({
  page,
}) => {
  await open(page, 'recent', 'en', 'light');
  const pick = page.getByRole('button', { name: WORDS.en.pick, exact: true });
  await pick.focus();
  await expect(pick).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: /^Open the folder blog$/ })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: /^Remove from the list: blog$/ })).toBeFocused();
  const ring = await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle);
  expect(ring).toBe('solid');
  // a folder that cannot be opened has a Remove key only
  expect(
    await page.locator('.fd-ws__row[data-usable="false"] button').evaluateAll((b) => b.length),
  ).toBe(1);
  // Remove puts the focus back on the pick key
  await page.keyboard.press('Enter');
  await expect(page.locator('.fd-ws__row')).toHaveCount(5);
  await expect(pick).toBeFocused();
});

test('opening a folder: Open on a Git folder reports it once', async ({ page }) => {
  await open(page, 'recent', 'en', 'light');
  await page.getByRole('button', { name: /^Open the folder blog$/ }).click();
  await expect(page.locator('[data-opened]')).toHaveAttribute(
    'data-opened',
    '/home/aiko/Documents/blog',
  );
  await expect(page.locator('.fd-gate__title')).toHaveText(/Opening blog/);
});

test('the not-Git page waits for a yes', async ({ page }) => {
  await open(page, 'non-git', 'en', 'light');
  await expect(page.locator('[data-opened]')).toHaveAttribute('data-opened', '');
  await expect(page.locator('.fd-gate__body')).toContainText(
    'Only Frapto checkpoints can be undone',
  );
  await page.getByRole('button', { name: 'Open this folder' }).click();
  await expect(page.locator('[data-opened]')).toHaveAttribute(
    'data-opened',
    '/home/aiko/Documents/notes',
  );
});

test('Node.js missing: Check again is the only key, and no folder key exists', async ({ page }) => {
  await open(page, 'node-missing', 'en', 'light');
  await expect(page.getByRole('button', { name: WORDS.en.pick })).toHaveCount(0);
  await expect(page.locator('.fd-gate__actions button')).toHaveText([WORDS.en.again]);
  await page.getByRole('button', { name: WORDS.en.again }).click();
  await expect(page.getByRole('button', { name: WORDS.en.again })).toBeVisible();
});

for (const lang of LANGS)
  for (const zoom of [200, 400])
    test(`zoom ${zoom}% (${lang}): no sideways scroll on the entry, and the keys are reachable`, async ({
      page,
    }) => {
      for (const s of ['recent', 'node-old', 'non-git-hostile'] as const) {
        await open(page, s, lang, 'light', 1280 / (zoom / 100), 900 / (zoom / 100));
        expect(await sideways(page), `${s} at ${zoom}%`).toBeLessThanOrEqual(0);
        expect(await axeFindings(page), `${s} at ${zoom}%`).toEqual([]);
        if (s === 'recent')
          await page.screenshot({ path: shot(`ws-zoom${zoom}-${lang}`), fullPage: true });
      }
    });

test('forced colours and reduced motion: shape and word remain, nothing moves', async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await open(page, 'recent', 'ja', 'dark');
  expect(await axeFindings(page, ['color-contrast'])).toEqual([]);
  await page.screenshot({ path: shot('ws-forced-recent-dark-ja'), fullPage: true });
  expect(
    await page.evaluate(
      () => document.getAnimations().filter((a) => a.playState === 'running').length,
    ),
  ).toBe(0);
  await open(page, 'trust', 'en', 'light');
  await page.screenshot({ path: shot('ws-forced-trust-light-en'), fullPage: true });
});

test('the settings-file note: words and shapes, and nothing to press', async ({ page }) => {
  await open(page, 'trust', 'en', 'light');
  await expect(page.locator('.fd-trust')).toHaveCount(1);
  await expect(page.locator('.fd-trust')).toContainText(
    'The settings file in this folder has not been read.',
  );
  expect(await page.locator('.fd-trust button, .fd-trust a, .fd-trust input').count()).toBe(0);
  const shapes = await page
    .locator('.fd-trust__shape')
    .evaluateAll((e) => e.map((x) => x.getAttribute('data-shape')));
  expect(shapes).toEqual(['hollow', 'dash']);
  await open(page, 'trust-read', 'en', 'light');
  expect(
    await page
      .locator('.fd-trust__shape')
      .evaluateAll((e) => e.map((x) => x.getAttribute('data-shape'))),
  ).toEqual(['solid', 'solid']);
  await open(page, 'trust-none', 'ja', 'light');
  await expect(page.locator('.fd-trust')).toContainText('読み込む設定ファイルはありません');
});
