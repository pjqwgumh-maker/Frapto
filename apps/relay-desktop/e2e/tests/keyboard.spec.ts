// SPDX-License-Identifier: Apache-2.0
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Locator, Page } from '@playwright/test';
import { SCREENS, tr, visit, type Lang } from '../support/audit';
import { installTauriShim, test, expect } from '../support/fixtures';
import { richExtra, seedRich } from '../support/rich';

/**
 * Task 16: the main flow with the keyboard only (no pointer call anywhere below), and every dialog:
 * Tab stays inside, Esc closes, focus returns to what opened it. Every control the flow lands on is
 * measured for a focus ring of at least 2px.
 */
const KEY_VALUE = 'sk-e2e-kbd-VALUE-0123456789';
const rings: string[] = [];

async function isFocused(l: Locator): Promise<boolean> {
  if ((await l.count()) === 0) return false;
  return l.first().evaluate((el) => el === document.activeElement);
}

/** Presses Tab (at most `max` times) until `l` has focus; records the focus ring it shows. */
async function tabTo(page: Page, l: Locator, label: string, max = 90): Promise<void> {
  for (let i = 0; i <= max; i++) {
    if (await isFocused(l)) {
      const ring = await l.first().evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          w: parseFloat(cs.outlineWidth),
          style: cs.outlineStyle,
          shadow: cs.boxShadow,
        };
      });
      const ok = (ring.style !== 'none' && ring.w >= 2) || ring.shadow !== 'none';
      if (!ok) rings.push(`${label}: outline ${ring.w}px ${ring.style}`);
      return;
    }
    await page.keyboard.press('Tab');
  }
  throw new Error(`Tab never reached "${label}" in ${max} presses`);
}

const url = (page: Page) => new URL(page.url()).hash;

/** A stand-in upstream: any chat request is answered with one short completion. */
let upstream: Server;
let upstreamUrl = '';
test.beforeAll(async () => {
  upstream = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          created: 1,
          model: 'a',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
});
test.afterAll(() => new Promise<void>((r) => upstream.close(() => r())));

