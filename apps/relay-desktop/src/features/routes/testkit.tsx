// SPDX-License-Identifier: Apache-2.0
import { Secret, type AdminClient, type Schemas } from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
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

function Where({ out }: { out: { path: string } }) {
  out.path = useLocation().pathname;
  return null;
}

export interface RoutesHarness {
  qc: QueryClient;
  path(): string;
  client: Record<'listRoutes' | 'healthDeep' | 'getConfig', ReturnType<typeof vi.fn>>;
  rerenderState(s: ConnState): void;
}

export function renderRoutes(
  ui: ReactNode,
  o: {
    routes?: RouteT[] | null;
    health?: unknown;
    warnings?: Problem[];
    configEtag?: string;
    state?: ConnState;
    at?: string;
  } = {},
): RoutesHarness & ReturnType<typeof render> {
  const routes = o.routes ?? [];
  const client = {
    listRoutes: vi.fn(async () => {
      if (o.routes === null) throw new Error('boom');
      return { routes, etag: '"c1"' };
    }),
    healthDeep: vi.fn(async () => o.health ?? { providers: [], routes: mkHealth(routes) }),
    getConfig: vi.fn(async () => ({
      config: null,
      etag: o.configEtag ?? '"c1"',
      activeEtag: o.configEtag ?? '"c1"',
      valid: true,
      problems: [],
      warnings: o.warnings ?? [],
    })),
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const loc = { path: '' };
  const mk = (state: ConnState): ConnectionApi => ({
    state,
    client: client as unknown as AdminClient,
    kind: 'manual',
    retry: vi.fn(),
    connectManually: vi.fn(() => ({ ok: true as const })),
    subscribe: () => () => undefined,
  });
  const tree = (state: ConnState) => (
    <QueryClientProvider client={qc}>
      <ConnectionContext.Provider value={mk(state)}>
        <MemoryRouter initialEntries={[o.at ?? '/routes']}>
          <Where out={loc} />
          <Routes>
            <Route path="/routes" element={ui} />
            <Route path="/routes/:name" element={ui} />
            <Route path="/settings" element={null} />
          </Routes>
        </MemoryRouter>
      </ConnectionContext.Provider>
    </QueryClientProvider>
  );
  const view = render(tree(o.state ?? online));
  return Object.assign(view, {
    qc,
    client,
    path: () => loc.path,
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
    const inlet = this.getAttribute('data-inlet-socket');
    const jack = this.getAttribute('data-jack-socket');
    const all = (attr: string) => [...document.querySelectorAll(`[${attr}]`)];
    if (inlet !== null) return at(200, 20 + all('data-inlet-socket').indexOf(this) * 50);
    if (jack !== null) return at(500, 20 + all('data-jack-socket').indexOf(this) * 50);
    return at(0, 0, 800, 600);
  });
  return () => spy.mockRestore();
}
