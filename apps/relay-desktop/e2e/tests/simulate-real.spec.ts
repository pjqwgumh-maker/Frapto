// SPDX-License-Identifier: Apache-2.0
import { createAdminClient, Secret, type ConnectionSource } from '@frapto/api-client';
import { admin, fakeProvider } from '../support/admin';
import { expect, test } from '../support/fixtures';
import type { RunningRelay } from '../support/relay';
import { simulateErrorType } from '../../src/features/routes/simulate/errors';
import { planReplay } from '../../src/features/routes/simulate/plan';

const LOCKED_KEY = { name: 'lk', value: 'sk-e2e-simulate-locked-0123456789' };

// `flaky` fails its first real call (script entry 1) and answers after that; `locked` has one key
// and the key is disabled below. A simulate that reached a provider would use up the `500`.
test.use({
  relayExtra: `${fakeProvider('flaky', ['500', 'ok'], [])}
${fakeProvider('good', ['ok'], [])}
${fakeProvider('locked', ['ok'], ['keychain:lk'])}
[[routes]]
name = "main"
targets = [{ model = "flaky/m" }, { model = "good/m" }, { model = "locked/m" }]
`,
});

const source = (r: RunningRelay): ConnectionSource => {
  const info = { baseUrl: r.baseUrl, token: new Secret(r.token) };
  return { kind: 'manual', get: () => Promise.resolve(info), refresh: () => Promise.resolve(info) };
};

async function logCount(relay: RunningRelay): Promise<number> {
  const r = await admin(relay, 'GET', '/logs?limit=200');
  expect(r.status).toBe(200);
  return (r.json.requests as unknown[]).length;
}

test('a real simulate sends nothing upstream and changes nothing', async ({ relay, watch }) => {
  watch.secret(LOCKED_KEY.value, 'key');
  const made = await admin(relay, 'POST', '/keys', { body: LOCKED_KEY });
  expect(made.status).toBe(201);
  const keys = (await admin(relay, 'GET', '/keys')).json.keys as { id: string; name: string }[];
  const id = keys.find((k) => k.name === LOCKED_KEY.name)?.id;
  expect(id).toBeTruthy();
  expect((await admin(relay, 'POST', `/keys/${id}:disable`)).status).toBe(200);

  const etag = (await admin(relay, 'GET', '/config')).headers.get('etag');
  const logsBefore = await logCount(relay);
  const healthBefore = JSON.stringify((await admin(relay, 'GET', '/health?deep=true')).json);

  const client = createAdminClient(source(relay));
  const plan = planReplay(await client.simulateRoute('main'));
  // ...twice: the second answer is the same, so the first changed nothing (rotation aside)
  const again = planReplay(await client.simulateRoute('main'));

  expect(plan.malformed).toBe(false);
  expect(plan.steps.map((s) => [s.target, s.visual, s.reason])).toEqual([
    ['flaky/m', 'try', undefined],
    ['good/m', 'try', undefined],
    ['locked/m', 'skipped', 'all_keys_disabled'],
  ]);
  expect(plan.firstLive).toBe(0);
  expect(plan.steps.map((s) => s.target)).toEqual(again.steps.map((s) => s.target));

  // nothing was logged, the config did not move, and the health picture is the same
  expect(await logCount(relay)).toBe(logsBefore);
  expect((await admin(relay, 'GET', '/config')).headers.get('etag')).toBe(etag);
  expect(JSON.stringify((await admin(relay, 'GET', '/health?deep=true')).json)).toBe(healthBefore);

  // the script of `flaky` is untouched: the first real request still meets its `500` and falls back
  const chat = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'main', messages: [{ role: 'user', content: 'hi' }] }),
  });
  await chat.text();
  expect(chat.status).toBe(200);
  const logs = (await admin(relay, 'GET', '/logs?limit=5')).json.requests as {
    target: string;
    attempts: { target?: string }[];
  }[];
  expect(logs).toHaveLength(logsBefore + 1);
  expect(logs[0]?.target).toBe('good/m');
  expect(logs[0]?.attempts.length).toBeGreaterThanOrEqual(2);
});

test('an unknown route is a fixed not_found error', async ({ relay }) => {
  const client = createAdminClient(source(relay));

  const err = await client.simulateRoute('nope/unknown').catch((e: unknown) => e);
  expect(simulateErrorType(err)).toBe('not_found');
});