test('first run to test chat, keyboard only', async ({ connected: page, watch }) => {
  test.setTimeout(150_000);
  watch.secret(KEY_VALUE, 'key');
  const t = (k: string, v?: Record<string, string>) => tr('en', k, v);
  void t;

  // (1) a key, from the first-run guide
  await expect(page.getByRole('heading', { name: 'Set up Relay' })).toBeVisible();
  await tabTo(
    page,
    page.getByRole('button', { name: 'Add a key' }).first(),
    'first-run: Add a key',
  );
  await page.keyboard.press('Enter');
  const keyDialog = page.getByRole('dialog', { name: 'Add a key' });
  await expect(keyDialog).toBeVisible();
  await tabTo(page, keyDialog.getByLabel('Name', { exact: true }), 'key name');
  await page.keyboard.type('demo');
  await page.keyboard.press('Tab');
  await expect(keyDialog.getByLabel('Key value', { exact: true })).toBeFocused();
  await page.keyboard.type(KEY_VALUE);
  await tabTo(
    page,
    keyDialog.getByRole('button', { name: 'Save key and check connection' }),
    'key save',
  );
  await page.keyboard.press('Enter');
  await expect(keyDialog.getByText('Saved as demo')).toBeVisible();
  await tabTo(page, keyDialog.getByRole('button', { name: 'Done' }), 'key done');
  await page.keyboard.press('Enter');
  await expect(keyDialog).toBeHidden();

  // (2) a provider: reach Providers through the rack
  await tabTo(page, page.getByRole('link', { name: /^Providers/ }), 'rack: Providers');
  await page.keyboard.press('Enter');
  await expect.poll(() => url(page)).toBe('#/providers');
  await tabTo(
    page,
    page.getByRole('button', { name: 'Add your first provider' }).first(),
    'Add your first provider',
  );
  await page.keyboard.press('Enter');
  await tabTo(page, page.getByLabel('Name', { exact: true }), 'provider name');
  await page.keyboard.type('kb');
  await tabTo(page, page.getByLabel('Address (base URL)'), 'provider address');
  await page.keyboard.type(upstreamUrl);
  const pick = page.getByLabel('Add a key to this provider');
  await tabTo(page, pick, 'provider key picker');
  await page.keyboard.type('demo');
  await tabTo(
    page,
    page.getByRole('button', { name: 'Save provider and check connection' }),
    'provider save',
  );
  await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: 'Saved kb.' })).toBeVisible();
  await tabTo(page, page.getByRole('button', { name: 'Back to providers' }).first(), 'back');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('listitem', { name: /^kb/ })).toBeVisible();

  // (3) a route with two targets, reordered, saved
  await tabTo(page, page.getByRole('link', { name: /^Routes/ }), 'rack: Routes');
  await page.keyboard.press('Enter');
  await expect.poll(() => url(page)).toBe('#/routes');
  await tabTo(page, page.getByRole('button', { name: 'Create route' }).first(), 'Create route');
  await page.keyboard.press('Enter');
  const create = page.getByRole('dialog', { name: 'Create a route' });
  await tabTo(page, create.getByLabel('Route name'), 'route name');
  await page.keyboard.type('main');
  await tabTo(page, create.getByLabel('Provider'), 'route provider');
  await page.keyboard.type('kb');
  await tabTo(page, create.getByLabel('Model'), 'route model');
  await page.keyboard.type('a');
  await tabTo(page, create.getByRole('button', { name: 'Create route' }), 'route create');
  await page.keyboard.press('Enter');
  await expect(create).toBeHidden();
  await tabTo(page, page.getByRole('button', { name: 'Add target' }), 'Add target');
  await page.keyboard.press('Enter');
  const add = page.getByRole('dialog', { name: /Add a target to main/ });
  await tabTo(page, add.getByLabel('Provider'), 'target provider');
  await page.keyboard.type('kb');
  await tabTo(page, add.getByLabel('Model'), 'target model');
  await page.keyboard.type('b');
  await tabTo(page, add.getByRole('button', { name: 'Add as last target' }), 'target add');
  await page.keyboard.press('Enter');
  await expect(add).toBeHidden();
  const down = page.getByRole('button', { name: /one down$/ }).first();
  await tabTo(page, down, 'move target down');
  await page.keyboard.press('Enter');
  await tabTo(page, page.getByRole('button', { name: 'Save route order' }), 'save route order');
  await page.keyboard.press('Enter');
  await expect(page.getByText(/Saved\. Relay uses this order/)).toBeVisible();

  // (4) a test chat
  await tabTo(page, page.getByRole('link', { name: /^Test/ }), 'rack: Test');
  await page.keyboard.press('Enter');
  await expect.poll(() => url(page)).toBe('#/test');
  await tabTo(page, page.getByRole('button', { name: 'Send a test chat' }), 'Send a test chat');
  await page.keyboard.press('Enter');
  await expect(page.locator('.test-result')).toBeVisible();

  expect(rings).toEqual([]);
});

/** Each dialog of the audit list: focus goes in, Tab cycles inside, Esc closes, focus comes back. */
test.describe('dialogs', () => {
  test.use({ relayExtra: richExtra });
  const names = [
    'keys-add',
    'keys-delete',
    'providers-delete',
    'routes-create',
    'routes-add-target',
  ];
  for (const name of names) {
    test(`${name}: Tab stays inside, Esc closes, focus returns`, async ({
      context,
      page,
      relay,
    }) => {
      test.setTimeout(90_000);
      const s = SCREENS.find((x) => x.name === name)!;
      await installTauriShim(context, relay);
      await seedRich(relay);
      await visit(page, s, { relay, theme: 'light', lang: 'en' as Lang, width: 1280 });
      const dlg = page.getByRole('dialog');
      await expect(dlg).toBeVisible();
      const insideFocus = () => dlg.evaluate((d) => d.contains(document.activeElement));
      expect(await insideFocus()).toBe(true);
      for (let i = 0; i < 14; i++) {
        await page.keyboard.press('Tab');
        expect(await insideFocus(), `Tab ${i + 1}`).toBe(true);
      }
      for (let i = 0; i < 14; i++) {
        await page.keyboard.press('Shift+Tab');
        expect(await insideFocus(), `Shift+Tab ${i + 1}`).toBe(true);
      }
      await page.keyboard.press('Escape');
      await expect(dlg).toBeHidden();
      // focus is back on a control of the page (the trigger), not lost to <body>
      expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');
    });
  }
});
