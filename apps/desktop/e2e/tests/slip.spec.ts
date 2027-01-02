// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { collectSecurityViolations, securityViolations } from '../support/audit';
import { atRest } from '../support/measure';
import { shotsDir, type Lang, type Theme } from '../support/shoot';

/**
 * The approval slip (Phase 4b, Task 16): the real slip, controller and ledger on their specimen page (/gallery-slip exists in
 * this test build only). The page runs on a clock that moves by hand, so nothing here waits for time: a scenario is done when the
 * page says data-ready. Every scenario in light and dark, ja and en, at 1280 and 900 under the strict CSP, axe finds nothing;
 * the keyboard flows press real keys, including keys held down and repeating.
 */
const THEMES: Theme[] = ['light', 'dark'];
const LANGS: Lang[] = ['en', 'ja'];
const WIDTHS = [1280, 900];
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];

const SCENARIOS = [
  'single',
  'unarmed',
  'command',
  'hostile',
  'incomplete',
  'queue',
  'many-paths',
  'dialog',
  'sent',
  'unknown',
  'expired',
  'withdrawn',
  'allowed',
  'rejected',
  'japanese',
] as const;
type Scenario = (typeof SCENARIOS)[number];

async function open(page: Page, s: Scenario, lang: Lang, theme: Theme, width = 1280, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto(`/gallery-slip?s=${s}&lang=${lang}&theme=${theme}`);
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
    return a?.getAttribute('data-act') ?? a?.tagName ?? '';
  });
const slipText = (page: Page) => page.locator('.fd-cl').innerText();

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
        test(`slip ${scenario}: ${theme}/${lang}/${width}: axe finds nothing, no sideways scroll, photographed`, async ({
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
            path: shot(`slip-${scenario}-${theme}-${lang}-${width}`),
            fullPage: true,
          });
          expect(errors).toEqual([]);
        });

const ring = (page: Page) =>
  page.evaluate(() => {
    const cs = getComputedStyle(document.activeElement!);
    return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth), colour: cs.outlineColor };
  });
const allow = (page: Page) => page.locator('.fd-slip [data-act="approve"]').first();
const reject = (page: Page) => page.locator('.fd-slip [data-act="reject"]').first();

test('the focus starts on Reject and its ring is drawn; Tab goes Reject, Allow, every time', async ({
  page,
}) => {
  await open(page, 'single', 'en', 'light');
  expect(await act(page)).toBe('reject');
  const r = await ring(page);
  expect(r.style).toBe('solid');
  expect(r.width).toBeGreaterThanOrEqual(2);
  await page.screenshot({ path: shot('slip-focus-ring-light-en'), fullPage: true });
  await page.keyboard.press('Tab');
  expect(await act(page)).toBe('approve');
  await page.keyboard.press('Tab');
  expect(await act(page)).toBe('always');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  expect(await act(page)).toBe('reject');
});

test('Enter never allows: on Allow, twice, held, repeating; Space does (after the wait)', async ({
  page,
}) => {
  await open(page, 'single', 'en', 'light');
  await allow(page).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  expect(await slipText(page)).not.toContain('Your answer was sent');
  await expect(allow(page)).toBeVisible();
  await page.keyboard.press('Space');
  await expect(page.locator('.fd-cl')).toContainText('Your answer was sent');
  await expect(page.locator('.fd-cl')).not.toContainText(/Allowed|Rejected/);
  await expect(page.locator('.fd-slip button')).toHaveCount(0);
});

