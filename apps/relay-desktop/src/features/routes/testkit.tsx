// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, Secret, type AdminClient, type Schemas } from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { vi } from 'vitest';
import type { ConnState } from '../../app/connection/state';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';

export type RouteT = Schemas['Route'];
export type TargetHealth = Schemas['TargetHealth'];
export type Problem = Schemas['Problem'];

export const mkRoute = (name: string, models: string[], over: Partial<RouteT> = {}): RouteT => ({
  name,
  category: 'chat',
  strategy: 'priority',
  targets: models.map((model) => ({ model })),
  ...over,
});

export const th = (target: string, over: Partial<TargetHealth> = {}): TargetHealth => ({
  target,
  breaker: 'closed',
  breaker_failures: 0,
  keys_available: 1,
  keys_total: 1,
  ...over,
});

export const mkHealth = (routes: RouteT[], over: Record<string, Partial<TargetHealth>> = {}) =>
  routes.map((r) => ({
    name: r.name,
    category: r.category ?? 'chat',
    targets: r.targets.map((t) => th(t.model ?? t.provider ?? '', over[t.model ?? ''] ?? {})),
  }));

/** n targets named p1/m1 ... pn/mn */
export const many = (n: number): string[] => Array.from({ length: n }, (_v, i) => `p${i}/m${i}`);

const online: ConnState = {
  kind: 'online',
  info: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
  stream: { state: 'open' },
};

type Fn = ReturnType<typeof vi.fn>;

/** What the fake relay holds. `etag` moves with every accepted write, like the real config's. */
export interface FakeServer {
  routes: RouteT[];
  etag: string;
  /** Writes the relay accepted, in order. */
  writes: { name: string; route: RouteT; ifMatch: string }[];
  /** Change the config behind the screen's back, as another window would. */
  change(routes: RouteT[]): void;
}

export interface RoutesHarness {
  qc: QueryClient;
  server: FakeServer;
  path(): string;
  client: Record<
    | 'listRoutes'
    | 'healthDeep'
    | 'getConfig'
    | 'getRoute'
    | 'putRoute'
    | 'createRoute'
    | 'deleteRoute'
    | 'listProviders'
    | 'listModels'
    | 'simulateRoute',
    Fn
  >;
  rerenderState(s: ConnState): void;
}

export const apiError = (
  status: number,
  type: string,
  extra: Partial<ConstructorParameters<typeof AdminApiError>[0]> = {},
) => new AdminApiError({ status, type, message: `${type} message`, ...extra });

