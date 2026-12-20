// SPDX-License-Identifier: Apache-2.0
import { healthDeep } from './mockRelay';
import type { MockData } from './mockRelay';

interface Target {
  model?: string;
  provider?: string;
  max_daily_usd?: number;
}
export interface RouteRecord {
  name: string;
  category: string;
  strategy: 'priority';
  targets: Target[];
}
export interface Problem {
  path: string;
  message: string;
  severity: 'warning';
}

const route = (name: string, models: string[], category = 'chat'): RouteRecord => ({
  name,
  category,
  strategy: 'priority',
  targets: models.map((model) => ({ model })),
});

export const LONG_MODEL =
  'a-provider-with-a-long-identifier-for-checking-wrapping/an-extremely-long-model-name-v2-2026-12-preview';

/** Three routes, eight distinct targets, shared ones crossing, one of each state. */
export const threeRoutes = (): RouteRecord[] => [
  route('main', [
    'groq/llama-3.3-70b-versatile',
    'gemini/gemini-2.0-flash',
    'claude/claude-haiku-4',
    'local/qwen2.5-coder',
  ]),
  route('fast', [
    'groq/llama-3.1-8b-instant',
    'groq/llama-3.3-70b-versatile',
    'groq/gemma2-9b-it',
    'local/qwen2.5-coder',
  ]),
  {
    ...route('long-route-name-for-the-eu-team-and-more', [LONG_MODEL, 'gemini/gemini-2.0-flash']),
    targets: [
      { model: LONG_MODEL, max_daily_usd: 2 },
      { model: 'gemini/gemini-2.0-flash' },
      { model: 'mistral/mistral-small-latest', max_daily_usd: 5 },
    ],
  },
];

export const threeWarnings = (): Problem[] => [
  {
    path: 'routes[2].targets[0].max_daily_usd',
    message: 'max_daily_usd is not enforced for chat routes yet.',
    severity: 'warning',
  },
  {
    path: 'routes[2].targets[2].max_daily_usd',
    message: 'max_daily_usd is not enforced for chat routes yet.',
    severity: 'warning',
  },
];

/** 6 routes; one with 30 targets. */
export const bigRoutes = (): RouteRecord[] => [
  route(
    'everything',
    Array.from({ length: 30 }, (_v, i) => `provider-${i % 7}/model-number-${i}`),
  ),
  route('main', ['provider-0/model-number-0', 'provider-3/model-number-3']),
  route('fast', ['provider-1/model-number-1', 'provider-0/model-number-0']),
  route('cheap', ['provider-5/model-number-5', 'provider-6/model-number-27']),
  route('web-search', ['tavily', 'brave'], 'search'),
  route('日本語のとても長いルート名前のテスト', ['provider-2/日本語のモデル名-v2']),
];

const targetHealth = (target: string, i: number) => {
  const k = i % 11;
  return {
    target,
    breaker: k === 3 ? 'open' : k === 7 ? 'half_open' : 'closed',
    breaker_failures: k === 3 ? 5 : 0,
    ...(k === 3 ? { open_until: '2026-12-20T10:03:00Z' } : {}),
    keys_available: k === 5 ? 0 : k === 9 ? 0 : 1,
    keys_total: k === 9 ? 0 : 2,
  };
};

export const healthFor = (routes: RouteRecord[], hand: Record<string, unknown> = {}) => ({
  ...healthDeep,
  routes: routes.map((r) => ({
    name: r.name,
    category: r.category,
    targets: r.targets.map((t, i) => {
      const id = t.model ?? t.provider ?? '';
      return hand[id] ?? targetHealth(id, i);
    }),
  })),
});

/** The hand-set states of `threeRoutes`: one resting, one without a usable key, one with no key. */
export const threeHealth = () => ({
  ...healthFor(threeRoutes(), {
    'groq/llama-3.3-70b-versatile': {
      target: 'groq/llama-3.3-70b-versatile',
      breaker: 'closed',
      breaker_failures: 0,
      keys_available: 1,
      keys_total: 1,
    },
    'gemini/gemini-2.0-flash': {
      target: 'gemini/gemini-2.0-flash',
      breaker: 'open',
      breaker_failures: 5,
      open_until: '2026-12-20T10:03:00Z',
      keys_available: 1,
      keys_total: 2,
    },
    'claude/claude-haiku-4': {
      target: 'claude/claude-haiku-4',
      breaker: 'closed',
      breaker_failures: 0,
      keys_available: 0,
      keys_total: 1,
    },
    'local/qwen2.5-coder': {
      target: 'local/qwen2.5-coder',
      breaker: 'closed',
      breaker_failures: 0,
      keys_available: 0,
      keys_total: 0,
    },
    'groq/llama-3.1-8b-instant': {
      target: 'groq/llama-3.1-8b-instant',
      breaker: 'closed',
      breaker_failures: 0,
      keys_available: 1,
      keys_total: 1,
    },
    'groq/gemma2-9b-it': {
      target: 'groq/gemma2-9b-it',
      breaker: 'closed',
      breaker_failures: 0,
      keys_available: 1,
      keys_total: 1,
    },
    [LONG_MODEL]: {
      target: LONG_MODEL,
      breaker: 'half_open',
      breaker_failures: 2,
      keys_available: 1,
      keys_total: 1,
    },
    'mistral/mistral-small-latest': {
      target: 'mistral/mistral-small-latest',
      breaker: 'closed',
      breaker_failures: 0,
      keys_available: 2,
      keys_total: 3,
    },
  }),
  providers: [
    {
      id: 'claude',
      type: 'anthropic',
      category: 'chat',
      status: 'down',
      keys: [
        {
          id: 'k1',
          name: 'claude-main',
          scheme: 'keychain',
          state: 'disabled',
          failures: 0,
          disabled: true,
        },
      ],
    },
  ],
});

