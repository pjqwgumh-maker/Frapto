// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';
import { composer, expect, manualConnect, send, test } from '../support/fixtures';
import { withRelay, type Rig, type RigOptions } from '../support/relay';
import { CANARY_TOKEN, scanForSecrets, watchContext } from '../support/secrets';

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
  // The model is made to say the token here, so the chat stream is not read for it (the page must mask it).
  watch.chatStreamMayEcho();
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

// One fresh browser context per plant: a clean page is clean, then the secret goes to ONE place, and the
// watch (the same one every test runs under) must name it. The last group writes the secret and takes it
// away again before the end: only the recording made while the test ran can still see those.
const PLANTED = 'frl_PLANTED0123456789abcdefghijklmnopqrstu'; // 4 + 37 (not a real token: no relay issued it)
const REAL_SHAPED = 'frl_' + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD2fG4hJ6kL8nP0r'; // 4 + 43, what a relay issues
const BARE = REAL_SHAPED.slice(4);

interface Plant {
  /** What `verify` must say (a part of one of its lines). */
  expect: string;
  /** The secrets the watch is given (default: PLANTED). */
  secrets?: string[];
  do: (p: Page, origin: string) => Promise<unknown>;
  /** A response the page gets from this path, for the plants that read one. */
  serve?: { path: string; type: string; body: string };
}

const SNAPSHOT_PLANTS: Record<string, Plant> = {
  'cache storage CONTENT': {
    expect: 'cache contents',
    do: (p) =>
      p.evaluate(async (t) => {
        await (await caches.open('c')).put('/x', new Response(t));
      }, PLANTED),
  },
  'a property on window': {
    expect: 'window properties',
    do: (p) =>
      p.evaluate(
        (t) => ((window as unknown as Record<string, unknown>)['__x'] = { a: [t] }),
        PLANTED,
      ),
  },
  'console.log of a Map': {
    expect: 'console.log',
    do: (p) => p.evaluate((t) => console.log(new Map([['k', t]])), PLANTED),
  },
  'console.log of a Set': {
    expect: 'console.log',
    do: (p) => p.evaluate((t) => console.log(new Set([t])), PLANTED),
  },
  'console.log of the bare random part (no frl_)': {
    expect: 'console.log',
    secrets: [REAL_SHAPED],
    do: (p) => p.evaluate((t) => console.log(t), BARE),
  },
  'the bare random part in localStorage, not a watched value': {
    expect: 'token-shaped',
    secrets: ['something-else'],
    do: (p) => p.evaluate((t) => localStorage.setItem('leak', t), BARE),
  },
  'a 24-character prefix of a token': {
    expect: 'token-shaped',
    secrets: ['something-else'],
    do: (p) => p.evaluate((t) => localStorage.setItem('leak', t), REAL_SHAPED.slice(0, 24)),
  },
  'the token in hex': {
    expect: 'localStorage',
    do: (p) =>
      p.evaluate((t) => localStorage.setItem('leak', t), Buffer.from(PLANTED).toString('hex')),
  },
  'the token reversed': {
    expect: 'localStorage',
    do: (p) => p.evaluate((t) => localStorage.setItem('leak', t), [...PLANTED].reverse().join('')),
  },
  'the token inside base64 of "user:token" (shifted alignment)': {
    expect: 'localStorage',
    do: (p) => p.evaluate((t) => localStorage.setItem('leak', btoa('user:' + t)), PLANTED),
  },
};

