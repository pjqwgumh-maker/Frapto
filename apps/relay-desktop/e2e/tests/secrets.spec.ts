// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { admin } from '../support/admin';
import { expect, test } from '../support/fixtures';

const KEY_VALUE = 'sk-e2e-ui-VALUE-0123456789';

async function addKey(page: Page, name: string, value: string) {
  await page.goto('/#/keys');
  await page.getByRole('button', { name: 'Add a key' }).first().click();
  const d = page.getByRole('dialog', { name: 'Add a key' });
  await d.getByLabel('Name', { exact: true }).fill(name);
  await d.getByLabel('Key value', { exact: true }).fill(value);
  await d.getByRole('button', { name: /^(Save|Replace) key and check connection$/ }).click();
  return d;
}

/** Every input and textarea value on the page: innerHTML does not show them. */
const fieldValues = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('input, textarea')].map((e) => (e as HTMLInputElement).value),
  );

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

test('no key value anywhere in the page after the key flow (success, refusal, network loss, 504)', async ({
  connected: page,
  relay,
  watch,
}) => {
  watch.secret(KEY_VALUE, 'key');
  const gone = async (where: string) => {
    expect(await fieldValues(page), `${where}: fields`).not.toContain(KEY_VALUE);
    expect(await page.content(), `${where}: DOM`).not.toContain(KEY_VALUE);
    expect(page.url(), `${where}: url`).not.toContain(KEY_VALUE);
  };

  // success
  let d = await addKey(page, 'demo', KEY_VALUE);
  await expect(d.getByText('Saved as demo')).toBeVisible();
  await gone('after success');
  await d.getByRole('button', { name: 'Done' }).click();

  // 409: the name exists; the field is wiped, the value must be typed again to replace
  d = await addKey(page, 'demo', KEY_VALUE);
  await expect(d.getByText('A key named demo already exists')).toBeVisible();
  await expect(d.getByLabel('Key value', { exact: true })).toHaveValue('');
  await gone('after 409');
  await d.getByRole('button', { name: 'Cancel' }).click();

  // the relay refuses the request (a name that looks like a credential): 4xx, value gone
  d = await addKey(page, 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123', KEY_VALUE);
  await expect(d.getByRole('alert').first()).toBeVisible();
  await expect(d.getByLabel('Key value', { exact: true })).toHaveValue('');
  await gone('after refusal');
  await d.getByRole('button', { name: 'Cancel' }).click();

  // the connection drops while the request is in flight
  await page.route('**/admin/v1/keys', (r) =>
    r.request().method() === 'POST' ? r.abort('connectionreset') : r.fallback(),
  );
  d = await addKey(page, 'lost', KEY_VALUE);
  await expect(d.getByText('Relay did not answer')).toBeVisible();
  await gone('after network failure');
  await d.getByRole('button', { name: 'Cancel' }).click();
  await page.unroute('**/admin/v1/keys');

  // a 504 from the keychain (the file backend cannot be made to time out: answered by the test)
  await page.route('**/admin/v1/keys', (r) =>
    r.request().method() === 'POST'
      ? r.fulfill({
          status: 504,
          headers: {
            'access-control-allow-origin': 'http://127.0.0.1:4173',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            error: { type: 'keychain_timeout', message: 'the keychain did not answer' },
          }),
        })
      : r.fallback(),
  );
  d = await addKey(page, 'slow', KEY_VALUE);
  await expect(d.getByText('The keychain did not answer in time')).toBeVisible();
  await gone('after 504');
  await d.getByRole('button', { name: 'Cancel' }).click();
  await page.unroute('**/admin/v1/keys');

  // the value travelled in exactly one request body, and nowhere else
  const withValue = watch.requests.filter((r) => r.body?.includes(KEY_VALUE));
  expect(withValue.length).toBeGreaterThan(0);
  expect(withValue.every((r) => r.method === 'POST' && r.url.endsWith('/admin/v1/keys'))).toBe(
    true,
  );

  // moving to other screens and back leaves nothing either
  for (const hash of ['/', '/providers', '/routes', '/logs', '/test', '/settings']) {
    await page.goto(`/#${hash}`);
    await gone(`screen ${hash}`);
  }
  expect((await admin(relay, 'GET', '/keys')).text).not.toContain(KEY_VALUE);
});

