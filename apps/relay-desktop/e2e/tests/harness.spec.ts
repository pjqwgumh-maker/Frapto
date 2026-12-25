// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '@playwright/test';
import { mkdirSync, mkdtempSync, existsSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchContext } from '../support/secrets';
import { makeTempDir, reapStaleTempDirs } from '../support/tempdirs';

// The leak scans must be able to fail, or a green run proves nothing.
test('the secret watch finds a planted secret in every place it looks', async ({ browser }) => {
  const context = await browser.newContext();
  const watch = await watchContext(context);
  const page = await context.newPage();
  const SECRET = 'planted-secret-VALUE-0123456789';
  watch.secret(SECRET, 'key');
  await page.goto('http://127.0.0.1:4173/');
  await page.evaluate((s) => {
    localStorage.setItem('x', s);
    sessionStorage.setItem('y', s);
    console.log(`value ${s}`);
    document.body.append(document.createTextNode(s));
    window.name = s;
    location.hash = `#/z?k=${s}`;
  }, SECRET);
  const found = await watch.verify();
  const text = found.join('\n');
  expect(text).not.toContain(SECRET); // the report never repeats the value
  for (const place of [
    'page url',
    'DOM of',
    'frame text',
    'storage local',
    'storage session',
    'storage name',
    'console.log',
  ]) {
    expect(text, place).toContain(`key found in ${place}`);
  }
  await context.close();
});

test('a clean context reports nothing', async ({ browser }) => {
  const context = await browser.newContext();
  const watch = await watchContext(context);
  const page = await context.newPage();
  watch.secret('never-present-0123456789', 'token');
  await page.goto('http://127.0.0.1:4173/');
  expect(await watch.verify()).toEqual([]);
  await context.close();
});

test('the reaper removes only old, marked directories whose owner is gone', () => {
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  const age = (d: string) => utimesSync(d, old, old);
  const dead = makeTempDir('frapto-e2e-reap-');
  writeFileSync(join(dead, '.frapto-e2e-owner'), '2147483646'); // no such process
  age(dead);
  const fresh = makeTempDir('frapto-e2e-reap-');
  const mine = makeTempDir('frapto-e2e-reap-');
  age(mine); // old, but its owner (this process) is alive
  const unmarked = mkdtempSync(join(tmpdir(), 'frapto-e2e-reap-'));
  mkdirSync(join(unmarked, 'x'));
  age(unmarked);
  try {
    const reaped = reapStaleTempDirs();
    expect(reaped).toContain(dead);
    expect(existsSync(dead)).toBe(false);
    for (const d of [fresh, mine, unmarked]) expect(existsSync(d), d).toBe(true);
  } finally {
    for (const d of [dead, fresh, mine, unmarked]) rmSync(d, { recursive: true, force: true });
  }
});

test('the secret watch also names a secret planted in a request URL, a response and a request body', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const watch = await watchContext(context);
  const page = await context.newPage();
  const SECRET = 'planted-req-VALUE-0123456789';
  watch.secret(SECRET, 'key');
  await context.route('http://127.0.0.1:4173/x**', (r) =>
    r.fulfill({ contentType: 'application/json', body: JSON.stringify({ echo: SECRET }) }),
  );
  await page.goto('http://127.0.0.1:4173/');
  await page.evaluate(async (s) => {
    await (await fetch(`/x?k=${s}`)).text();
    await (await fetch('/x/other', { method: 'POST', body: JSON.stringify({ v: s }) })).text();
  }, SECRET);
  const text = (await watch.verify()).join('\n');
  expect(text).toMatch(/request URL GET/);
  expect(text).toMatch(/request body POST \/x\/other/);
  expect(text).toMatch(/response body \/x/);
  expect(text).not.toContain(SECRET);
  await context.close();
});
