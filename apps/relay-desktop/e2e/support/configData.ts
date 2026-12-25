// SPDX-License-Identifier: Apache-2.0
import { parse } from 'smol-toml';
import type { MockAnswer, MockCall } from './mockRelay';

export const BASE = `# Relay config. Keep this file small.
version = 1

[server]
listen = "127.0.0.1:4141"

[[providers]]
id = "groq"
type = "openai"
base_url = "https://api.groq.com/openai/v1"
keys = ["keychain:groq"]

[[routes]]
name = "main"
targets = ["groq/llama-3.3-70b-versatile"]
`;

/** The same file after three edits: a new listen port and a new base_url, one setting added and one removed. */
export const EDITED = `# Relay config. Keep this file small.
version = 1

[server]
listen = "127.0.0.1:4142"
max_body_mb = 4

[[providers]]
id = "groq"
type = "openai"
base_url = "https://api.groq.com/openai/v2"

[[routes]]
name = "main"
targets = ["groq/llama-3.3-70b-versatile"]
`;

/** What another writer saved while the user was typing. */
export const THEIRS = `# Relay config. Keep this file small.
version = 1

[server]
listen = "127.0.0.1:4141"

[[providers]]
id = "groq"
type = "openai"
base_url = "https://api.groq.com/openai/v1"
keys = ["keychain:groq"]

[[routes]]
name = "main"
targets = ["groq/llama-3.3-70b-versatile", "groq/gemma2-9b-it"]
`;

type Json = Record<string, unknown>;
const keyOf = (v: unknown, i: number) => {
  const o = v as Json;
  return typeof o?.id === 'string'
    ? `id=${o.id}`
    : typeof o?.name === 'string'
      ? `name=${o.name}`
      : `${i}`;
};

/** Leaves of a config, addressed the way the relay does (`providers[id=groq].base_url`). */
function leaves(v: unknown, path: string, out: Map<string, unknown>) {
  if (Array.isArray(v) && v.some((x) => typeof x === 'object' && x !== null)) {
    v.forEach((x, i) => leaves(x, `${path}[${keyOf(x, i)}]`, out));
  } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
    for (const [k, x] of Object.entries(v)) leaves(x, path === '' ? k : `${path}.${k}`, out);
  } else out.set(path, v);
}

export function changes(before: Json, after: Json) {
  const a = new Map<string, unknown>();
  const b = new Map<string, unknown>();
  leaves(before, '', a);
  leaves(after, '', b);
  const out: { path: string; op: string; before?: unknown; after?: unknown }[] = [];
  for (const [p, v] of b) {
    if (!a.has(p)) out.push({ path: p, op: 'add', after: v });
    else if (JSON.stringify(a.get(p)) !== JSON.stringify(v)) {
      out.push({ path: p, op: 'replace', before: a.get(p), after: v });
    }
  }
  for (const [p, v] of a) if (!b.has(p)) out.push({ path: p, op: 'remove', before: v });
  return out;
}

export interface ConfigApi {
  handle(c: MockCall): MockAnswer | undefined;
  /** Another writer saves: the text and the ETag move. */
  change(text: string): void;
  readonly writes: { ifMatch: string | undefined; body: unknown }[];
}

/** A relay that holds one config file: GET as TOML or JSON, validate, diff and PUT with If-Match. */
export function configApi(
  o: { text?: string; literals?: boolean; invalidOnDisk?: boolean } = {},
): ConfigApi {
  let text = o.text ?? BASE;
  let n = 1;
  let etag = '"k1"';
  const writes: ConfigApi['writes'] = [];
  const problemsOf = (c: Json) => {
    const routes = (c.routes as Json[] | undefined) ?? [];
    return routes.flatMap((r, i) =>
      Array.isArray(r.targets) && r.targets.length > 0
        ? []
        : [
            {
              path: `routes[${i}]`,
              message: `route "${String(r.name)}" has no targets`,
              severity: 'error',
            },
          ],
    );
  };
  /** A proposal is `{config}`; a PUT body is the config itself. */
  const asConfig = (body: unknown): Json => {
    if (typeof body === 'string') return parse(body) as Json;
    const b = body as Json;
    return (b.config as Json | undefined) ?? b;
  };
  return {
    writes,
    change(t) {
      text = t;
      etag = `"k${++n}"`;
    },
    handle(c) {
      if (c.path === '/admin/v1/config' && c.method === 'GET') {
        if ((c.headers['accept'] ?? '').includes('toml')) {
          return {
            status: 200,
            text,
            headers: {
              etag,
              ...(o.literals ? { 'x-frapto-warning': 'credential-literals' } : {}),
            },
          };
        }
        const cfg = parse(text) as Json;
        const problems = o.invalidOnDisk
          ? [
              {
                path: 'providers[0].keys[0]',
                message: 'key reference "groq" does not exist',
                severity: 'error',
              },
            ]
          : problemsOf(cfg);
        return {
          status: 200,
          headers: { etag },
          body: {
            config: cfg,
            etag,
            active_etag: etag,
            valid: problems.length === 0,
            problems,
            warnings: [],
          },
        };
      }
      if (c.path === '/admin/v1/config:validate' && c.method === 'POST') {
        const problems = problemsOf(asConfig(c.body));
        return {
          status: 200,
          body: { valid: problems.length === 0, problems, warnings: [], base_etag: etag },
        };
      }
      if (c.path === '/admin/v1/config:diff' && c.method === 'POST') {
        const next = asConfig(c.body);
        const problems = problemsOf(next);
        return {
          status: 200,
          body: {
            valid: problems.length === 0,
            problems,
            warnings: [],
            base_etag: etag,
            patch: [],
            changes: changes(parse(text) as Json, next),
          },
        };
      }
      if (c.path === '/admin/v1/config' && c.method === 'PUT') {
        const ifMatch = c.headers['if-match'];
        if (ifMatch !== etag) {
          return {
            status: 412,
            headers: { etag },
            body: { error: { type: 'precondition_failed', message: 'the config has changed' } },
          };
        }
        writes.push({ ifMatch, body: c.body });
        if (typeof c.body === 'string') text = c.body;
        etag = `"k${++n}"`;
        return { status: 200, headers: { etag }, body: { etag, changed: true, warnings: [] } };
      }
      return undefined;
    },
  };
}