test('token is not in any URL, storage, console output or DOM; sockets carry it only in the subprotocol', async ({
  connected: page,
  relay,
  watch,
}) => {
  await page.goto('/#/logs'); // opens screens that read and subscribe
  await page.locator('.log-row, .fr-empty').first().waitFor();
  expect(page.url()).not.toContain(relay.token);
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(['frapto.ui']);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('frapto.ui') ?? '{}'))).toEqual({
    lang: 'en',
    theme: 'light',
  });
  expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
  expect(await page.evaluate(() => document.cookie)).toBe('');
  expect(await page.evaluate(async () => (await indexedDB.databases()).length)).toBe(0);

  // the event socket: token only in Sec-WebSocket-Protocol, never in the URL
  await expect.poll(() => watch.socketHandshakes.length).toBeGreaterThan(0);
  for (const h of watch.socketHandshakes) {
    expect(h.url).not.toContain(relay.token);
    expect(h.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/admin\/v1\/events$/);
    expect(h.protocol).toBe(`frapto.v1, frapto.token.${relay.token}`);
  }
  // every request URL is clean (the token is an Authorization header only)
  for (const r of watch.requests) expect(r.url).not.toContain(relay.token);
  const authed = watch.requests.filter((r) => new URL(r.url).pathname.startsWith('/admin/v1/'));
  expect(authed.length).toBeGreaterThan(0);
  expect(watch.console.map((c) => c.text).join('\n')).not.toContain(relay.token);
});

test('relay output and files never contain the key value (secrets.toml holds it by design, mode 0600)', async ({
  connected: page,
  relay,
  watch,
}) => {
  watch.secret(KEY_VALUE, 'key');
  const d = await addKey(page, 'demo', KEY_VALUE);
  await expect(d.getByText('Saved as demo')).toBeVisible();
  await d.getByRole('button', { name: 'Done' }).click();
  // exercise the relay a little so that it logs and writes its database
  await admin(relay, 'POST', '/providers', {
    body: {
      id: 'good',
      type: 'fake',
      keys: ['keychain:demo'],
      fake: { script: ['ok'], models: ['m'] },
    },
  });
  await admin(relay, 'POST', '/routes', { body: { name: 'main', targets: [{ model: 'good/m' }] } });
  const chat = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'main', messages: [{ role: 'user', content: 'hi' }] }),
  });
  expect(chat.status).toBe(200);
  await chat.text();

  expect(relay.stdout()).not.toContain(KEY_VALUE);
  expect(relay.stderr()).not.toContain(KEY_VALUE);
  const secretsFile = join(relay.home, 'config', 'secrets.toml');
  let holders = 0;
  for (const f of files(relay.home)) {
    const bytes = readFileSync(f);
    if (bytes.includes(KEY_VALUE)) {
      holders++;
      expect(f, 'only the 0600 secrets file may hold the value').toBe(secretsFile);
      expect(statSync(f).mode & 0o777).toBe(0o600);
    }
  }
  expect(holders).toBe(1);
  // and not the token in the log output either
  expect(relay.stdout() + relay.stderr()).not.toContain(relay.token);
});

test('only the app origin and the relay are ever contacted; fonts are the bundled ones', async ({
  connected: page,
  relay,
  watch,
}) => {
  for (const hash of ['/', '/keys', '/providers', '/routes', '/logs', '/test', '/settings']) {
    await page.goto(`/#${hash}`);
    await page.waitForLoadState('networkidle');
  }
  const origins = new Set(watch.requests.map((r) => new URL(r.url).origin));
  expect([...origins].sort()).toEqual(['http://127.0.0.1:4173', relay.baseUrl].sort());
  const fonts = watch.responses.filter((r) => /\.woff2?$/.test(new URL(r.url).pathname));
  expect(fonts.length).toBeGreaterThan(0);
  for (const f of fonts) {
    expect(new URL(f.url).origin).toBe('http://127.0.0.1:4173');
    expect(new URL(f.url).pathname).toMatch(/schibsted-grotesk|martian-mono/);
  }
  const families = await page.evaluate(() =>
    [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/"/g, '')),
  );
  for (const f of families) expect(f).toMatch(/Schibsted Grotesk|Martian Mono/);
});

test('CSP: nothing violates the policy while every screen is visited', async ({
  connected: page,
  watch,
}) => {
  for (const hash of ['/', '/keys', '/providers', '/routes', '/logs', '/test', '/settings']) {
    await page.goto(`/#${hash}`);
    await page.waitForLoadState('networkidle');
  }
  const res = await page.request.get('/');
  expect(res.headers()['content-security-policy']).toContain("default-src 'none'");
  expect(watch.cspViolations).toEqual([]);
});
