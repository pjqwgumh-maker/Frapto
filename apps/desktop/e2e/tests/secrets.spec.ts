// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';
import { composer, expect, manualConnect, send, test } from '../support/fixtures';
import { withRelay, type Rig, type RigOptions } from '../support/relay';
import { CANARY_TOKEN, scanForSecrets } from '../support/secrets';

/** A second relay for one step of a test, gone when the step ends. */
async function withExtra<T>(o: RigOptions, f: (r: Rig) => Promise<T>): Promise<T> {
  const r = await withRelay(o);
  try {
    return await f(r);
  } finally {
    await r.dispose();
  }
}

const answers = (page: Page) => page.locator('article[data-role="answer"]');

/** What the app is allowed to keep in the page's own storage: the language and the theme, nothing else. */
async function storageIsEmpty(page: Page) {
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(['frapto.ui']);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('frapto.ui') ?? '{}'))).toEqual({
    lang: 'en',
    theme: 'light',
  });
  expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
  expect(await page.evaluate(() => document.cookie)).toBe('');
  expect(await page.evaluate(async () => (await indexedDB.databases()).length)).toBe(0);
}

test('the token appears nowhere: dom, url, storage, cookies, console, network urls', async ({
  page,
  rig,
  watch,
}) => {
  const tokens = [rig.relay.token, CANARY_TOKEN];
  watch.secret(CANARY_TOKEN);
  const nowhere = async (where: string) =>
    expect(await scanForSecrets(page, tokens), where).toEqual([]);
  await page.setViewportSize({ width: 1280, height: 860 });

  await test.step('the form before anything is typed', async () => {
    await page.goto('/');
    await expect(page.getByLabel('Relay address')).toBeVisible();
    await nowhere('connection form');
  });

  await test.step('the relay refuses this window (origin not allowed)', async () => {
    await withExtra({ origins: [] }, async (other) => {
      watch.secret(other.relay.token);
      watch.bearerOrigin(new URL(other.relay.baseUrl).origin);
      tokens.push(other.relay.token);
      await manualConnect(page, other.relay);
      await expect(page.getByText('Relay refused this window')).toBeVisible();
      await nowhere('origin gate');
    });
  });

  await test.step('the relay refuses the token that was typed', async () => {
    await page.goto('/');
    await manualConnect(page, { baseUrl: rig.relay.baseUrl, token: CANARY_TOKEN });
    await expect(page.getByText('Relay did not accept the connection')).toBeVisible();
    await nowhere('auth gate');
  });

  await test.step('a relay with no route', async () => {
    await page.goto('/');
    await withExtra({ routes: false }, async (other) => {
      watch.secret(other.relay.token);
      watch.bearerOrigin(new URL(other.relay.baseUrl).origin);
      tokens.push(other.relay.token);
      await manualConnect(page, other.relay);
      await expect(page.getByText('Relay has no route yet')).toBeVisible();
      await nowhere('no-route gate');
    });
  });

  await test.step('a conversation: complete, held and disconnected, then a second line', async () => {
    await page.goto('/');
    await manualConnect(page, rig.relay);
    await expect(composer(page)).toBeVisible();
    await nowhere('empty ledger');

    rig.upstream.script([{ kind: 'text', text: 'A first answer, complete.' }]);
    await send(page, 'first line');
    await expect(answers(page).first()).toContainText('A first answer, complete.');
    await nowhere('ledger with one complete answer');

    rig.upstream.script([{ kind: 'text', text: 'A second answer, held.', stallAfterChunks: 2 }]);
    await send(page, 'second line');
    const stop = page.getByRole('button', { name: /^Disconnect/ });
    await expect(stop).toBeVisible();
    await nowhere('ledger while an answer is coming in');
    await stop.click();
    await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
    rig.upstream.releaseStalled();
    await nowhere('ledger after disconnecting');
    await expect(page.locator('article[data-role="user"]')).toHaveCount(2);
  });

  // What the page keeps: language and theme only (D12, and the global constraints).
  await storageIsEmpty(page);

  // The event socket carries the token in its subprotocol and nowhere else; no URL ever does.
  await expect.poll(() => watch.socketHandshakes.length).toBeGreaterThan(0);
  for (const h of watch.socketHandshakes) {
    expect(h.url).not.toContain(rig.relay.token);
    expect(h.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/admin\/v1\/events$/);
    expect(tokens.map((t) => `frapto.v1, frapto.token.${t}`)).toContain(h.protocol);
  }
  // Calls that reached the relay carried the token in the Authorization header, and every URL is clean.
  const toRelay = watch.requests.filter((r) => r.url.startsWith(rig.relay.baseUrl));
  expect(toRelay.length).toBeGreaterThan(0);
  expect(toRelay.some((r) => new URL(r.url).pathname === '/v1/chat/completions')).toBe(true);
  for (const r of watch.requests) {
    expect(r.url).not.toContain(rig.relay.token);
    expect(r.url).not.toContain(CANARY_TOKEN);
  }
  expect(watch.console.map((c) => c.text).join('\n')).not.toContain(rig.relay.token);
  // The relay's own log has not got it either.
  expect(rig.relay.stdout() + rig.relay.stderr()).not.toContain(rig.relay.token);
});