test('a held Space, a repeating Space and a press on Allow before it is armed answer nothing', async ({
  page,
}) => {
  await open(page, 'unarmed', 'en', 'light');
  await expect(allow(page)).toHaveAttribute('aria-disabled', 'true');
  await allow(page).focus();
  await page.keyboard.press('Space');
  await allow(page).click({ force: true });
  expect(await slipText(page)).not.toContain('Your answer was sent');
  await reject(page).focus();
  await page.keyboard.press('Enter'); // the slip is young: a key on Reject is ignored as well
  await expect(allow(page)).toBeVisible();

  await open(page, 'single', 'en', 'light');
  await allow(page).focus();
  await page.keyboard.down('Space');
  await page.keyboard.down('Space'); // a repeat
  await page.keyboard.up('Space');
  expect(await slipText(page)).not.toContain('Your answer was sent');
  await allow(page).click(); // a pointer click does
  await expect(page.locator('.fd-cl')).toContainText('Your answer was sent');
});

test('a key held down while the next slip takes its turn answers nothing on it', async ({
  page,
}) => {
  await open(page, 'queue', 'en', 'light');
  await expect(page.locator('.fd-slip')).toHaveCount(3);
  await expect(page.locator('.fd-slip [data-act="approve"]')).toHaveCount(1);
  await reject(page).focus();
  await page.keyboard.down('Enter'); // rejects the first
  await expect(page.locator('.fd-cl')).toContainText('Waiting behind 1 earlier');
  await page.keyboard.down('Enter'); // repeats, now on the new first slip's Reject
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(page.locator('.fd-slip [data-act="approve"]')).toHaveCount(1);
  // the first was rejected by the first press (its answer is "sent"); the second, now first, was not touched by the held key
  await expect(page.locator('.fd-slip-wrap').nth(0)).toContainText('Your answer was sent');
  await expect(page.locator('.fd-slip-wrap').nth(1)).not.toContainText('Your answer was sent');
  await expect(page.locator('.fd-slip-wrap').nth(1).locator('button')).not.toHaveCount(0);
  await expect(page.locator('.fd-slip-wrap').nth(2)).not.toContainText('Your answer was sent');
  await expect(page.locator('.fd-slip[data-state="pending"]')).toHaveCount(3);
});

test('only the first slip of several has buttons, and the order is the order of arrival', async ({
  page,
}) => {
  await open(page, 'queue', 'ja', 'light');
  await expect(page.locator('.fd-slip-wrap')).toHaveCount(3);
  await expect(page.locator('.fd-slip-wrap').nth(0).locator('button')).not.toHaveCount(0);
  await expect(page.locator('.fd-slip-wrap').nth(1).locator('button')).toHaveCount(0);
  await expect(page.locator('.fd-slip-wrap').nth(2).locator('button')).toHaveCount(0);
  await expect(page.locator('.fd-slip-wrap').nth(2)).toContainText('先に2件の確認があります');
});

test('the confirmation: Esc and Cancel answer nothing, Enter on "Allow only this one" answers nothing, Space does', async ({
  page,
}) => {
  await open(page, 'single', 'en', 'light');
  const always = page.locator('.fd-slip [data-act="always"]');
  await always.click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toBeVisible();
  expect(await act(page)).toBe('reject'); // Cancel is the first button of the dialog
  await expect(dlg).toContainText('character for character');
  await expect(dlg).toContainText('not saved');
  await page.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
  expect(await act(page)).toBe('always');
  expect(await slipText(page)).not.toContain('Your answer was sent');
  await always.click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(dlg).toHaveCount(0);
  await always.click();
  const yes = page.getByRole('button', { name: 'Allow only this one' });
  await yes.focus();
  await page.keyboard.press('Space'); // not armed yet
  expect(await slipText(page)).not.toContain('Your answer was sent');
  await page.evaluate(() =>
    (window as unknown as { __galleryAdvance(ms: number): void }).__galleryAdvance(700),
  );
  await expect(yes).not.toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  expect(await slipText(page)).not.toContain('Your answer was sent');
  await page.keyboard.press('Space');
  await expect(page.locator('.fd-cl')).toContainText('Your answer was sent');
});

