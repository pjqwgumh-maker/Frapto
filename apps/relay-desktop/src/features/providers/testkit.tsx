// SPDX-License-Identifier: Apache-2.0
import { Secret, type AdminClient, type Schemas } from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import type { ConnState } from '../../app/connection/state';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';
import { mkKey, okProbe, type Key } from '../keys/testkit';

export { apiError, mkKey, okProbe, problem, type Key, type Probe } from '../keys/testkit';
export type ProviderView = Schemas['ProviderView'];

export function mkProvider(id: string, over: Partial<ProviderView> = {}): ProviderView {
  return {
    id,
    type: 'openai-compat',
    base_url: 'https://api.example.com/v1',
    category: 'chat',
    keys: ['keychain:groq-main'],
    effective: { category: 'chat', base_url: 'https://api.example.com/v1' },
    ...over,
  };
}

export const res = (p: ProviderView, etag = '"e2"') => ({ provider: p, etag, warnings: [] });

const online: ConnState = {
  kind: 'online',
  info: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
  stream: { state: 'open' },
};

type Fn = ReturnType<typeof vi.fn>;
export interface ProvidersHarness {
  qc: QueryClient;
  client: Record<
    | 'listProviders'
    | 'getProvider'
    | 'createProvider'
    | 'putProvider'
    | 'deleteProvider'
    | 'testProvider'
    | 'listKeys'
    | 'healthDeep'
    | 'createKey'
    | 'testKey',
    Fn
  >;
}

export const defaultKeys = (): Key[] => [
  mkKey('groq-main'),
  mkKey('gemini-free-1', { providers: [] }),
  mkKey('old-key', { disabled: true }),
];

export function renderProviders(
  ui: ReactNode,
  o: {
    providers?: ProviderView[];
    keys?: Key[];
    health?: unknown;
    state?: ConnState;
    client?: Partial<ProvidersHarness['client']>;
  } = {},
): ProvidersHarness & ReturnType<typeof render> {
  const client = {
    listProviders: vi.fn(async () => ({ providers: o.providers ?? [], etag: '"e1"' })),
    getProvider: vi.fn(async (id: string) => res(mkProvider(id))),
    createProvider: vi.fn(async (r: Schemas['ProviderRequest']) =>
      res(
        mkProvider(r.id ?? 'x', { ...r, effective: { category: 'chat', base_url: 'x' } } as never),
      ),
    ),
    putProvider: vi.fn(async (id: string, r: Schemas['ProviderRequest']) =>
      res(mkProvider(id, { ...r } as never), '"e3"'),
    ),
    deleteProvider: vi.fn(async () => undefined),
    testProvider: vi.fn(async () => okProbe),
    listKeys: vi.fn(async () => ({ keys: o.keys ?? defaultKeys() })),
    healthDeep: vi.fn(async () => o.health ?? { providers: [], routes: [] }),
    createKey: vi.fn(),
    testKey: vi.fn(async () => okProbe),
    ...o.client,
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
  // A data router: the screen guards leaving with a blocker, which needs one.
  const router = createMemoryRouter([{ path: '*', element: ui }]);
  const tree = (state: ConnState) => (
    <QueryClientProvider client={qc}>
      <ConnectionContext.Provider value={mk(state)}>
        <RouterProvider router={router} />
      </ConnectionContext.Provider>
    </QueryClientProvider>
  );
  const view = render(tree(o.state ?? online));
  return Object.assign(view, { qc, client });
}