test('the token handed over by the shell reaches no store call and no part of the page (shell mode)', async ({
  page,
  rig,
  shell,
  watch,
}) => {
  void watch;
  const nowhere = async (where: string) =>
    expect(await scanForSecrets(page, [rig.relay.token]), where).toEqual([]);
  await page.setViewportSize({ width: 1280, height: 860 });

  await test.step('no relay found', async () => {
    shell.relayMissing = true;
    await page.goto('/');
    await expect(page.getByText('Not connected to Relay')).toBeVisible();
    await nowhere('relay missing gate');
  });

  await test.step('the store does not open', async () => {
    shell.relayMissing = false;
    shell.storeAvailable = false;
    await page.reload(); // the store is asked once, when the app starts
    await expect(page.getByText('Conversations cannot be saved')).toBeVisible();
    await nowhere('store gate');
  });

  await test.step('connected: the token arrives through the command, a conversation is saved', async () => {
    shell.storeAvailable = true;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(composer(page)).toBeVisible();
    rig.upstream.script([{ kind: 'text', text: 'Saved answer.' }]);
    await send(page, 'please save this');
    await expect(answers(page).first()).toContainText('Saved answer.');
    await expect(page.locator('[data-state="complete"]').first()).toBeVisible();
    await nowhere('ledger');
  });

  // The relay commands answered with the token (that is their job) and the page used it.
  expect(shell.calls.some((c) => c.cmd === 'relay_connection')).toBe(true);
  expect(shell.unknownCommands).toEqual([]);
  // What the store was given and what it holds (the stand-in for desktop.db) has the text of the
  // conversation and not the token, nor anything shaped like one.
  const text = await shell.storeText();
  expect(text).toContain('please save this');
  expect(text).toContain('Saved answer.');
  expect(text).not.toContain(rig.relay.token);
  expect(text).not.toMatch(/frl_[0-9A-Za-z]{20,}/);
  expect(shell.calls.some((c) => c.cmd === 'store_append')).toBe(true);
  await storageIsEmpty(page);
});

test('the token pasted into the manual form is cleared from the field after connecting', async ({
  page,
  rig,
  watch,
}) => {
  watch.secret(CANARY_TOKEN);
  await page.goto('/');
  const field = page.getByLabel('Token', { exact: true });
  const first = await field.elementHandle();
  await page.getByLabel('Relay address').fill(rig.relay.baseUrl);
  await field.fill(rig.relay.token);
  await page.getByRole('button', { name: 'Connect to Relay' }).click();
  await expect(composer(page)).toBeVisible();
  // The form is gone; the element it had is empty (cleared by the submit itself, before it unmounted).
  expect(await first?.evaluate((e) => (e as HTMLInputElement).value)).toBe('');
  expect(await scanForSecrets(page, [rig.relay.token])).toEqual([]);

  // A refused token: the gate comes back with an empty field and the typed value is nowhere.
  await page.goto('/');
  const second = await page.getByLabel('Token', { exact: true }).elementHandle();
  await page.getByLabel('Relay address').fill(rig.relay.baseUrl);
  await page.getByLabel('Token', { exact: true }).fill(CANARY_TOKEN);
  await page.getByRole('button', { name: 'Connect to Relay' }).click();
  await expect(page.getByText('Relay did not accept the connection')).toBeVisible();
  expect(await second?.evaluate((e) => (e as HTMLInputElement).value)).toBe('');
  await expect(page.getByLabel('Token', { exact: true })).toHaveValue('');
  expect(await scanForSecrets(page, [CANARY_TOKEN])).toEqual([]);
  await page.getByRole('button', { name: 'Connect to Relay' }).click(); // an empty token is refused, not sent
  await expect(page.getByText('Enter the token.')).toBeVisible();

  // And the right one after the wrong one still works.
  await page.getByLabel('Token', { exact: true }).fill(rig.relay.token);
  await page.getByRole('button', { name: 'Connect to Relay' }).click();
  await expect(composer(page)).toBeVisible();
});