test('no every-time control when the request cannot be remembered (hostile, incomplete)', async ({
  page,
}) => {
  for (const s of ['hostile', 'incomplete', 'command'] as const) {
    await open(page, s, 'en', 'light');
    await expect(page.locator('.fd-slip [data-act="always"]')).toHaveCount(0);
  }
});

test('states: sent and unknown never say allowed; time ran out and withdrawn have no buttons', async ({
  page,
}) => {
  await open(page, 'sent', 'en', 'light');
  await expect(page.locator('.fd-cl')).toContainText('Your answer was sent');
  await open(page, 'unknown', 'ja', 'light');
  await expect(page.locator('.fd-cl')).toContainText('結果不明');
  await expect(page.locator('.fd-cl')).not.toContainText(/許可しました|拒否しました/);
  await open(page, 'expired', 'en', 'light');
  await expect(page.locator('.fd-cl')).toContainText('Time ran out: rejected');
  await expect(page.locator('.fd-slip button')).toHaveCount(0);
  await open(page, 'withdrawn', 'en', 'light');
  await expect(page.locator('.fd-cl')).toContainText('Withdrawn');
  await expect(page.locator('.fd-slip button')).toHaveCount(0);
  await open(page, 'allowed', 'en', 'light');
  await expect(page.locator('.fd-cl')).toContainText('Allowed');
});

test('hostile text: text only, visible codes, nothing run, the command box scrolls inside itself', async ({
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
  await open(page, 'command', 'en', 'light', 900);
  const box = page.locator('.fd-work__cmd');
  const m = await box.evaluate((e) => ({ sh: e.scrollHeight, ch: e.clientHeight }));
  expect(m.sh).toBeGreaterThan(m.ch);
  await box.focus();
  expect(await act(page)).toBe('CODE');
  expect(await sideways(page)).toBeLessThanOrEqual(0);
});

for (const lang of LANGS)
  for (const zoom of [200, 400])
    test(`zoom ${zoom}% (${lang}): no sideways scroll, axe clean, the buttons are inside the view`, async ({
      page,
    }) => {
      for (const s of ['single', 'queue', 'dialog', 'hostile'] as const) {
        await open(page, s, lang, 'light', 1280 / (zoom / 100), 900 / (zoom / 100));
        expect(await sideways(page), `${s} at ${zoom}%`).toBeLessThanOrEqual(0);
        expect(await axeFindings(page), `${s} at ${zoom}%`).toEqual([]);
        const out = await page.evaluate(
          () =>
            [...document.querySelectorAll('.fd-slip__btn')].filter((b) => {
              const r = b.getBoundingClientRect();
              return r.right > document.documentElement.clientWidth + 1 || r.left < -1;
            }).length,
        );
        expect(out, `${s} buttons outside at ${zoom}%`).toBe(0);
        if (s === 'single')
          await page.screenshot({ path: shot(`slip-zoom${zoom}-${lang}`), fullPage: true });
      }
    });

test('forced colours and reduced motion: the edges and marks remain, nothing moves', async ({
  page,
}) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await open(page, 'dialog', 'ja', 'dark');
  expect(await axeFindings(page, ['color-contrast'])).toEqual([]);
  await page.screenshot({ path: shot('slip-forced-dialog-dark-ja'), fullPage: true });
  expect(
    await page.evaluate(
      () => document.getAnimations().filter((a) => a.playState === 'running').length,
    ),
  ).toBe(0);
  await open(page, 'single', 'en', 'light');
  await page.screenshot({ path: shot('slip-forced-single-light-en'), fullPage: true });
  expect(await ring(page)).toMatchObject({ style: 'solid' });
});

test('a pointer press on Reject works at once; on Allow only when armed', async ({ page }) => {
  await open(page, 'unarmed', 'en', 'light');
  await allow(page).click({ force: true });
  expect(await slipText(page)).not.toContain('Your answer was sent');
  await reject(page).click();
  await expect(page.locator('.fd-cl')).toContainText('Your answer was sent');
});
