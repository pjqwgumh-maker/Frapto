// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '@playwright/test';
import { connect, prepare } from '../support/app';
import { keysApi, mixedKeys } from '../support/keysData';
import { healthDeep, mockRelay } from '../support/mockRelay';

test('behind an open dialog nothing can be reached with Tab and the app root is inert', async ({
  page,
}) => {
  const api = keysApi(mixedKeys(), {});
  await prepare(page, { theme: 'light', lang: 'en' });
  await mockRelay(page, { health: healthDeep, logs: [], ...api.data });
  await page.goto('/#/keys');
  await connect(page, 'en');
  await page.locator('.keys-row, .fr-empty').first().waitFor();
  await page.getByRole('button', { name: 'Add a key' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  }
  expect(await page.locator('#root').getAttribute('inert')).not.toBeNull();
  // the trap alone would satisfy the loop above: inert is what makes the page behind unfocusable
  const behind = page.locator('#root button:not([disabled])').first();
  const takesFocus = () => behind.evaluate((el) => (el.focus(), document.activeElement === el));
  expect(await takesFocus()).toBe(false);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  expect(await page.locator('#root').getAttribute('inert')).toBeNull();
  expect(await takesFocus()).toBe(true);
});

test('shots: dashboard with the edited config invalid and a provider that is only paused', async ({
  page,
}) => {
  const h = structuredClone(healthDeep);
  h.config = { etag: 'b', active_etag: 'a', in_sync: false };
  const p = h.providers[0]!;
  p.status = 'down';
  p.keys = p.keys.map((k) => ({ ...k, state: 'cooling' as const, until: '2099-01-01T00:00:00Z' }));
  await prepare(page, { theme: 'dark', lang: 'ja', width: 900 });
  await mockRelay(page, { health: h, logs: [] });
  await page.goto('/');
  await connect(page, 'ja');
  await page.locator('.dash-keys').waitFor();
  await expect(page.getByText('休止中').first()).toBeVisible();
  await expect(page.getByRole('link', { name: '設定エディターを開く' })).toBeVisible();
  await page.screenshot({ path: 'e2e/__shots__/a11y-2b-dashboard-dark-ja-900.png' });
});
