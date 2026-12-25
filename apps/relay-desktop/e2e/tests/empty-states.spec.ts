// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { connect, prepare, ready, shotsDir, type Lang, type Theme } from '../support/app';
import { healthDeep, mockRelay } from '../support/mockRelay';
import { firstRunApi } from '../support/testChatData';

/** Every screen that can be empty, with how to tell it has drawn. */
const screens = [
  ['dashboard', '/', 'dash'],
  ['providers', '/#/providers', 'providers'],
  ['keys', '/#/keys', 'keys'],
  ['routes', '/#/routes', 'routes'],
  ['test', '/#/test', 'test'],
  ['logs', '/#/logs', 'logs'],
] as const;

async function openEmpty(
  page: import('@playwright/test').Page,
  o: { theme: Theme; lang: Lang },
  path: string,
) {
  await page.goto('about:blank');
  await prepare(page, o);
  // A relay with one hand-written route but nothing else would show the dashboard; here the
  // relay has a route and no providers so the dashboard (not first run) is the screen under test.
  const route = {
    name: 'main',
    category: 'chat',
    strategy: 'priority',
    targets: [{ model: 'x/y' }],
  };
  const api = firstRunApi(0);
  const handle = (c: Parameters<NonNullable<typeof api.handle>>[0]) =>
    c.method === 'GET' && c.path === '/admin/v1/routes' && path.includes('dashboard')
      ? { status: 200, body: { routes: [route], etag: '"r"' } }
      : api.handle?.(c);
  await mockRelay(page, {
    health: { ...healthDeep, providers: [], routes: path === '/' ? healthDeep.routes : [] },
    logs: [],
    handle,
  });
  await page.goto(path);
  await connect(page, o.lang);
}

for (const [name, path, cls] of screens) {
  test(`empty state: ${name} invites a next action`, async ({ page }) => {
    for (const [theme, lang] of [
      ['light', 'en'],
      ['dark', 'ja'],
    ] as const) {
      await openEmpty(page, { theme, lang }, path);
      const empty = page.locator(`.${cls} .fr-empty, .fr-empty`).first();
      await empty.waitFor();
      // The next action: a button or a link inside the empty state.
      expect(await empty.locator('button, a').count()).toBeGreaterThan(0);
      await ready(page);
      mkdirSync(shotsDir, { recursive: true });
      await page.screenshot({ path: join(shotsDir, `empty-${name}-${theme}-${lang}.png`) });
      const r = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
        .analyze();
      expect(r.violations.map((v) => v.id)).toEqual([]);
    }
  });
}
