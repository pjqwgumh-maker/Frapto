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
