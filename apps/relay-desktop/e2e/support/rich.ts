// SPDX-License-Identifier: Apache-2.0
import { admin, fakeProvider } from './admin';
import { baseConfig, type RunningRelay } from './relay';

/**
 * A relay with the data the screen audit needs: a fallback, a cooling key, a disabled key, an
 * unresolved reference, an orphan key, long names and a failed request. All fake providers (no
 * network); the key values are throwaway strings that only this process knows.
 */
export const LONG_PROVIDER = 'backup-backend-with-an-unusually-long-provider-identifier';
export const LONG_ROUTE = 'summarize-long-documents-in-japanese-and-english-for-the-archive';
export const LONG_KEY = 'team-shared-production-key-for-the-quarterly-report-pipeline';
export const RICH_VALUES: Record<string, string> = {
  'team-key-a': 'sk-e2e-audit-AAAA-0123456789a',
  'team-key-b': 'sk-e2e-audit-BBBB-0123456789b',
  'spare-key': 'sk-e2e-audit-CCCC-0123456789c',
  [LONG_KEY]: 'sk-e2e-audit-DDDD-0123456789d',
  'unused-key': 'sk-e2e-audit-EEEE-0123456789e',
};

export const richExtra = `[defaults]
chat = "main"

${fakeProvider('bad', ['429'], ['keychain:team-key-a'])}
${fakeProvider('good', ['ok'], ['keychain:team-key-b', `keychain:${LONG_KEY}`])}
${fakeProvider(LONG_PROVIDER, ['500'], ['keychain:spare-key'])}
[[providers]]
id = "groq"
type = "openai-compat"
base_url = "https://example.invalid/v1"
keys = ["env:FRAPTO_E2E_AUDIT_MISSING"]

[[routes]]
name = "main"
targets = [{ model = "bad/m" }, { model = "good/m" }, { model = "${LONG_PROVIDER}/m" }]

[[routes]]
name = "${LONG_ROUTE}"
targets = [{ model = "good/m" }, { model = "groq/llama-3.3-70b-versatile" }]

[[routes]]
name = "only-the-broken-one"
targets = [{ model = "${LONG_PROVIDER}/m" }]
`;

export const richConfig = (port: number) => baseConfig(port, richExtra);

export async function chatVia(relay: RunningRelay, model: string): Promise<number> {
  const res = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }] }),
    // a stuck request must name itself, not eat the test's whole budget
    signal: AbortSignal.timeout(20_000),
  });
  await res.text();
  return res.status;
}

/** Keys, one disabled; then traffic: fallbacks, a failure and a success on a long route. */
export async function seedRich(relay: RunningRelay): Promise<void> {
  for (const [name, value] of Object.entries(RICH_VALUES)) {
    const r = await admin(relay, 'POST', '/keys', { body: { name, value } });
    if (r.status !== 201 && r.status !== 200) throw new Error(`key ${name}: HTTP ${r.status}`);
  }
  const list = await admin(relay, 'GET', '/keys');
  const spare = (list.json.keys as { id: string; name: string }[]).find(
    (k) => k.name === 'spare-key',
  );
  if (!spare) throw new Error('spare-key was not listed');
  await admin(relay, 'POST', `/keys/${spare.id}:disable`);
  for (let i = 0; i < 4; i++) await chatVia(relay, 'main');
  await chatVia(relay, 'only-the-broken-one');
  await chatVia(relay, LONG_ROUTE);
  await chatVia(relay, 'main');
}
