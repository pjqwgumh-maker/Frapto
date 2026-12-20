// SPDX-License-Identifier: Apache-2.0
import { healthDeep } from './mockRelay';
import type { MockCall, MockData } from './mockRelay';

export interface ProviderRecord {
  id: string;
  type: string;
  base_url?: string;
  category: string;
  keys?: string[];
  headers?: Record<string, string>;
  effective: { category: string; base_url: string };
}

const rec = (
  id: string,
  type: string,
  category: string,
  base_url: string | undefined,
  keys: string[],
): ProviderRecord => ({
  id,
  type,
  category,
  ...(base_url ? { base_url } : {}),
  keys,
  effective: { category, base_url: base_url ?? `https://default.${type}.example` },
});

/** Twelve providers across the four groups, with long names and several keys. */
export const manyProviders = (): ProviderRecord[] => [
  rec('groq', 'openai-compat', 'chat', 'https://api.groq.com/openai/v1', ['keychain:groq-main']),
  rec('gemini', 'gemini', 'chat', undefined, ['keychain:gemini-free-1', 'keychain:backup-key']),
  rec('claude', 'anthropic', 'chat', undefined, ['env:GROQ_API_KEY']),
  rec(
    'a-provider-with-a-long-identifier-for-checking-wrapping',
    'openai-compat',
    'chat',
    'https://very-long-hostname.example.internal.corp.example.com/openai/compatible/v1/chat',
    [
      'keychain:very-long-key-name-for-the-production-team-in-the-eu-west-region-2026',
      'keychain:openai-old',
      'keychain:spare-key',
    ],
  ),
  rec('local', 'openai-compat', 'chat', 'http://127.0.0.1:11434/v1', []),
  rec('tavily', 'tavily', 'search', undefined, ['env:TAVILY_API_KEY']),
  rec('brave', 'brave', 'search', undefined, ['env:BRAVE_API_KEY']),
  rec('serper', 'serper', 'search', undefined, ['keychain:groq-main']),
  rec('dalle', 'openai-image', 'image', undefined, ['keychain:openai-old']),
  rec('stability', 'stability', 'image', undefined, ['keychain:groq-main']),
  rec('luma', 'luma', 'video', undefined, ['keychain:groq-main']),
  rec('veo', 'veo', 'video', undefined, ['keychain:groq-main']),
];

export interface ProvidersStore {
  providers: ProviderRecord[];
  etag: number;
  calls: MockCall[];
  /** The next PUT answers 412 after this edit lands on the server. */
  conflictWith?: Partial<ProviderRecord>;
  probes: Record<string, unknown>;
  data: MockData;
}

export const probeOk = {
  ok: true,
  kind: 'list_models',
  models: 24,
  latency_ms: 310,
  keys: [{ ok: true, name: 'groq-main', ref: 'keychain:groq-main' }],
};
export const probeFail = (cls: string) => ({
  ok: false,
  kind: 'list_models',
  models: 0,
  latency_ms: 95,
  class: cls,
  keys: [{ ok: false, class: cls, name: 'groq-main', ref: 'keychain:groq-main' }],
});

export function providersApi(
  initial: ProviderRecord[],
  chain?: (c: MockCall) => ReturnType<NonNullable<MockData['handle']>>,
): ProvidersStore {
  const s: ProvidersStore = {
    providers: initial.map((p) => JSON.parse(JSON.stringify(p)) as ProviderRecord),
    etag: 1,
    calls: [],
    probes: {},
    data: {},
  };
  const tag = () => `"e${s.etag}"`;
  s.data.health = {
    ...healthDeep,
    providers: s.providers.map((p, i) => ({
      id: p.id,
      type: p.type,
      category: p.category,
      status: i % 5 === 1 ? 'degraded' : i % 7 === 4 ? 'down' : 'ok',
      keys: [],
    })),
  };
  s.data.handle = (c) => {
    s.calls.push(c);
    const m = /^\/admin\/v1\/providers(?:\/([^:/]+))?(?::(test))?$/.exec(c.path);
    if (!m) return chain?.(c);
    const [, id, verb] = m;
    if (!id && c.method === 'GET')
      return { status: 200, body: { providers: s.providers, etag: tag() } };
    if (!id && c.method === 'POST') {
      const b = c.body as ProviderRecord;
      if (s.providers.some((p) => p.id === b.id))
        return { status: 409, body: { error: { type: 'already_exists', message: 'exists' } } };
      if (b.base_url && !/^https?:\/\//.test(b.base_url))
        return {
          status: 422,
          body: {
            error: {
              type: 'invalid_config',
              message: 'the provider is not valid',
              problems: [{ path: 'base_url', message: 'must be an http or https address' }],
            },
          },
        };
      const p = rec(b.id, b.type, 'chat', b.base_url, b.keys ?? []);
      s.providers.push(p);
      s.etag++;
      return { status: 201, body: { provider: p, etag: tag(), warnings: [] } };
    }
    const p = s.providers.find((x) => x.id === id);
    if (!p)
      return { status: 404, body: { error: { type: 'not_found', message: 'no such provider' } } };
    if (verb === 'test') return { status: 200, body: s.probes[p.id] ?? probeOk };
    if (c.method === 'GET')
      return { status: 200, body: { provider: p, etag: tag(), warnings: [] } };
    if (c.method === 'PUT') {
      if (s.conflictWith) {
        Object.assign(p, s.conflictWith);
        delete s.conflictWith;
        s.etag++;
        return {
          status: 412,
          body: { error: { type: 'precondition_failed', message: 'the config changed' } },
        };
      }
      const b = c.body as ProviderRecord;
      Object.assign(p, { base_url: b.base_url, keys: b.keys ?? [] });
      s.etag++;
      return { status: 200, body: { provider: p, etag: tag(), warnings: [] } };
    }
    if (c.method === 'DELETE') {
      if (p.id === 'groq')
        return {
          status: 409,
          body: {
            error: {
              type: 'in_use',
              message: 'the provider is used by routes or aliases; change them first',
              routes: ['fast', 'long-route-name-for-the-eu-team'],
              aliases: ['smart'],
            },
          },
        };
      s.providers = s.providers.filter((x) => x !== p);
      s.etag++;
      return { status: 204 };
    }
    return undefined;
  };
  return s;
}
