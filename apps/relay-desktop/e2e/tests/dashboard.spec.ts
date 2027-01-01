// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  connect,
  diagnostics,
  prepare,
  ready,
  shotsDir,
  violations,
  type Lang,
  type Theme,
} from '../support/app';
import { busyHealth, requests } from '../support/dashboardData';
import { healthDeep, mockRelay, TOKEN, type MockData } from '../support/mockRelay';

async function open(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number },
  data: MockData,
  ready = '.dash-keys, .fr-empty',
) {
  await prepare(page, o);
  const relay = await mockRelay(page, data);
  await page.goto('/');
  await connect(page, o.lang);
  await page.locator(ready).first().waitFor();
  return relay;
}

/** The whole screen: the shell is sticky, so grow the viewport to the content first. */
async function shot(page: Page, name: string): Promise<string> {
  mkdirSync(shotsDir, { recursive: true });
  await page
    .locator('.dash-lamp[data-boot="true"]')
    .first()
    .waitFor({ state: 'detached', timeout: 3000 })
    .catch(() => undefined);
  await ready(page);
  const h = await page.evaluate(() => document.documentElement.scrollHeight);
  const w = page.viewportSize()?.width ?? 1280;
  await page.setViewportSize({ width: w, height: h });
  const path = join(shotsDir, `${name}.png`);
  await page.screenshot({ path });
  return path;
}

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
}

const busy = { health: busyHealth, logs: requests(120) };

test('shots: busy dashboard, 120 requests and 12 keys', async ({ page }) => {
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 1280],
    ['light', 'ja', 900],
  ] as const) {
    await open(page, { theme, lang, width }, busy);
    await page.locator('.dash-tick').nth(40).focus();
    console.log(await shot(page, `dashboard-busy-${theme}-${lang}-${width}`));
  }
});

test('shots: empty and three requests', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' }, { health: healthDeep, logs: [] });
  console.log(await shot(page, 'dashboard-empty-light-en-1280'));
  await open(page, { theme: 'light', lang: 'en' }, { health: healthDeep, logs: requests(3) });
  console.log(await shot(page, 'dashboard-three-light-en-1280'));
  await open(
    page,
    { theme: 'dark', lang: 'en' },
    { health: { ...healthDeep, providers: [] }, logs: [] },
  );
  console.log(await shot(page, 'dashboard-noproviders-dark-en-1280'));
});

for (const theme of ['light', 'dark'] as const) {
  for (const lang of ['en', 'ja'] as const) {
    test(`busy dashboard has no axe violations and the focus is visible (${theme}/${lang})`, async ({
      page,
    }) => {
      await open(page, { theme, lang }, busy);
      expect(await axe(page)).toEqual([]);
      await page.locator('.dash-tick[tabindex="0"]').focus();
      await page.keyboard.press('ArrowLeft'); // keyboard modality, so :focus-visible applies
      const outline = await page.evaluate(() => {
        const cs = getComputedStyle(document.activeElement as Element);
        return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
      });
      expect(outline).toEqual({ style: 'solid', width: 2 });
    });
  }
}

for (const width of [900, 1280, 1600]) {
  test(`no horizontal scroll, nothing overlapping, at ${width}px`, async ({ page }) => {
    await open(page, { theme: 'light', lang: 'ja', width }, busy);
    const m = await page.evaluate(() => {
      const root = document.documentElement;
      const rows = [...document.querySelectorAll('.dash-keys tr')].map((r) =>
        r.getBoundingClientRect(),
      );
      let overlap = 0;
      for (let i = 1; i < rows.length; i++)
        if ((rows[i] as DOMRect).top < (rows[i - 1] as DOMRect).bottom - 0.5) overlap++;
      const cells = [...document.querySelectorAll('.dash-keys td, .dash-keys th')].filter(
        (c) => c.scrollWidth > c.clientWidth + 1,
      ).length;
      const main = document.querySelector('.app-main') as HTMLElement;
      return {
        page: root.scrollWidth - root.clientWidth,
        main: main.scrollWidth - main.clientWidth,
        overlap,
        cells,
      };
    });
    expect(m).toEqual({ page: 0, main: 0, overlap: 0, cells: 0 });
  });
}

test('arrow keys walk the ticks, Enter opens the request, a new event adds a tick', async ({
  page,
}) => {
  const relay = await open(page, { theme: 'light', lang: 'en' }, busy);
  const ticks = page.locator('.dash-tick');
  await expect(ticks).toHaveCount(120);
  await ticks.last().focus();
  await page.keyboard.press('ArrowLeft');
  await expect(ticks.nth(118)).toBeFocused();
  await expect(page.locator('.dash-detail')).toContainText('main');
  relay.emit({
    seq: 9,
    ts: new Date().toISOString(),
    type: 'request.completed',
    data: { ...(requests(1)[0] as object), id: 'live-1', received_at: new Date().toISOString() },
  });
  await expect(page.locator('.dash-tick[data-newest="true"]')).toHaveAttribute(
    'aria-label',
    /Served/,
  );
  await expect(ticks).toHaveCount(120); // capped
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/logs\/r\d+$/);
});

test('lamps come on once per launch and not at all with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await open(page, { theme: 'light', lang: 'en' }, busy);
  const first = await page.locator('.dash-lamp[data-boot="true"]').count();
  expect(first).toBeGreaterThan(10);
  await expect(page.locator('.dash-lamp[data-boot="true"]')).toHaveCount(0, { timeout: 2000 });
  // leave and come back: no second run
  await page.getByRole('link', { name: 'Providers' }).first().click();
  await page.getByRole('link', { name: 'Dashboard' }).first().click();
  await page.locator('.dash-keys').waitFor();
  expect(await page.locator('.dash-lamp[data-boot="true"]').count()).toBe(0);
});

test('reduced motion: no lamp animation at all', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, { theme: 'light', lang: 'en' }, busy);
  expect(await page.locator('.dash-lamp[data-boot="true"]').count()).toBe(0);
  // the newest tick is drawn a moment after the page opens; under load it may not be there yet
  await page.locator('.dash-tick[data-newest="true"]').waitFor();
  const anim = await page.evaluate(
    () =>
      getComputedStyle(document.querySelector('.dash-tick[data-newest="true"]') as Element)
        .animationName,
  );
  expect(anim).toBe('none');
});

test('nothing violates the CSP and nothing sensitive is printed', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' }, busy);
  expect(await violations(page)).toEqual([]);
  const d = diagnostics(page, [TOKEN]);
  expect(d.leaked).toEqual([]);
  expect(d.pageErrors).toEqual([]);
  expect(d.consoleProblems).toEqual([]);
});

test('when Relay goes away the last values stay and their edges turn dashed', async ({ page }) => {
  const relay = await open(page, { theme: 'light', lang: 'en' }, busy);
  const style = () =>
    page.evaluate(
      () => getComputedStyle(document.querySelector('.dash-keys') as Element).borderTopStyle,
    );
  expect(await style()).toBe('solid');
  await relay.down();
  await page
    .locator('.fr-banner')
    .getByText('The connection to Relay was lost.')
    .waitFor({ timeout: 20_000 });
  expect(await style()).toBe('dashed');
  await expect(page.locator('.dash-keys')).toContainText('groq-main');
});
