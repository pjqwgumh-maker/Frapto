// SPDX-License-Identifier: Apache-2.0
import { expect, test } from '@playwright/test';
import { watchContext } from '../support/secrets';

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
