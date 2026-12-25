// SPDX-License-Identifier: Apache-2.0
import type { Page, Route, WebSocketRoute } from '@playwright/test';

/**
 * A stand-in Admin API for the shell's own tests (states that a real relay
 * cannot be told to produce on cue: lost connection, refused token). The real
 * binary is used from Task 15 on. Nothing here is a contract: shapes follow
 * spec/admin-api.openapi.yaml for the few endpoints the shell reads.
 */
export const RELAY = 'http://127.0.0.1:4141';
export const TOKEN = 'tok-E2E-SECRET-0123456789';

export const key = (id: string, name: string, state: string) => ({
  id,
  name,
  scheme: 'keychain',
  state,
  failures: state === 'ok' ? 0 : 3,
  disabled: state === 'disabled',
});

export const healthDeep = {
  status: 'ok',
  version: '0.2.0',
  targets: {},
  keys: {},
  started_at: '2026-12-20T09:00:00Z',
  uptime_seconds: 5400,
  mode: 'daemon',
  config: { etag: '"a"', active_etag: '"a"', in_sync: true },
  providers: [
    {
      id: 'groq',
      type: 'openai',
      category: 'chat',
      status: 'ok',
      keys: [key('key_1', 'groq', 'ok')],
    },
    {
      id: 'gemini',
      type: 'gemini',
      category: 'chat',
      status: 'ok',
      keys: [key('key_2', 'gemini-free-1', 'cooling'), key('key_3', 'gemini-free-2', 'ok')],
    },
  ],
  routes: [
    {
      name: 'main',
      category: 'chat',
      targets: [
        {
          target: 'groq/llama-3.3-70b',
          breaker: 'closed',
          breaker_failures: 0,
          keys_available: 1,
          keys_total: 1,
        },
        {
          target: 'gemini/gemini-2.0-flash',
          breaker: 'open',
          breaker_failures: 5,
          keys_available: 1,
          keys_total: 2,
        },
      ],
    },
  ],
  jobs: { unfinished: 0 },
  events: { subscribers: 1 },
};

export const log = (id: string, status: number) => ({
  id,
  received_at: '2026-12-20T09:30:00Z',
  client: 'cli',
  route: 'main',
  target: 'groq/llama-3.3-70b',
  status,
  latency_ms: 420,
  ttft_ms: 120,
  prompt_tokens: 10,
  completion_tokens: 20,
  usage_estimated: false,
  cost_usd: 0,
  attempts: [],
});

export interface MockRelay {
  /** Makes REST fail with a refused connection and closes every event socket. */
  down(): Promise<void>;
  up(): void;
  /** Answers 401 to everything (a rotated token). */
  rejectToken(): void;
  emit(frame: unknown): void;
  requests: { url: string; method: string; authorized: boolean }[];
}

export interface MockCall {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

/** `text` answers a non-JSON body (raw TOML) with its own content type and headers. */
export interface MockAnswer {
  status: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

export interface MockData {
  health?: unknown;
  logs?: unknown[];
  /** Answers any other Admin API call; returning undefined falls through to 404. */
  handle?: (c: MockCall) => MockAnswer | undefined;
}

/** JSON stays parsed; anything else (raw TOML) is passed on as the string it is. */
function parseBody(raw: string, contentType: string): unknown {
  return contentType.includes('json') ? (JSON.parse(raw) as unknown) : raw;
}

export async function mockRelay(page: Page, data: MockData = {}): Promise<MockRelay> {
  let isUp = true;
  let rejecting = false;
  const sockets = new Set<WebSocketRoute>();
  const requests: MockRelay['requests'] = [];
  const cors = {
    'access-control-allow-origin': 'http://127.0.0.1:4173',
    'access-control-allow-headers': 'authorization, content-type, if-match, accept',
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    // As the real relay (server/middleware.go): ETag, Location and the X-Frapto-* chat headers, not X-Frapto-Warning.
    'access-control-expose-headers':
      'etag, location, x-frapto-request-id, x-frapto-route, x-frapto-target, x-frapto-attempts, x-frapto-fallback-reason',
  };
  const json = (route: Route, status: number, body: unknown) =>
    route.fulfill({
      status,
      headers: { ...cors, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  await page.route(`${RELAY}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (!isUp) return route.abort('connectionrefused');
    const authorized = req.headers()['authorization'] === `Bearer ${TOKEN}`;
    requests.push({ url: req.url(), method: req.method(), authorized });
    if (rejecting || !authorized) {
      return json(route, 401, {
        error: { type: 'unauthorized', message: 'missing or wrong token' },
      });
    }
    const u = new URL(req.url());
    if (u.pathname === '/admin/v1/health') {
      return json(
        route,
        200,
        u.searchParams.get('deep')
          ? (data.health ?? healthDeep)
          : { status: 'ok', version: '0.2.0' },
      );
    }
    if (u.pathname === '/admin/v1/logs') {
      let rows = (data.logs ?? [
        log('r1', 200),
        log('r2', 200),
        log('r3', 502),
        log('r4', 200),
      ]) as { route?: string; status?: number }[];
      // As the relay does: route and errors are asked of the server (limit is not honoured,
      // so a test can put thousands of rows on screen).
      const wantRoute = u.searchParams.get('route');
      if (wantRoute) rows = rows.filter((r) => r.route === wantRoute);
      if (u.searchParams.get('errors') === 'true')
        rows = rows.filter((r) => (r.status ?? 0) >= 400);
      return json(route, 200, { requests: rows });
    }
    if (data.handle) {
      const raw = req.postData();
      const answer = data.handle({
        method: req.method(),
        path: u.pathname,
        body: raw ? parseBody(raw, req.headers()['content-type'] ?? '') : undefined,
        headers: req.headers(),
      });
      if (answer) {
        if (answer.text !== undefined) {
          return route.fulfill({
            status: answer.status,
            headers: { ...cors, 'content-type': 'application/toml', ...answer.headers },
            body: answer.text,
          });
        }
        if (answer.status === 204) return route.fulfill({ status: 204, headers: cors });
        return route.fulfill({
          status: answer.status,
          headers: { ...cors, 'content-type': 'application/json', ...answer.headers },
          body: JSON.stringify(answer.body ?? {}),
        });
      }
    }
    return json(route, 404, { error: { type: 'not_found', message: 'not found' } });
  });

  await page.routeWebSocket(/127\.0\.0\.1:4141\/admin\/v1\/events/, (ws) => {
    if (!isUp || rejecting) {
      void ws.close({ code: rejecting ? 1008 : 1011 });
      return;
    }
    sockets.add(ws);
    ws.onClose(() => sockets.delete(ws));
    ws.send(
      JSON.stringify({
        seq: 1,
        type: 'hello',
        ts: '2026-12-20T09:00:00Z',
        data: { relay_version: '0.2.0', server_time: '2026-12-20T09:00:00Z' },
      }),
    );
  });

  return {
    requests,
    async down() {
      isUp = false;
      await Promise.all([...sockets].map((s) => s.close({ code: 1006 })));
    },
    up() {
      isUp = true;
    },
    rejectToken() {
      rejecting = true;
    },
    emit(frame) {
      for (const s of sockets) s.send(JSON.stringify(frame));
    },
  };
}
