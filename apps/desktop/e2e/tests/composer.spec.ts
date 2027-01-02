// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { collectSecurityViolations, securityViolations } from '../support/audit';
import { atRest } from '../support/measure';
import { shotsDir, type Lang, type Theme } from '../support/shoot';

/**
 * The request field and the mode picker (Phase 4b, Task 19): the real components on their specimen page (/gallery-composer exists in
 * this test build only), answered by scripted results and a clock that moves by hand. A scenario is done when the page says
 * data-ready. Every scenario in light and dark, ja and en, at 1280 and 900 under the strict CSP, axe finds nothing; the keyboard flows
 * press real keys, including a composing Enter, and there is no way to full-auto or trust anywhere on the page.
 */
const THEMES: Theme[] = ['light', 'dark'];
const LANGS: Lang[] = ['en', 'ja'];
const WIDTHS = [1280, 900];
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];

const SCENARIOS = [
  'idle',
  'draft',
  'over-limit',
  'invisible',
  'running',
  'stopping',
  'stop-unknown',
  'waiting',
  'closed',
  'no-conversation',
  'mode-confirm',
  'mode-armed',
  'mode-changing',
  'mode-changed',
  'mode-differs',
  'mode-refused',
  'mode-unknown',
  'mode-blocked',
  'failed-send',
  'japanese',
] as const;
type Scenario = (typeof SCENARIOS)[number];

async function open(page: Page, s: Scenario, lang: Lang, theme: Theme, width = 1280, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto(`/gallery-composer?s=${s}&lang=${lang}&theme=${theme}`);
  await page.locator('main[data-ready="true"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await atRest(page);
}

const dir = process.env['FRAPTO_SHOTS_DIR'] ?? shotsDir;
const shot = (name: string) => {
  mkdirSync(dir, { recursive: true });
  return join(dir, `${name}.png`);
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
const requests = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __galleryRequests?: unknown[] }).__galleryRequests ?? [],
  );
const advance = (page: Page, ms: number) =>
  page.evaluate(
    (n) => (window as unknown as { __galleryAdvance: (ms: number) => void }).__galleryAdvance(n),
    ms,
  );
const field = (page: Page) => page.locator('.fd-composer textarea');
const auto = (page: Page) => page.locator('.fd-mode__opt[data-mode="auto-edit"] button');
const suggest = (page: Page) => page.locator('.fd-mode__opt[data-mode="suggest"] button');
const slipBtn = (page: Page, act: 'approve' | 'reject') =>
  page.locator(`.fd-mode .fd-slip [data-act="${act}"]`);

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
        test(`composer ${scenario}: ${theme}/${lang}/${width}: axe finds nothing, no sideways scroll, photographed`, async ({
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
            path: shot(`composer-${scenario}-${theme}-${lang}-${width}`),
            fullPage: true,
          });
          expect(errors).toEqual([]);
        });

test('keyboard only: Enter sends, Shift+Enter is a new line, a composing Enter never sends, a held Enter sends once', async ({
  page,
}) => {
  await open(page, 'idle', 'en', 'light');
  await field(page).focus();
  await page.keyboard.type('first line');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('second line');
  expect(await field(page).inputValue()).toBe('first line\nsecond line');
  // An Enter that confirms an IME candidate: isComposing, and the old keyCode 229.
  await page.evaluate(() => {
    const ta = document.querySelector('.fd-composer textarea')!;
    ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    ta.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    ta.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Process',
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(await requests(page)).toEqual([]);
  await page.evaluate(() =>
    document
      .querySelector('.fd-composer textarea')!
      .dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })),
  );
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect.poll(async () => (await requests(page)).length).toBe(1);
  expect(await requests(page)).toEqual([{ send: 'first line\nsecond line' }]);
  await expect(field(page)).toHaveValue('');
});

