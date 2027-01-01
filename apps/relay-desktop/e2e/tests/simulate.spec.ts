// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { admin, fakeProvider } from '../support/admin';
import { expect, test } from '../support/fixtures';
import type { RunningRelay } from '../support/relay';

// A real Relay with `fake` providers. `flaky` fails every real call (500); two failures open its
// circuit (`breaker_failures = 2`). `duo` is listed b-then-a on purpose: the replay must follow the
// config, not the alphabet. The route `live` is the one the breaker test drives.
test.use({
  relayExtra: `[policy]
breaker_failures = 2

${fakeProvider('a', ['ok'], [])}
${fakeProvider('b', ['ok'], [])}
${fakeProvider('flaky', ['500'], [])}
${fakeProvider('good', ['ok'], [])}
[[routes]]
name = "duo"
targets = [{ model = "b/m" }, { model = "a/m" }]

[[routes]]
name = "live"
targets = [{ model = "flaky/m" }, { model = "good/m" }]
`,
});

const open = async (page: Page, route: string) => {
  await page.goto('/#/routes');
  await page.locator('.pb').waitFor();
  const pick = page.getByRole('button', { name: new RegExp(`^${route}\\b`) });
  if ((await pick.count()) > 0) await pick.first().click();
  await expect(page.getByLabel('Model to simulate')).toHaveValue(route);
};
const simulate = (page: Page) => page.getByRole('button', { name: 'Simulate', exact: true });
const rows = (page: Page) =>
  page
    .getByRole('list', { name: 'Order a request would be tried in' })
    .getByRole('listitem')
    .locator('.sim__target');
const tags = (page: Page) => page.locator('[data-cord-tag]');
const axe = async (page: Page) =>
  (
    await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()
  ).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);

async function logCount(relay: RunningRelay): Promise<number> {
  const r = await admin(relay, 'GET', '/logs?limit=200');
  expect(r.status).toBe(200);
  return (r.json.requests as unknown[]).length;
}
async function chat(relay: RunningRelay, model: string) {
  const res = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  await res.text();
  return res.status;
}

test('the replay follows the config order, lights every cord and passes axe in both themes', async ({
  connected: page,
}) => {
  await open(page, 'duo');
  await simulate(page).click();
  await expect(rows(page)).toHaveText(['b/m', 'a/m']);
  // the text list is the accessible equivalent: one sentence in the live region, not one per step
  await expect(page.locator('[data-announcer]')).toHaveText(/b\/m is tried first/);
  await expect(page.locator('.pb-jacks').first().locator('.pb-jack__name')).toHaveText([
    'b/m',
    'a/m',
  ]);
  await expect(tags(page)).toHaveText(['1', '2']);
  await expect(page.locator('[data-cord-tag][data-first="true"]')).toHaveCount(1);
  await expect(page.getByText('Dry run: nothing is sent to any provider.')).toBeVisible();

  const grounds: string[] = [];
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((t) => {
      document.documentElement.dataset['theme'] = t;
    }, theme);
    await expect(page.locator('[data-sim-state="done"]')).toBeVisible();
    grounds.push(await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
    expect(await axe(page)).toEqual([]);
  }
  expect(new Set(grounds).size, 'the theme really changed').toBe(2);
  for (const width of [900, 1280, 1600]) {
    await page.setViewportSize({ width, height: 900 });
    const over = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(over, `horizontal overflow at ${width}`).toBeLessThanOrEqual(0);
  }
});

test('a target whose circuit is open is tried last, with the reason in words', async ({
  connected: page,
  relay,
}) => {
  // two real failures of `flaky` (each falls back to `good`) open its circuit
  expect(await chat(relay, 'live')).toBe(200);
  expect(await chat(relay, 'live')).toBe(200);
  await expect
    .poll(async () => JSON.stringify((await admin(relay, 'GET', '/health?deep=true')).json))
    .toContain('"open"');

  await open(page, 'live');
  await simulate(page).click();
  await expect(rows(page)).toHaveText(['good/m', 'flaky/m']); // the resting one goes last
  const list = page.getByRole('list', { name: 'Order a request would be tried in' });
  await expect(list.getByRole('listitem').nth(1)).toContainText('Tried last');
  await expect(list.getByRole('listitem').nth(1)).toContainText('circuit open');
  // and by shape on the board: a slashed circle in the tag, dashed cord, not colour alone
  await expect(page.locator('[data-cord-tag] [data-shape="skipped"]')).toHaveCount(1);
  await expect(page.locator('.pb-simcord[data-sim="skipped"]')).not.toHaveCount(0);
  await expect(page.locator('[data-announcer]')).toHaveText(/good\/m is tried first.*flaky\/m/);
  expect(await axe(page)).toEqual([]);
});

