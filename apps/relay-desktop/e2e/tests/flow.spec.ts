// SPDX-License-Identifier: Apache-2.0
import { admin, fakeProvider } from '../support/admin';
import { appendToml, saveConfigText } from '../support/editor';
import { existsSync } from 'node:fs';
import { expect, test } from '../support/fixtures';
import { setLang, setThemeChoice, shoot } from '../support/shoot';

export const KEY_VALUE = 'sk-e2e-ui-VALUE-0123456789';

test('key, providers (config editor), route, test chat and fallback: all through the GUI', async ({
  connected: page,
  relay,
  watch,
}) => {
  watch.secret(KEY_VALUE, 'key');

  // (1) empty config: the first-run guide
  await expect(page.getByRole('heading', { name: 'Set up Relay' })).toBeVisible();

  // (2) a key, from the Keys screen
  await page.goto('/#/keys');
  await page.getByRole('button', { name: 'Add a key' }).first().click();
  const keyDialog = page.getByRole('dialog', { name: 'Add a key' });
  await keyDialog.getByLabel('Name', { exact: true }).fill('demo');
  await keyDialog.getByLabel('Key value', { exact: true }).fill(KEY_VALUE);
  await keyDialog.getByRole('button', { name: 'Save key and check connection' }).click();
  await expect(keyDialog.getByText('Saved as demo')).toBeVisible();
  await keyDialog.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('listitem', { name: 'demo' })).toContainText('…6789');

  // (3) providers. The UI's fake type has no script field, so the two scripted providers are
  // written the way a config file defines them: in the config editor (still the GUI).
  await page.goto('/#/settings');
  await page.locator('.cfg-cm').waitFor();
  await expect(page.locator('.cfg-cm .cm-content')).toContainText('version = 1');
  await appendToml(
    page,
    `\n${fakeProvider('bad', ['429'], ['keychain:demo'])}\n${fakeProvider('good', ['ok'], ['keychain:demo'])}\n`,
  );
  await saveConfigText(page);
  await page.goto('/#/providers');
  await expect(page.getByRole('listitem', { name: /^bad/ })).toBeVisible();
  await expect(page.getByRole('listitem', { name: /^good/ })).toBeVisible();

  // (4) route main: bad/m then good/m, written through the patch bay
  await page.goto('/#/routes');
  await page.getByRole('button', { name: 'Create route' }).first().click();
  const create = page.getByRole('dialog', { name: 'Create a route' });
  await create.getByLabel('Route name').fill('main');
  await create.getByLabel('Provider').selectOption('bad');
  await create.getByLabel('Model').fill('m');
  await create.getByRole('button', { name: 'Create route' }).click();
  await page.getByRole('button', { name: 'Add target' }).click();
  const add = page.getByRole('dialog', { name: /Add a target to main/ });
  await add.getByLabel('Provider').selectOption('good');
  await add.getByLabel('Model').fill('m');
  await add.getByRole('button', { name: 'Add as last target' }).click();
  await page.getByRole('button', { name: 'Save route order' }).click();
  await expect(page.getByText(/Saved\. Relay uses this order/)).toBeVisible();
  const saved = await admin(relay, 'GET', '/routes/main');
  expect(saved.json.route.targets.map((t: { model: string }) => t.model)).toEqual([
    'bad/m',
    'good/m',
  ]);

  // ... and defaults.chat = main through the settings editor
  await page.goto('/#/settings');
  await page.locator('.cfg-cm').waitFor();
  await expect(page.locator('.cfg-cm .cm-content')).toContainText('version = 1');
  await appendToml(page, '\n[defaults]\nchat = "main"\n');
  await saveConfigText(page);
  expect((await admin(relay, 'GET', '/config')).json.config.defaults.chat).toBe('main');

  // (5) the test chat: the first target fails, the second answers
  await page.goto('/#/test');
  await expect(page.getByLabel('Route')).toHaveValue('main');
  await page.getByRole('button', { name: 'Send a test chat' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Answered' })).toBeVisible();
  await expect(
    page.getByText('Moved on from an earlier target because: Rate limited'),
  ).toBeVisible();
  const trace = page.locator('.test-trace .trace');
  await expect(trace).toContainText('bad/m');
  await expect(trace).toContainText('good/m');
  await expect(trace).toContainText('Rate limited');
  await expect(trace).toContainText('demo');

  // (6) Logs: the request is there; the detail shows both attempts and the key
  await page.goto('/#/logs');
  const row = page.locator('.log-row').first();
  await expect(row).toHaveAttribute('data-kind', 'fallback');
  await row.click();
  const steps = page.locator('.logs .trace__step');
  await expect(steps).toHaveCount(2);
  await expect(steps.nth(0)).toContainText('bad/m');
  await expect(steps.nth(0)).toContainText('Rate limited');
  await expect(steps.nth(0)).toContainText('demo');
  await expect(steps.nth(1)).toContainText('good/m');
  await expect(steps.nth(1)).toContainText('Served');

  // (7) dashboard: a fallback mark, and the key resting under the failing provider
  await page.goto('/#/');
  await expect(page.locator('.dash-tick[data-kind="fallback"]')).toHaveCount(1);
  const badKey = page.locator('.dash-keys tr[data-state="cooling"]');
  await expect(badKey).toHaveCount(1);
  await expect(badKey).toContainText('demo');
  await expect(badKey).toContainText('rate_limited');
  await expect(page.locator('.dash-keys')).toContainText('Cooling down');

  // (8) turn the key off: the next chat is refused with key_disabled; on again: it works
  await page.goto('/#/keys');
  await page.getByRole('button', { name: 'Disable key demo' }).click();
  await page.getByRole('button', { name: 'Enable key demo' }).waitFor();
  await page.goto('/#/test');
  await page.getByRole('button', { name: 'Send a test chat' }).click();
  await expect(page.locator('.test-result')).toContainText('HTTP 503');
  await expect(page.locator('.test-result')).toContainText('Key turned off');
  await page.goto('/#/keys');
  await page.getByRole('button', { name: 'Enable key demo' }).click();
  await page.getByRole('button', { name: 'Disable key demo' }).waitFor();
  await page.goto('/#/test');
  await page.getByRole('button', { name: 'Send a test chat' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Answered' })).toBeVisible();

  // (9) the screenshot helper Task 16 builds on works against a connected, real-data page
  await page.goto('/#/');
  const shots = await shoot(page, 'real-flow-dashboard', {
    themes: ['dark'],
    langs: ['ja'],
    widths: [1280],
  });
  expect(shots.every((f) => existsSync(f))).toBe(true);
  await setLang(page, 'en');
  await setThemeChoice(page, 'light');
});
