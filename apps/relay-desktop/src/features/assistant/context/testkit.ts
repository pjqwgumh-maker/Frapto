// SPDX-License-Identifier: Apache-2.0
// Fixtures for the context pack tests. Not imported by product code.
import type { Schemas } from '@frapto/api-client';
import { createRedactor, type Redactor } from '@frapto/agent-core/browser';
import type { AssistantData } from './safe';

export const RELAY_TOKEN = 'frl_' + 'Zq3Xw9Lm'.repeat(5);
export const OTHER_SECRET = 'correct-horse-battery-9x';

export function hex(s: string): string {
  return [...new TextEncoder().encode(s)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The forms a registered secret may take on the way to the model. */
export function secretForms(s: string): string[] {
  return [s, btoa(s), hex(s)];
}

/** A redactor that knows the relay token and one more secret. */
export function makeRedactor(): Redactor {
  const r = createRedactor([]);
  r.add(RELAY_TOKEN);
  r.add(OTHER_SECRET);
  return r;
}

/** Counts up from `seed`: a deterministic stand-in for crypto randomness. */
export function counterRand(seed = 1): (n: number) => Uint8Array {
  let c = seed;
  return (n) => Uint8Array.from({ length: n }, () => c++ & 0xff);
}

/** Token shapes the redactor knows. Built from parts so no scanner sees a real one in the source. */
export const SHAPES: { name: string; value: string; re: RegExp }[] = [
  { name: 'sk', value: 'sk-' + 'abcdEFGH1234ijklMNOP5678', re: /sk-[A-Za-z0-9]{16,}/ },
  { name: 'frk', value: 'frk_' + 'Ab12'.repeat(6), re: /frk_[A-Za-z0-9_-]{20,}/ },
  { name: 'ghp', value: 'ghp_' + 'Ab12Cd34'.repeat(5), re: /ghp_[A-Za-z0-9]{30,}/ },
  { name: 'aws', value: 'AKIA' + 'ABCDEFGH12345678', re: /AKIA[0-9A-Z]{16}/ },
  {
    name: 'jwt',
    value: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'abcDEF123456ghiJKL'].join('.'),
    re: /eyJ[A-Za-z0-9_-]{8,}\.eyJ/,
  },
  { name: 'bearer', value: 'Bearer ' + 'abcdEFGH1234ijklMNOP5678', re: /Bearer\s+abcdEFGH/ },
  {
    name: 'pem',
    value:
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----',
    re: /MIIEvQIBADAN/,
  },
];

export function baseData(): AssistantData {
  const key = (id: string, name: string): Schemas['Key'] => ({
    id,
    ref: 'keychain:' + name,
    name,
    scheme: 'keychain',
    backend: 'keychain',
    masked: 'sk-…' + 'wxyz',
    available: true,
    disabled: false,
    orphan: false,
    providers: [{ provider: 'groq', state: 'ok' }],
  });
  return {
    config: {
      version: 1,
      server: { listen: '127.0.0.1:4141' },
      providers: [
        {
          id: 'groq',
          type: 'openai-compat',
          base_url: 'https://api.groq.com/openai/v1',
          keys: ['keychain:groq-main', 'env:GROQ_API_KEY'],
        },
      ],
      routes: [{ name: 'fast', targets: [{ provider: 'groq', model: 'llama-3.3-70b' }] }],
      defaults: { chat: 'fast' },
      aliases: { quick: 'groq/llama-3.3-70b' },
      policy: { ttft_timeout: '30s', breaker_failures: 5 },
    },
    routes: [
      {
        name: 'fast',
        category: 'chat',
        strategy: 'priority',
        targets: [{ provider: 'groq', model: 'llama-3.3-70b' }],
      },
    ],
    providers: [
      {
        id: 'groq',
        type: 'openai-compat',
        base_url: 'https://api.groq.com/openai/v1',
        category: 'chat',
        keys: ['keychain:groq-main', 'env:GROQ_API_KEY'],
        effective: {},
      } as unknown as Schemas['ProviderView'],
    ],
    keys: [key('k1', 'groq-main'), key('k2', 'backup')],
    health: {
      status: 'ok',
      version: '0.3.0',
      targets: { 'groq/llama-3.3-70b': 'closed' },
      keys: {
        'groq-main': { state: 'ok' },
        backup: { state: 'cooling', until: '2026-12-28T00:00:00Z' },
      },
      started_at: '2026-12-27T00:00:00Z',
      uptime_seconds: 10,
      mode: 'normal',
      config: { etag: 'e1', active_etag: 'e1', in_sync: true },
      providers: [{ id: 'groq', type: 'openai-compat', category: 'chat', status: 'ok', keys: [] }],
      routes: [{ name: 'fast', category: 'chat', targets: [] }],
      jobs: { unfinished: 0 },
      events: { subscribers: 1 },
    } as unknown as Schemas['HealthDeep'],
    logs: [
      {
        id: 'req_1',
        received_at: '2026-12-27T10:00:00Z',
        client: 'cli',
        route: 'fast',
        target: 'groq/llama-3.3-70b',
        status: 502,
        class: 'upstream_5xx',
        latency_ms: 812,
        ttft_ms: 0,
        prompt_tokens: 1,
        completion_tokens: 0,
        usage_estimated: true,
        cost_usd: 0,
        attempts: [
          {
            seq: 1,
            target: 'groq/llama-3.3-70b',
            key_name: 'groq-main',
            class: 'rate_limited',
            duration_ms: 90,
          },
          {
            seq: 2,
            target: 'groq/llama-3.3-70b',
            key_name: 'backup',
            class: 'upstream_5xx',
            duration_ms: 700,
          },
        ],
      },
    ],
    log: null,
  };
}

/** A deep copy where every string (and every key's value) is replaced by `fn(string)`. Arrays and objects only. */
export function mapStrings<T>(v: T, fn: (s: string) => string): T {
  if (typeof v === 'string') return fn(v) as T;
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, fn)) as T;
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = mapStrings(x, fn);
    return out as T;
  }
  return v;
}

export function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}