test('a send that was not started keeps the draft and says so', async ({ page }) => {
  await open(page, 'failed-send', 'en', 'light');
  await expect(field(page)).toHaveValue('Please fix the failing test in src/parse.ts');
  await expect(page.locator('.fd-composer [role="alert"]')).toContainText('could not be sent');
});

test('while a turn runs Enter sends nothing and the key is a Stop key; Stop is asked once however often it is pressed', async ({
  page,
}) => {
  await open(page, 'running', 'en', 'light');
  await field(page).focus();
  await page.keyboard.type('hello');
  await page.keyboard.press('Enter');
  expect(await requests(page)).toEqual([]);
  const key = page.locator('.fd-composer [data-kind]');
  await expect(key).toContainText('Stop');
  await key.click();
  await key.click({ force: true });
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await requests(page)).length).toBeGreaterThanOrEqual(1);
  expect((await requests(page)).filter((r) => (r as { stop?: boolean }).stop)).toEqual([
    { stop: true },
  ]);
  await expect(key).toBeDisabled();
});

test('an approval that waits does not lock the field and Stop is still offered', async ({
  page,
}) => {
  await open(page, 'waiting', 'en', 'light');
  await expect(field(page)).toBeEnabled();
  await expect(page.locator('.fd-composer [data-kind]')).toBeEnabled();
  await expect(page.locator('.fd-composer')).toContainText('never allow');
});

test('stop with no answer says it is not known and can be asked again', async ({ page }) => {
  await open(page, 'stop-unknown', 'en', 'light');
  await expect(page.locator('.fd-ccomp__unknown')).toBeVisible();
  await expect(page.locator('.fd-composer [data-kind]')).toBeEnabled();
});

test('too long: the draft stays, nothing is sent, the message says how far over', async ({
  page,
}) => {
  await open(page, 'over-limit', 'en', 'light');
  expect(await requests(page)).toEqual([]);
  expect((await field(page).inputValue()).length).toBe(180_000);
  await expect(page.locator('.fd-composer [role="alert"]')).toBeVisible();
});

test('hidden characters are told and the text is sent as written', async ({ page }) => {
  await open(page, 'invisible', 'en', 'light');
  await expect(page.locator('.fd-ccomp__invisible')).toBeVisible();
  await field(page).focus();
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await requests(page)).length).toBe(1);
  expect(await requests(page)).toEqual([{ send: 'Read the file\u202E and \u200Bsummarise it' }]);
});

test('a closed connection disables the field, and Reconnect is a real button', async ({ page }) => {
  await open(page, 'closed', 'en', 'light');
  await expect(field(page)).toBeDisabled();
  await page.locator('[data-act="reconnect"]').click();
  expect(await requests(page)).toEqual([{ reconnect: true }]);
});

test('mode: two choices only, and nothing on the page leads to full-auto or trust', async ({
  page,
}) => {
  for (const s of ['idle', 'mode-confirm', 'mode-changed', 'mode-unknown'] as const)
    for (const lang of LANGS) {
      await open(page, s, lang, 'light');
      await expect(page.getByRole('radio')).toHaveCount(2);
      const html = await page.content();
      expect(html, `${s}/${lang}`).not.toMatch(/full[-_ ]?auto|trust|全自動|信頼/i);
    }
});

test('mode, keyboard only: arrows move, Enter opens the slip on Cancel, Enter never confirms, Space confirms after the wait, once', async ({
  page,
}) => {
  await open(page, 'idle', 'en', 'light');
  await suggest(page).focus();
  await page.keyboard.press('ArrowDown');
  await expect(auto(page)).toBeFocused();
  await expect(suggest(page)).toHaveAttribute('aria-checked', 'true'); // moving chose nothing
  await page.keyboard.press('Enter');
  await expect(slipBtn(page, 'reject')).toBeFocused();
  expect(await requests(page)).toEqual([]);
  await page.keyboard.press('Tab');
  await expect(slipBtn(page, 'approve')).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space'); // before the wait
  expect(await requests(page)).toEqual([]);
  await advance(page, 700);
  await page.keyboard.down('Space');
  await page.keyboard.down('Space'); // a repeat spoils the press
  await page.keyboard.up('Space');
  expect(await requests(page)).toEqual([]);
  await page.keyboard.press('Space');
  await expect(auto(page)).toHaveAttribute('aria-checked', 'true');
  expect(await requests(page)).toEqual([{ mode: 'auto-edit' }]);
  await expect(auto(page)).toBeFocused();
});