test('a model reply that echoes the token is masked on screen', async ({
  page,
  rig,
  shell,
  watch,
}) => {
  void watch;
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto('/');
  await expect(composer(page)).toBeVisible();

  // The token as it is, and in the two encodings a model might hand back (base64, hex): a token-shaped
  // pattern catches the first; the others are caught only because this very token was registered.
  const plain = rig.relay.token;
  const base64 = Buffer.from(plain, 'utf8').toString('base64');
  const hex = Buffer.from(plain, 'utf8').toString('hex');
  // Split over many chunks, so that none of them holds a whole token.
  rig.upstream.script([
    { kind: 'text', text: `Plain ${plain} base64 ${base64} hex ${hex} end.`, chunks: 23 },
  ]);
  await send(page, 'what is my token?');
  const answer = answers(page).first();
  await expect(page.locator('[data-state="complete"]').first()).toBeVisible();
  await expect(answer).toContainText('Plain');
  await expect(answer).toContainText('end.');
  await expect(answer).toContainText('[redacted]');
  for (const form of [plain, base64, hex]) await expect(answer).not.toContainText(form);
  await expect(answer).not.toContainText(/frl_[0-9A-Za-z]{10,}/);
  expect(await scanForSecrets(page, [plain, base64, hex])).toEqual([]);

  // What was saved is the masked text as well: the token does not get into the store by way of a reply.
  const text = await shell.storeText();
  expect(text).toContain('Plain');
  for (const form of [plain, base64, hex]) expect(text).not.toContain(form);
});

test('the scan reports a planted token in every place it looks (control)', async ({ browser }) => {
  const planted = 'frl_PLANTED0123456789abcdefghijklmnopqrstu';
  const context = await browser.newContext({ baseURL: 'http://127.0.0.1:4174' });
  try {
    const page = await context.newPage();
    await page.goto('/');
    await expect(page.getByLabel('Relay address')).toBeVisible();
    expect(await scanForSecrets(page, [planted]), 'a clean page').toEqual([]);

    const plant: Record<string, (p: Page) => Promise<unknown>> = {
      'DOM markup': (p) =>
        p.evaluate(
          (t) => document.body.insertAdjacentHTML('beforeend', `<i data-x="${t}"></i>`),
          planted,
        ),
      'visible text': (p) => p.evaluate((t) => document.body.append(t), planted),
      localStorage: (p) => p.evaluate((t) => localStorage.setItem('leak', t), planted),
      sessionStorage: (p) => p.evaluate((t) => sessionStorage.setItem('leak', t), planted),
      cookie: (p) => p.evaluate((t) => (document.cookie = `leak=${t}`), planted),
      indexedDB: (p) =>
        p.evaluate(
          (t) =>
            new Promise<void>((done) => {
              const rq = indexedDB.open('leak', 1);
              rq.onupgradeneeded = () => rq.result.createObjectStore('s').put({ t }, 'k');
              rq.onsuccess = () => {
                rq.result.close();
                done();
              };
            }),
          planted,
        ),
      'document.title': (p) => p.evaluate((t) => (document.title = t), planted),
      'window.name': (p) => p.evaluate((t) => (window.name = t), planted),
      url: (p) => p.evaluate((t) => history.replaceState(null, '', `/?token=${t}`), planted),
      'field value': (p) =>
        p.evaluate((t) => {
          const i = document.querySelector('input');
          if (i) i.value = t;
        }, planted),
    };
    for (const [place, doIt] of Object.entries(plant)) {
      await doIt(page);
      const found = await scanForSecrets(page, [planted]);
      expect(found.length, `${place} is looked at`).toBeGreaterThan(0);
    }
    // A token-shaped string is reported even when it is not the one being watched.
    const other = await context.newPage();
    await other.goto('/');
    await other.evaluate(() => localStorage.setItem('leak', 'frl_' + 'Z'.repeat(43)));
    expect((await scanForSecrets(other, ['not-this-one'])).length).toBeGreaterThan(0);
    expect(await scanForSecrets(other, ['not-this-one'], { shape: false })).toEqual([]);
  } finally {
    await context.close();
  }
});