const TRANSIENT_PLANTS: Record<string, Plant> = {
  'localStorage set, then removed': {
    expect: 'localStorage.setItem',
    do: (p) =>
      p.evaluate((t) => {
        localStorage.setItem('leak', t);
        localStorage.removeItem('leak');
      }, PLANTED),
  },
  'sessionStorage set, then removed': {
    expect: 'sessionStorage.setItem',
    do: (p) =>
      p.evaluate((t) => {
        sessionStorage.setItem('leak', t);
        sessionStorage.removeItem('leak');
      }, PLANTED),
  },
  'a cookie written, then expired': {
    expect: 'document.cookie',
    do: (p) =>
      p.evaluate((t) => {
        document.cookie = `leak=${t}`;
        document.cookie = 'leak=; max-age=0';
      }, PLANTED),
  },
  'a DOM node added, then removed': {
    expect: 'DOM node',
    do: (p) =>
      p.evaluate((t) => {
        const e = document.createElement('i');
        e.textContent = t;
        document.body.append(e);
        e.remove();
      }, PLANTED),
  },
  'an attribute set, then removed': {
    expect: 'DOM attribute',
    do: (p) =>
      p.evaluate((t) => {
        document.body.setAttribute('data-leak', t);
        document.body.removeAttribute('data-leak');
      }, PLANTED),
  },
  'the clipboard': {
    expect: 'clipboard.writeText',
    do: (p) => p.evaluate((t) => navigator.clipboard.writeText(t).catch(() => {}), PLANTED),
  },
  postMessage: {
    expect: 'postMessage',
    do: (p) => p.evaluate((t) => window.postMessage({ deep: [t] }, '*'), PLANTED),
  },
  BroadcastChannel: {
    expect: 'BroadcastChannel.postMessage',
    do: (p) =>
      p.evaluate((t) => new BroadcastChannel('c').postMessage(new Map([['k', t]])), PLANTED),
  },
  'history state, then replaced': {
    expect: 'history.replaceState',
    do: (p) =>
      p.evaluate((t) => {
        history.replaceState({ t }, '');
        history.replaceState(null, '');
      }, PLANTED),
  },
  'cache.put, then deleted': {
    expect: 'cache.put body',
    do: (p) =>
      p.evaluate(async (t) => {
        const c = await caches.open('c');
        await c.put('/x', new Response(t));
        await caches.delete('c');
      }, PLANTED),
  },
  'indexedDB put, then deleted': {
    expect: 'indexedDB.put',
    do: (p) =>
      p.evaluate(
        (t) =>
          new Promise<void>((done) => {
            const rq = indexedDB.open('leak', 1);
            rq.onupgradeneeded = () => rq.result.createObjectStore('s').put({ t }, 'k');
            rq.onsuccess = () => {
              rq.result.close();
              indexedDB.deleteDatabase('leak').onsuccess = () => done();
            };
          }),
        PLANTED,
      ),
  },
  'a fetch body (binary, UTF-16)': {
    expect: 'fetch request body',
    do: (p, origin) =>
      p.evaluate(
        ([t, o]) =>
          fetch(`${o}/nowhere`, {
            method: 'POST',
            body: new Uint16Array([...t].map((c) => c.charCodeAt(0))),
          }).catch(() => {}),
        [PLANTED, origin] as const,
      ),
  },
  'a fetch URL': {
    expect: 'fetch request url',
    do: (p, origin) =>
      p.evaluate(([t, o]) => fetch(`${o}/nowhere?x=${t}`).catch(() => {}), [
        PLANTED,
        origin,
      ] as const),
  },
  'an XHR body': {
    expect: 'XHR body',
    do: (p, origin) =>
      p.evaluate(
        ([t, o]) =>
          new Promise<void>((done) => {
            const x = new XMLHttpRequest();
            x.open('POST', `${o}/nowhere`);
            x.onloadend = () => done();
            x.send(new Blob([t]));
          }),
        [PLANTED, origin] as const,
      ),
  },
  'a beacon': {
    expect: 'sendBeacon body',
    do: (p, origin) =>
      p.evaluate(([t, o]) => navigator.sendBeacon(`${o}/nowhere`, t), [PLANTED, origin] as const),
  },
  'an object URL': {
    expect: 'URL.createObjectURL',
    do: (p) => p.evaluate((t) => URL.revokeObjectURL(URL.createObjectURL(new Blob([t]))), PLANTED),
  },
  'a text/event-stream response body (read by the page)': {
    expect: 'fetch response /leak-sse',
    serve: { path: '/leak-sse', type: 'text/event-stream', body: `data: ${PLANTED}\n\n` },
    do: (p, origin) => p.evaluate((o) => fetch(`${o}/leak-sse`).then((r) => r.text()), origin),
  },
  'an octet-stream response body': {
    expect: 'fetch response /leak-bin',
    serve: { path: '/leak-bin', type: 'application/octet-stream', body: PLANTED },
    do: (p, origin) =>
      p.evaluate((o) => fetch(`${o}/leak-bin`).then((r) => r.arrayBuffer().then(() => 0)), origin),
  },
  'a script response body': {
    expect: 'response body /leak.js',
    serve: { path: '/leak.js', type: 'text/javascript', body: `/* ${PLANTED} */` },
    do: (p) =>
      p.evaluate(
        () =>
          new Promise<void>((done) => {
            const s = document.createElement('script');
            s.src = '/leak.js';
            s.onload = s.onerror = () => done();
            document.head.append(s);
          }),
      ),
  },
};

for (const [group, plants] of [
  ['state the scan opens at the end', SNAPSHOT_PLANTS],
  ['a leak that is taken away again (only the recording sees it)', TRANSIENT_PLANTS],
] as const) {
  test(`the watch names each planted leak: ${group} (control)`, async ({ browser }) => {
    const origin = 'http://127.0.0.1:4174';
    const fresh = async (p: Plant) => {
      const context = await browser.newContext({ baseURL: origin });
      const watch = await watchContext(context, p.secrets ?? [PLANTED]);
      if (p.serve) {
        const s = p.serve;
        await context.route(`**${s.path}`, (r) =>
          r.fulfill({ status: 200, contentType: s.type, body: s.body }),
        );
      }
      const page = await context.newPage();
      await page.goto('/');
      await expect(page.getByLabel('Relay address')).toBeVisible();
      return { context, watch, page };
    };
    // A page where nothing is planted is clean (so a name below is the plant's, not the page's).
    const clean = await fresh({ expect: '', do: async () => {} });
    try {
      expect(await clean.watch.verify(), 'a clean page').toEqual([]);
    } finally {
      await clean.context.close();
    }
    for (const [name, plant] of Object.entries(plants)) {
      const { context, watch, page } = await fresh(plant);
      try {
        await plant.do(page, origin);
        const found = await watch.verify();
        expect(
          found.some((f) => f.includes(plant.expect)),
          `${name}: expected a line with "${plant.expect}", got ${JSON.stringify(found)}`,
        ).toBe(true);
      } finally {
        await context.close();
      }
    }
  });
}

test('a chat stream that carries a token is reported, unless the test says it makes the model say it', async ({
  browser,
}) => {
  const origin = 'http://127.0.0.1:4174';
  for (const echo of [false, true]) {
    const context = await browser.newContext({ baseURL: origin });
    const watch = await watchContext(context, [PLANTED]);
    if (echo) watch.chatStreamMayEcho();
    await context.route('**/v1/chat/completions', (r) =>
      r.fulfill({ status: 200, contentType: 'text/event-stream', body: `data: ${PLANTED}\n\n` }),
    );
    const page = await context.newPage();
    await page.goto('/');
    await page.evaluate(
      (o) =>
        fetch(`${o}/v1/chat/completions`, { method: 'POST', body: '{}' }).then((r) => r.text()),
      origin,
    );
    const found = await watch.verify();
    expect(found.length > 0, `echo ${echo}`).toBe(!echo);
    await context.close();
  }
});