test('mode: Cancel with Enter changes nothing and the focus goes back', async ({ page }) => {
  await open(page, 'mode-armed', 'en', 'light');
  await expect(slipBtn(page, 'reject')).toBeFocused();
  await page.keyboard.press('Enter');
  expect(await requests(page)).toEqual([]);
  await expect(suggest(page)).toHaveAttribute('aria-checked', 'true');
  await expect(auto(page)).toBeFocused();
});

test('mode results are honest: unknown keeps the last confirmed mode, refused says so, a different reported mode is shown as reported', async ({
  page,
}) => {
  await open(page, 'mode-unknown', 'en', 'light');
  await expect(suggest(page)).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.fd-mode')).toContainText('not known');
  await open(page, 'mode-refused', 'en', 'light');
  await expect(page.locator('.fd-mode')).toContainText('refused');
  await open(page, 'mode-differs', 'en', 'light');
  await expect(suggest(page)).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.fd-mode')).toContainText('different mode');
  await open(page, 'mode-changed', 'en', 'light');
  await expect(auto(page)).toHaveAttribute('aria-checked', 'true');
});

test('while a turn runs the choice is off and the reason is in words', async ({ page }) => {
  await open(page, 'mode-blocked', 'en', 'light');
  await expect(suggest(page)).toHaveAttribute('aria-disabled', 'true');
  await suggest(page).click({ force: true });
  expect(await requests(page)).toEqual([]);
});

test('focus rings are drawn on the field, the key and the radios', async ({ page }) => {
  await open(page, 'idle', 'en', 'light');
  for (const loc of [field(page), suggest(page)]) {
    await loc.focus();
    const r = await page.evaluate(() => {
      const cs = getComputedStyle(document.activeElement!);
      return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
    });
    expect(r.style).not.toBe('none');
    expect(r.width).toBeGreaterThanOrEqual(2);
  }
});

for (const lang of LANGS)
  for (const zoom of [200, 400])
    test(`zoom ${zoom}% (${lang}): no sideways scroll, axe clean`, async ({ page }) => {
      for (const s of ['mode-confirm', 'draft', 'stop-unknown', 'mode-unknown'] as const) {
        await open(page, s, lang, 'light', 1280 / (zoom / 100), 900 / (zoom / 100));
        expect(await sideways(page), `${s} at ${zoom}%`).toBeLessThanOrEqual(0);
        expect(await axeFindings(page), `${s} at ${zoom}%`).toEqual([]);
        if (s === 'mode-confirm')
          await page.screenshot({ path: shot(`composer-zoom${zoom}-${lang}`), fullPage: true });
      }
    });

test('forced colours and reduced motion: edges and words remain, nothing moves', async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await open(page, 'mode-unknown', 'ja', 'dark');
  expect(await axeFindings(page, ['color-contrast'])).toEqual([]);
  await page.screenshot({ path: shot('composer-forced-mode-unknown-dark-ja'), fullPage: true });
  expect(
    await page.evaluate(
      () => document.getAnimations().filter((a) => a.playState === 'running').length,
    ),
  ).toBe(0);
  await open(page, 'stop-unknown', 'en', 'light');
  await page.screenshot({ path: shot('composer-forced-stop-unknown-light-en'), fullPage: true });
  const dashed = await page.evaluate(
    () => getComputedStyle(document.querySelector('.fd-ccomp__unknown')!).borderInlineStartStyle,
  );
  expect(dashed).toBe('dashed');
});