test('a simulation writes no log row, moves no config and calls nothing upstream', async ({
  connected: page,
  relay,
}) => {
  expect(await chat(relay, 'duo')).toBe(200); // one real row, so "unchanged" is not "empty"
  const before = await logCount(relay);
  const etag = (await admin(relay, 'GET', '/config')).headers.get('etag');
  await open(page, 'duo');
  await simulate(page).click();
  await expect(rows(page)).toHaveCount(2);
  await simulate(page).click();
  await expect(rows(page)).toHaveCount(2);
  expect(await logCount(relay)).toBe(before);
  expect((await admin(relay, 'GET', '/config')).headers.get('etag')).toBe(etag);
});

test('Tab then Enter runs a simulation, and focus stays on the button', async ({
  connected: page,
}) => {
  await open(page, 'duo');
  await page.getByLabel('Model to simulate').focus();
  await page.keyboard.press('Tab');
  await expect(simulate(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveText(['b/m', 'a/m']);
  await expect(simulate(page)).toBeFocused();
  await expect(page.locator('[data-announcer]')).not.toHaveText('');
  // and again from the keyboard: the run restarts, nothing breaks
  await page.keyboard.press('Space');
  await expect(rows(page)).toHaveCount(2);
  await expect(simulate(page)).toBeFocused();
});

test('with reduced motion the final state is immediate and nothing animates', async ({
  connected: page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, 'duo');
  await simulate(page).click();
  // no step-by-step wait: the whole answer and every lit cord are there as soon as it arrives
  await expect(page.locator('[data-sim-state="done"]')).toBeVisible();
  await expect(tags(page)).toHaveText(['1', '2']);
  await expect(page.locator('.pb-simcord[data-sim="try"]')).toHaveCount(2);
  await expect(page.locator('[data-fresh="true"]')).toHaveCount(0);
  const running = await page.evaluate(
    () => document.getAnimations().filter((a) => a.playState === 'running').length,
  );
  expect(running).toBe(0);
});

test('a finished replay is dropped when the route is reordered in the config file (review I1)', async ({
  connected: page,
  relay,
}) => {
  await open(page, 'duo');
  await simulate(page).click();
  await expect(rows(page)).toHaveText(['b/m', 'a/m']);
  await expect(page.locator('[data-announcer]')).toHaveText(/b\/m is tried first/);
  await expect(page.locator('[data-sim-state="done"]')).toBeVisible();

  // another editor (or a hot reload) puts a/m first in the same route
  const file = readFileSync(relay.configPath, 'utf8');
  const was = 'targets = [{ model = "b/m" }, { model = "a/m" }]';
  expect(file).toContain(was);
  await relay.editConfigFile(file.replace(was, 'targets = [{ model = "a/m" }, { model = "b/m" }]'));

  // the board follows the file ...
  await expect(page.locator('.pb-jacks').first().locator('.pb-jack__name')).toHaveText([
    'a/m',
    'b/m',
  ]);
  // ... and nothing of the old answer is left: no list, no sentence, no numbers, no lit cord
  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator('[data-announcer]')).toHaveText('');
  await expect(page.locator('.sim__result')).toHaveCount(0);
  await expect(tags(page)).toHaveCount(0);
  await expect(page.locator('[data-sim-state="done"]')).toHaveCount(0);
  await expect(page.getByText(/Attempt \d/)).toHaveCount(0);

  // asking again gives the new order
  await simulate(page).click();
  await expect(rows(page)).toHaveText(['a/m', 'b/m']);
  await expect(page.locator('[data-announcer]')).toHaveText(/a\/m is tried first/);
});

test('a held Enter asks the relay once, not once per key repeat (review M1)', async ({
  connected: page,
}) => {
  await open(page, 'duo');
  let posts = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes(':simulate')) posts++;
  });
  await simulate(page).focus();
  await page.keyboard.down('Enter');
  for (let i = 0; i < 30; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(rows(page)).toHaveText(['b/m', 'a/m']);
  // A negative cannot be polled for: a fixed window in which a second POST would have been sent.
  // It can only give a false pass, never a false failure (followups 3.1).
  await page.waitForTimeout(800);
  expect(posts).toBe(1);
});