export function routesApi(
  routes: RouteRecord[],
  warnings: Problem[] = [],
): NonNullable<MockData['handle']> {
  return (c) => {
    if (c.method === 'GET' && c.path === '/admin/v1/routes') {
      return { status: 200, body: { routes, etag: '"r1"' } };
    }
    if (c.method === 'GET' && c.path === '/admin/v1/config') {
      return {
        status: 200,
        body: {
          config: {},
          etag: '"c1"',
          active_etag: '"c1"',
          valid: true,
          problems: [],
          warnings,
        },
      };
    }
    return undefined;
  };
}

export interface EditableRoutes {
  handle: NonNullable<MockData['handle']>;
  /** What another window did: replaces the routes and moves the ETag. */
  change(routes: RouteRecord[]): void;
  routes(): RouteRecord[];
  /** Accepted writes, in order, with the If-Match each carried. */
  writes: { method: string; path: string; ifMatch: string | undefined; body: unknown }[];
  /** Answer the next PUT with this instead of handling it. */
  failNextPut(status: number, body: unknown): void;
}

export const editProviders = () => [
  {
    id: 'groq',
    type: 'openai-compat',
    category: 'chat',
    keys: ['keychain:groq-main'],
    effective: { category: 'chat' },
  },
  {
    id: 'gemini',
    type: 'gemini',
    category: 'chat',
    keys: [],
    effective: { category: 'chat' },
  },
  { id: 'tavily', type: 'tavily', category: 'search', keys: [], effective: { category: 'search' } },
];

/** A relay that keeps its routes and ETag: writes need the current If-Match, like the real one. */
export function routesEditApi(initial: RouteRecord[], warnings: Problem[] = []): EditableRoutes {
  let routes = structuredClone(initial);
  let n = 1;
  let etag = '"c1"';
  let fail: { status: number; body: unknown } | null = null;
  const writes: EditableRoutes['writes'] = [];
  const bump = () => (etag = `"c${++n}"`);
  const handle: EditableRoutes['handle'] = (c) => {
    const m = /^\/admin\/v1\/routes(?:\/([^/:]+))?$/.exec(c.path);
    if (c.method === 'GET' && c.path === '/admin/v1/routes') {
      return { status: 200, body: { routes, etag } };
    }
    if (c.method === 'GET' && c.path === '/admin/v1/config') {
      return {
        status: 200,
        body: { config: {}, etag, active_etag: etag, valid: true, problems: [], warnings },
      };
    }
    if (c.method === 'GET' && c.path === '/admin/v1/providers') {
      return { status: 200, body: { providers: editProviders(), etag } };
    }
    if (c.method === 'GET' && c.path === '/admin/v1/models') {
      return {
        status: 200,
        body: {
          models: [
            { provider: 'groq', model: 'llama-3.3-70b-versatile', synced_at: 'x', known: true },
            { provider: 'groq', model: 'gemma2-9b-it', synced_at: 'x', known: true },
          ],
        },
      };
    }
    const name = m?.[1] ? decodeURIComponent(m[1]) : undefined;
    const at = routes.findIndex((r) => r.name === name);
    if (c.method === 'GET' && name) {
      return at < 0
        ? { status: 404, body: { error: { type: 'not_found', message: 'no such route' } } }
        : { status: 200, body: { route: routes[at], etag, warnings: [] } };
    }
    const ifMatch = c.headers['if-match'];
    const record = () =>
      writes.push({ method: c.method, path: c.path, ifMatch, body: structuredClone(c.body) });
    if (c.method === 'PUT' && name) {
      if (fail) {
        const f = fail;
        fail = null;
        return f;
      }
      if (at < 0) return { status: 404, body: { error: { type: 'not_found', message: 'gone' } } };
      if (ifMatch !== etag) {
        return {
          status: 412,
          body: { error: { type: 'precondition_failed', message: 'the config has changed' } },
        };
      }
      record();
      routes[at] = c.body as RouteRecord;
      bump();
      return { status: 200, body: { route: routes[at], etag, warnings: [] } };
    }
    if (c.method === 'POST' && c.path === '/admin/v1/routes') {
      const r = c.body as RouteRecord;
      if (routes.some((x) => x.name === r.name)) {
        return { status: 409, body: { error: { type: 'already_exists', message: 'exists' } } };
      }
      record();
      routes = [...routes, r];
      bump();
      return { status: 201, body: { route: r, etag, warnings: [] } };
    }
    if (c.method === 'DELETE' && name) {
      if (at < 0) return { status: 404, body: { error: { type: 'not_found', message: 'gone' } } };
      if (ifMatch !== undefined && ifMatch !== etag) {
        return { status: 412, body: { error: { type: 'precondition_failed', message: 'moved' } } };
      }
      if (name === 'fast') {
        return {
          status: 409,
          body: {
            error: {
              type: 'in_use',
              message: 'the route is still referenced by defaults or aliases; change them first',
              references: { defaults: ['chat'], aliases: ['gpt-4o-mini'] },
            },
          },
        };
      }
      record();
      routes = routes.filter((r) => r.name !== name);
      bump();
      return { status: 204 };
    }
    return undefined;
  };
  return {
    handle,
    change(next) {
      routes = structuredClone(next);
      bump();
    },
    routes: () => routes,
    writes,
    failNextPut(status, body) {
      fail = { status, body };
    },
  };
}