export function renderRoutes(
  ui: ReactNode,
  o: {
    routes?: RouteT[] | null;
    /** The list read fails with this. */
    listError?: unknown;
    health?: unknown;
    warnings?: Problem[];
    configEtag?: string;
    state?: ConnState;
    at?: string;
    providers?: Schemas['ProviderView'][];
    models?: { provider: string; model: string }[];
    /** What `simulateRoute(model)` answers (or throws). Absent: a relay that knows no route. */
    simulate?: (
      model: string,
    ) => Schemas['SimulateResponse'] | Promise<Schemas['SimulateResponse']>;
  } = {},
): RoutesHarness & ReturnType<typeof render> {
  let n = 1;
  const server: FakeServer = {
    routes: structuredClone(o.routes ?? []),
    etag: '"c1"',
    writes: [],
    change(routes) {
      server.routes = structuredClone(routes);
      server.etag = `"c${++n}"`;
    },
  };
  const find = (name: string) => server.routes.find((r) => r.name === name);
  const gone = () => apiError(404, 'not_found');
  const client = {
    listRoutes: vi.fn(async () => {
      if (o.listError) throw o.listError;
      if (o.routes === null) throw new Error('boom');
      return { routes: structuredClone(server.routes), etag: server.etag };
    }),
    getRoute: vi.fn(async (name: string) => {
      const r = find(name);
      if (!r) throw gone();
      return { route: structuredClone(r), etag: server.etag, warnings: [] };
    }),
    putRoute: vi.fn(async (name: string, route: RouteT, ifMatch: string) => {
      if (!find(name)) throw gone();
      if (ifMatch !== server.etag) throw apiError(412, 'precondition_failed');
      server.writes.push({ name, route: structuredClone(route), ifMatch });
      server.routes = server.routes.map((r) => (r.name === name ? structuredClone(route) : r));
      server.etag = `"c${++n}"`;
      return { route, etag: server.etag, warnings: [] };
    }),
    createRoute: vi.fn(async (route: RouteT) => {
      if (find(route.name)) throw apiError(409, 'already_exists');
      server.routes = [...server.routes, structuredClone(route)];
      server.etag = `"c${++n}"`;
      return { route, etag: server.etag, warnings: [] };
    }),
    deleteRoute: vi.fn(async (name: string, ifMatch?: string) => {
      if (!find(name)) throw gone();
      if (ifMatch !== undefined && ifMatch !== server.etag)
        throw apiError(412, 'precondition_failed');
      server.routes = server.routes.filter((r) => r.name !== name);
      server.etag = `"c${++n}"`;
    }),
    healthDeep: vi.fn(async () => o.health ?? { providers: [], routes: mkHealth(server.routes) }),
    getConfig: vi.fn(async () => ({
      config: null,
      etag: o.configEtag ?? server.etag,
      activeEtag: o.configEtag ?? server.etag,
      valid: true,
      problems: [],
      warnings: o.warnings ?? [],
    })),
    listProviders: vi.fn(async () => ({ providers: o.providers ?? [], etag: server.etag })),
    simulateRoute: vi.fn(async (model: string) => {
      if (o.simulate) return o.simulate(model);
      throw gone();
    }),
    listModels: vi.fn(async () => ({
      models: (o.models ?? []).map((m) => ({ ...m, synced_at: 'x', known: true })),
    })),
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mk = (state: ConnState): ConnectionApi => ({
    state,
    client: client as unknown as AdminClient,
    kind: 'manual',
    retry: vi.fn(),
    connectManually: vi.fn(() => ({ ok: true as const })),
    subscribe: () => () => undefined,
  });
  const router = createMemoryRouter(
    [
      { path: '/routes', element: ui },
      { path: '/routes/:name', element: ui },
      { path: '/settings', element: null },
      { path: '/providers', element: null },
    ],
    { initialEntries: [o.at ?? '/routes'] },
  );
  const tree = (state: ConnState) => (
    <QueryClientProvider client={qc}>
      <ConnectionContext.Provider value={mk(state)}>
        <RouterProvider router={router} />
      </ConnectionContext.Provider>
    </QueryClientProvider>
  );
  const view = render(tree(o.state ?? online));
  return Object.assign(view, {
    qc,
    server,
    client,
    path: () => router.state.location.pathname,
    rerenderState: (s: ConnState) => view.rerender(tree(s)),
  });
}

/**
 * jsdom has no layout. Sockets get a box by their position in the document:
 * inlets in a left column, jacks in a right one, 50px apart.
 */
export function stubLayout(): () => void {
  const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element,
  ) {
    const at = (left: number, top: number, w = 14, h = 14) =>
      ({
        left,
        top,
        width: w,
        height: h,
        right: left + w,
        bottom: top + h,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    // Editable targets: one 56px row each, in document order, so a drag has something to hit.
    const sid = this.getAttribute('data-sid');
    if (sid !== null) {
      const rows = [...document.querySelectorAll('[data-sid]')];
      return at(520, 20 + rows.indexOf(this) * 60, 300, 48);
    }
    const inlet = this.getAttribute('data-inlet-socket');
    const jack = this.getAttribute('data-jack-socket');
    const all = (attr: string) => [...document.querySelectorAll(`[${attr}]`)];
    if (inlet !== null) return at(200, 20 + all('data-inlet-socket').indexOf(this) * 50);
    if (jack !== null) return at(500, 20 + all('data-jack-socket').indexOf(this) * 50);
    return at(0, 0, 800, 600);
  });
  return () => spy.mockRestore();
}
