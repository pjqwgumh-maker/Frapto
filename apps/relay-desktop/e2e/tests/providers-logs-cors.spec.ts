// SPDX-License-Identifier: Apache-2.0
import { admin, fakeProvider } from '../support/admin';
import { expect, test } from '../support/fixtures';
import { UI_ORIGIN, baseConfig } from '../support/relay';

const KEY = { name: 'demo', value: 'sk-e2e-prov-VALUE-0123456789' };

test.use({
  relayExtra: `${fakeProvider('good', ['ok', 'ok', 'ok'], [])}
[[routes]]
name = "main"
targets = [{ model = "good/m" }]
`,
});

async function chat(relay: { baseUrl: string; token: string }) {
  const r = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'main', messages: [{ role: 'user', content: 'hi' }] }),
  });
  await r.text();
  return r.status;
}

test('provider save through the form reaches the relay and shows up in the list', async ({
  connected: page,
  relay,
  watch,
}) => {
  watch.secret(KEY.value, 'key');
  expect(
    (await admin(relay, 'POST', '/keys', { body: { name: KEY.name, value: KEY.value } })).status,
  ).toBe(201);
  await page.goto('/#/providers');
  await page.getByRole('button', { name: 'Add a provider' }).first().click();
  await page.getByLabel('Name', { exact: true }).fill('ui1');
  await page.getByLabel('Type').selectOption({ label: 'OpenAI-compatible' });
  await page.getByLabel('Address (base URL)').fill('http://127.0.0.1:9/v1');
  await page.getByRole('combobox', { name: 'Add a key to this provider' }).selectOption(KEY.name);
  await page.getByRole('button', { name: 'Save provider and check connection' }).click();
  await expect(page.getByText('Saved ui1.')).toBeVisible();
  const got = await admin(relay, 'GET', '/providers/ui1');
  expect(got.status).toBe(200);
  expect(got.json.provider.keys).toEqual(['keychain:demo']);
  expect(got.json.provider.type).toBe('openai-compat');
  expect(got.text).not.toContain(KEY.value);
  // ETag on the real list: the UI will use it on the next save
  expect((await admin(relay, 'GET', '/providers')).headers.get('etag')).toBeTruthy();
});

test('logs: a request made while the page is open appears at the top, over the real events socket', async ({
  connected: page,
  relay,
  watch,
}) => {
  await page.goto('/#/logs');
  await expect(page.locator('.fr-lamp__label', { hasText: 'Live' })).toBeVisible();
  await expect(page.locator('.log-row')).toHaveCount(0);
  expect(await chat(relay)).toBe(200);
  await expect(page.locator('.log-row').first()).toBeVisible();
  expect(await chat(relay)).toBe(200);
  await expect(page.locator('.log-row')).toHaveCount(2);
  // the socket carries the token only as a subprotocol
  const hs = watch.socketHandshakes.filter((h) => h.url.includes('/events'));
  expect(hs.length).toBeGreaterThan(0);
  for (const h of hs) {
    expect(h.url).not.toContain(relay.token);
    expect(h.protocol).toBe(`frapto.v1, frapto.token.${relay.token}`);
  }
});

test('CORS reality: what a page can read from the real relay', async ({
  connected: page,
  relay,
}) => {
  const seen = await page.evaluate(
    async ({ base, token }) => {
      const names = [
        'etag',
        'location',
        'x-frapto-request-id',
        'x-frapto-warning',
        'x-frapto-route',
        'x-frapto-fallback-reason',
        'content-type',
      ];
      const out: Record<string, string | null> = {};
      const g = await fetch(`${base}/admin/v1/config`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/toml' },
      });
      for (const n of names) out[`get:${n}`] = g.headers.get(n);
      await g.text();
      const c = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'main', messages: [{ role: 'user', content: 'hi' }] }),
      });
      for (const n of names) out[`chat:${n}`] = c.headers.get(n);
      await c.text();
      return out;
    },
    { base: relay.baseUrl, token: relay.token },
  );
  expect(seen['get:etag']).toMatch(/^"/);
  expect(seen['chat:x-frapto-route']).toBe('main');
  expect(seen['chat:x-frapto-request-id']).toBeTruthy();
  // a simple response header is readable without being exposed
  expect(seen['get:content-type']).toContain('application/toml');

  // the relay sends X-Frapto-Warning on a file with credential literals, but does not expose it
  const raw = await fetch(`${relay.baseUrl}/admin/v1/config`, {
    headers: {
      authorization: `Bearer ${relay.token}`,
      origin: UI_ORIGIN,
      accept: 'application/toml',
    },
  });
  expect(raw.headers.get('access-control-expose-headers')).toBe(
    'ETag, Location, X-Frapto-Request-Id, X-Frapto-Route, X-Frapto-Target, X-Frapto-Attempts, X-Frapto-Fallback-Reason',
  );
  const pre = await fetch(`${relay.baseUrl}/admin/v1/config`, {
    method: 'OPTIONS',
    headers: {
      origin: UI_ORIGIN,
      'access-control-request-method': 'PUT',
      'access-control-request-headers': 'authorization,content-type,if-match',
    },
  });
  expect(pre.status).toBeLessThan(300);
  expect(pre.headers.get('access-control-allow-origin')).toBe(UI_ORIGIN);
  expect(pre.headers.get('access-control-allow-headers')).toContain('If-Match');
  expect(pre.headers.get('access-control-allow-methods')).toContain('PUT');
});

test('CORS reality: X-Frapto-Warning is sent but a page cannot read it', async ({
  connected: page,
  relay,
}) => {
  await relay.editConfigFile(
    baseConfig(
      relay.port,
      '[[providers]]\nid = "x"\ntype = "fake"\nkeys = ["sk-literal-secret-0123456789abcd"]\n',
    ),
  );
  const url = `${relay.baseUrl}/admin/v1/config`;
  const auth = {
    authorization: `Bearer ${relay.token}`,
    origin: UI_ORIGIN,
    accept: 'application/toml',
  };
  const raw = await fetch(url, { headers: auth });
  expect(raw.headers.get('x-frapto-warning')).toContain('credential literals');
  const inPage = await page.evaluate(
    async ({ url, token }) => {
      const r = await fetch(url, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/toml' },
      });
      await r.text();
      return { warn: r.headers.get('x-frapto-warning'), etag: r.headers.get('etag') };
    },
    { url, token: relay.token },
  );
  expect(inPage.warn).toBeNull(); // not in Access-Control-Expose-Headers
  expect(inPage.etag).toMatch(/^"/);
});
