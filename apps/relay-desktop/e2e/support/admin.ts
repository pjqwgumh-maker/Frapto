// SPDX-License-Identifier: Apache-2.0
import type { RunningRelay } from './relay';

/** A plain REST client for what the test itself does to the relay (not the UI). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see `json` below
export type AdminJson = any;

export async function admin(
  relay: RunningRelay,
  method: string,
  path: string,
  o: { body?: unknown; headers?: Record<string, string>; raw?: string } = {},
): Promise<{ status: number; json: AdminJson; text: string; headers: Headers }> {
  const res = await fetch(`${relay.baseUrl}/admin/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${relay.token}`,
      ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...o.headers,
    },
    ...(o.raw !== undefined
      ? { body: o.raw }
      : o.body !== undefined
        ? { body: JSON.stringify(o.body) }
        : {}),
  });
  const text = await res.text();
  let json: AdminJson = undefined;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text, headers: res.headers };
}

/** Provider that answers `script` forever (fake type; the UI has no script field). */
export const fakeProvider = (id: string, script: string[], keys: string[] = ['keychain:demo']) =>
  `[[providers]]
id = "${id}"
type = "fake"
keys = [${keys.map((k) => `"${k}"`).join(', ')}]
[providers.fake]
script = [${script.map((s) => `"${s}"`).join(', ')}]
models = ["m"]
`;
