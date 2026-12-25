// SPDX-License-Identifier: Apache-2.0
import {
  AdminApiError,
  Secret,
  type AdminClient,
  type ChatResult,
  type RelayEvent,
  type Schemas,
} from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { vi } from 'vitest';
import type { ConnState } from '../../app/connection/state';
import {
  ConnectionContext,
  type BusListener,
  type ConnectionApi,
} from '../../app/connection/useConnectionState';
import { SetupStoreProvider } from '../onboarding/setupStore';
import { EventsProvider } from '../../app/events/EventsProvider';
import { health, log } from '../dashboard/testkit';
import { mkKey } from '../keys/testkit';

export { log, health, mkKey };
export type Log = Schemas['RequestLog'];
export type Route_ = Schemas['Route'];

export const online: ConnState = {
  kind: 'online',
  info: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
  stream: { state: 'open' },
};
export const lost: ConnState = {
  kind: 'lost',
  since: 0,
  lastGood: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
};

export const mkRoute = (name: string, targets: string[] = ['groq/llama-3.3-70b']): Route_ => ({
  name,
  category: 'chat',
  strategy: 'priority',
  targets: targets.map((model) => ({ model })),
});

export const mkProvider = (id: string) =>
  ({
    id,
    type: 'openai-compat',
    category: 'chat',
    keys: [],
    effective: { category: 'chat' },
  }) as unknown as Schemas['ProviderView'];

export function chatOk(over: Partial<ChatResult> = {}): ChatResult {
  return {
    status: 200,
    requestId: 'req_1',
    target: 'groq/llama-3.3-70b',
    body: { choices: [{ message: { role: 'assistant', content: 'Pong.' } }] },
    ...over,
  };
}

export function apiError(status: number, type: string, message = type): AdminApiError {
  return new AdminApiError({ status, type, message });
}

export interface Seed {
  keys?: Schemas['Key'][];
  providers?: Schemas['ProviderView'][];
  routes?: Route_[];
  logs?: Log[];
  defaultChat?: string | undefined;
  state?: ConnState;
  chat?: ChatResult | Error;
  logById?: Log | Error;
  /** 'pending' never answers; an Error makes the read fail. */
  health?: ReturnType<typeof health> | 'pending' | Error;
  /** The keys, providers and routes lists fail with this (a broken config file answers 422). */
  listError?: Error;
}

export interface Harness {
  qc: QueryClient;
  client: Record<string, ReturnType<typeof vi.fn>>;
  state: {
    keys: Schemas['Key'][];
    providers: Schemas['ProviderView'][];
    routes: Route_[];
    logs: Log[];
  };
  emit(e: RelayEvent): void;
  path(): string;
  rerenderState(s: ConnState): void;
}

function Where({ out }: { out: { path: string } }) {
  out.path = useLocation().pathname;
  return null;
}

/** A stand-in client over mutable server state, so a test can change it and send an event. */
export function renderApp(ui: ReactNode, seed: Seed = {}): Harness & ReturnType<typeof render> {
  const listeners = new Set<BusListener>();
  const state = {
    keys: seed.keys ?? [],
    providers: seed.providers ?? [],
    routes: seed.routes ?? [],
    logs: seed.logs ?? [],
  };
  const settle = <T,>(v: T | Error): Promise<T> =>
    v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
  const client: Harness['client'] = {
    listKeys: vi.fn(async () => {
      if (seed.listError) throw seed.listError;
      return { keys: state.keys };
    }),
    listProviders: vi.fn(async () => {
      if (seed.listError) throw seed.listError;
      return { providers: state.providers, etag: '"p"' };
    }),
    listRoutes: vi.fn(async () => {
      if (seed.listError) throw seed.listError;
      return { routes: state.routes, etag: '"r"' };
    }),
    listLogs: vi.fn(async () => ({ requests: state.logs })),
    listModels: vi.fn(async () => ({ models: [] })),
    healthDeep: vi.fn(async () => {
      if (seed.health === 'pending') return new Promise<never>(() => undefined);
      if (seed.health instanceof Error) throw seed.health;
      return seed.health ?? health();
    }),
    getConfig: vi.fn(async () => ({
      config:
        seed.defaultChat === undefined
          ? { version: 1 }
          : { version: 1, defaults: { chat: seed.defaultChat } },
      etag: '"r"',
      activeEtag: '"r"',
      valid: true,
      problems: [],
      warnings: [],
    })),
    chat: vi.fn(async () => settle(seed.chat ?? chatOk())),
    getLog: vi.fn(async () =>
      settle(
        seed.logById ??
          log('req_1', {
            attempts: [
              { seq: 1, target: 'groq/llama-3.3-70b', key_name: 'groq-main', duration_ms: 420 },
            ],
          }),
      ),
    ),
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const loc = { path: '' };
  const mk = (s: ConnState): ConnectionApi => ({
    state: s,
    client: client as unknown as AdminClient,
    kind: 'manual',
    retry: vi.fn(),
    connectManually: vi.fn(() => ({ ok: true as const })),
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  });
  const tree = (s: ConnState) => (
    <QueryClientProvider client={qc}>
      <ConnectionContext.Provider value={mk(s)}>
        <MemoryRouter initialEntries={['/']}>
          <Where out={loc} />
          <EventsProvider flushMs={5}>
            <SetupStoreProvider>
              <Routes>
                <Route path="*" element={ui} />
              </Routes>
            </SetupStoreProvider>
          </EventsProvider>
        </MemoryRouter>
      </ConnectionContext.Provider>
    </QueryClientProvider>
  );
  const view = render(tree(seed.state ?? online));
  return Object.assign(view, {
    qc,
    client,
    state,
    emit: (e: RelayEvent) =>
      act(() => {
        for (const l of [...listeners]) l.onEvent?.(e);
      }),
    path: () => loc.path,
    rerenderState: (s: ConnState) => view.rerender(tree(s)),
  });
}
