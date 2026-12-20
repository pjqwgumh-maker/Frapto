// SPDX-License-Identifier: Apache-2.0
import type { MockCall, MockData } from './mockRelay';

export const SECRET = 'sk-e2e-SECRET-value-4d9b2a71c8e0';

type Use = { provider: string; state: string; last_error_class?: string };
export interface KeyRecord {
  id: string;
  ref: string;
  name: string;
  scheme: 'keychain' | 'env' | 'file';
  backend?: 'keychain' | 'file';
  masked?: string;
  available: boolean;
  disabled: boolean;
  orphan: boolean;
  providers: Use[];
}

const rec = (name: string, over: Partial<KeyRecord> = {}): KeyRecord => ({
  id: `key_${name.replace(/\W/g, '').toLowerCase().padEnd(16, '0').slice(0, 16)}`,
  ref: `keychain:${name}`,
  name,
  scheme: 'keychain',
  backend: 'keychain',
  masked: '…a91f',
  available: true,
  disabled: false,
  orphan: false,
  providers: [{ provider: 'groq', state: 'ok' }],
  ...over,
});

/** Nine keys that cover every state the list can show. */
export const mixedKeys = (): KeyRecord[] => [
  rec('groq-main'),
  rec('gemini-free-1', {
    masked: '…77c2',
    providers: [
      { provider: 'gemini', state: 'cooling', last_error_class: 'rate_limited' },
      { provider: 'gemini-eu', state: 'ok' },
    ],
  }),
  rec('openai-old', { masked: '…03de', providers: [{ provider: 'openai', state: 'invalid' }] }),
  rec('backup-key', {
    disabled: true,
    masked: '****',
    providers: [{ provider: 'groq', state: 'ok' }],
  }),
  rec('spare-key', { orphan: true, providers: [], masked: '…5b10' }),
  rec('fallback-file', { backend: 'file', masked: '…e0c4' }),
  rec('GROQ_API_KEY', { ref: 'env:GROQ_API_KEY', scheme: 'env' }),
  rec('token.txt', {
    ref: 'file:token.txt',
    scheme: 'file',
    available: false,
    masked: undefined as never,
  }),
  rec('very-long-key-name-for-the-production-team-in-the-eu-west-region-2026', {
    providers: [
      { provider: 'a-provider-with-a-long-identifier-for-checking-wrapping', state: 'ok' },
      { provider: 'groq', state: 'ok' },
    ],
  }),
];

export interface KeysStore {
  keys: KeyRecord[];
  calls: MockCall[];
  /** Behaviour of the next POST /keys, by name. */
  data: MockData;
}

/** An in-memory Admin API for keys. `probe` is what `:test` answers. */
export function keysApi(initial: KeyRecord[], o: { probe?: unknown } = {}): KeysStore {
  const store: KeysStore = {
    keys: [...initial].map((k) => JSON.parse(JSON.stringify(k)) as KeyRecord),
    calls: [],
    data: {},
  };
  store.data.handle = (c) => {
    store.calls.push(c);
    const m = /^\/admin\/v1\/keys(?:\/([^:/]+))?(?::(test|enable|disable))?$/.exec(c.path);
    if (!m) return undefined;
    const [, id, verb] = m;
    if (!id && c.method === 'GET') return { status: 200, body: { keys: store.keys } };
    if (!id && c.method === 'POST') {
      const b = c.body as { name: string; value: string; replace?: boolean };
      if (b.name === 'bad')
        return {
          status: 400,
          body: {
            error: {
              type: 'invalid_request',
              message: 'the value looks like a placeholder, not a key',
            },
          },
        };
      if (b.name === 'slow')
        return {
          status: 504,
          body: {
            error: { type: 'keychain_timeout', message: 'the keychain did not answer in time' },
          },
        };
      const old = store.keys.find((k) => k.name === b.name);
      if (old && !b.replace)
        return {
          status: 409,
          body: {
            error: {
              type: 'already_exists',
              message: 'a key with that name is already stored; send replace:true to overwrite it',
            },
          },
        };
      const k = rec(b.name, { masked: `…${b.value.slice(-4)}`, orphan: true, providers: [] });
      store.keys = [...store.keys.filter((x) => x.name !== b.name), k];
      return { status: old ? 200 : 201, body: k };
    }
    const k = store.keys.find((x) => x.id === id);
    if (!k) return { status: 404, body: { error: { type: 'not_found', message: 'no such key' } } };
    if (verb === 'test')
      return {
        status: 200,
        body: o.probe ?? {
          ok: true,
          kind: 'list_models',
          models: 24,
          latency_ms: 310,
          keys: [{ ref: k.ref, name: k.name, ok: true }],
        },
      };
    if (verb === 'enable' || verb === 'disable') {
      k.disabled = verb === 'disable';
      return { status: 200, body: k };
    }
    if (c.method === 'DELETE') {
      if (k.providers.length > 0)
        return {
          status: 409,
          body: {
            error: {
              type: 'in_use',
              message: 'the key is used by providers',
              providers: k.providers.map((u) => u.provider),
            },
          },
        };
      store.keys = store.keys.filter((x) => x !== k);
      return { status: 204 };
    }
    return undefined;
  };
  return store;
}
