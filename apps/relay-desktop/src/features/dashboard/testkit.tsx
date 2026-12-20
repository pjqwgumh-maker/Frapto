// SPDX-License-Identifier: Apache-2.0
import { Secret, type AdminClient, type RelayEvent, type Schemas } from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { vi } from 'vitest';
import {
  ConnectionContext,
  type BusListener,
  type ConnectionApi,
} from '../../app/connection/useConnectionState';
import type { ConnState } from '../../app/connection/state';

export type Log = Schemas['RequestLog'];
export type Health = Schemas['HealthDeep'];

export function log(id: string, over: Partial<Log> = {}): Log {
  return {
    id,
    received_at: '2026-12-20T09:30:00Z',
    client: 'cli',
    route: 'main',
    target: 'groq/llama-3.3-70b',
    status: 200,
    latency_ms: 420,
    ttft_ms: 120,
    prompt_tokens: 10,
    completion_tokens: 20,
    usage_estimated: false,
    cost_usd: 0,
    attempts: [{ seq: 1, target: 'groq/llama-3.3-70b', key_name: 'groq', duration_ms: 420 }],
    ...over,
  };
}

export function key(
  id: string,
  name: string,
  state: Schemas['KeyState'],
  over: Partial<Schemas['KeyHealth']> = {},
): Schemas['KeyHealth'] {
  return {
    id,
    name,
    scheme: 'keychain',
    state,
    failures: state === 'ok' ? 0 : 3,
    disabled: state === 'disabled',
    ...over,
  };
}

export function health(over: Partial<Health> = {}): Health {
  return {
    status: 'ok',
    version: '0.2.0',
    targets: {},
    keys: {},
    started_at: '2026-12-20T09:00:00Z',
    uptime_seconds: 5400,
    mode: 'daemon',
    config: { etag: 'a', active_etag: 'a', in_sync: true },
    providers: [
      {
        id: 'groq',
        type: 'openai',
        category: 'chat',
        status: 'ok',
        keys: [key('key_1', 'groq-main', 'ok')],
      },
      {
        id: 'gemini',
        type: 'gemini',
        category: 'chat',
        status: 'degraded',
        keys: [
          key('key_2', 'gemini-free-1', 'cooling', {
            until: new Date(Date.now() + 5 * 60_000 + 20_000).toISOString(),
            last_error_class: 'rate_limited',
          }),
          key('key_3', 'gemini-free-2', 'ok'),
        ],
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
    ...over,
  };
}

export interface Harness {
  qc: QueryClient;
  client: { healthDeep: ReturnType<typeof vi.fn>; listLogs: ReturnType<typeof vi.fn> };
  emit(e: RelayEvent): void;
  path(): string;
  rerenderState(state: ConnState): void;
}

const online: ConnState = {
  kind: 'online',
  info: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
  stream: { state: 'open' },
};

function Where({ out }: { out: { path: string } }) {
  out.path = useLocation().pathname;
  return null;
}

export function renderDash(
  ui: ReactNode,
  o: { health?: Health | null; logs?: Log[] | null; state?: ConnState } = {},
): Harness & ReturnType<typeof render> {
  const listeners = new Set<BusListener>();
  const client = {
    healthDeep: vi.fn(async () => {
      if (o.health === null) throw new Error('boom');
      return o.health ?? health();
    }),
    listLogs: vi.fn(async () => {
      if (o.logs === null) throw new Error('boom');
      return { requests: o.logs ?? [] };
    }),
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const loc = { path: '' };
  const mk = (state: ConnState): ConnectionApi => ({
    state,
    client: client as unknown as AdminClient,
    kind: 'manual',
    retry: vi.fn(),
    connectManually: vi.fn(() => ({ ok: true as const })),
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  });
  const tree = (state: ConnState) => (
    <QueryClientProvider client={qc}>
      <ConnectionContext.Provider value={mk(state)}>
        <MemoryRouter initialEntries={['/']}>
          <Where out={loc} />
          <Routes>
            <Route path="*" element={ui} />
          </Routes>
        </MemoryRouter>
      </ConnectionContext.Provider>
    </QueryClientProvider>
  );
  const view = render(tree(o.state ?? online));
  return Object.assign(view, {
    qc,
    client,
    emit: (e: RelayEvent) =>
      act(() => {
        for (const l of [...listeners]) l.onEvent?.(e);
      }),
    path: () => loc.path,
    rerenderState: (s: ConnState) => view.rerender(tree(s)),
  });
}

export function completed(l: Log, seq = 1): RelayEvent {
  return { seq, ts: l.received_at, type: 'request.completed', data: l };
}
