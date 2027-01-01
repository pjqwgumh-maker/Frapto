// SPDX-License-Identifier: Apache-2.0
import { Secret, type AdminClient, type RelayEvent } from '@frapto/api-client';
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
import { health, log, type Log } from '../dashboard/testkit';

export { log, type Log };

export const online: ConnState = {
  kind: 'online',
  info: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
  stream: { state: 'open' },
};

function Where({ out }: { out: { path: string } }) {
  out.path = useLocation().pathname;
  return null;
}

/** `n` requests, newest first, one second apart, ids `r<n>`..`r1`. */
export function many(n: number, over: (i: number) => Partial<Log> = () => ({})): Log[] {
  const base = Date.UTC(2026, 11, 20, 9, 0, 0);
  return Array.from({ length: n }, (_, k) => {
    const i = n - k;
    return log(`r${i}`, { received_at: new Date(base + i * 1000).toISOString(), ...over(i) });
  });
}

export function renderLogs(
  ui: ReactNode,
  o: {
    logs?: Log[] | null;
    one?: Log | null;
    state?: ConnState;
    at?: string;
    getLog?: (id: string) => Promise<Log>;
    /** Answer every row whatever `limit` says (a real relay stops at 1000). */
    ignoreLimit?: boolean;
    /** Every read of the list fails with this. */
    listError?: unknown;
  } = {},
) {
  const listeners = new Set<BusListener>();
  const client = {
    healthDeep: vi.fn(async () => health()),
    listLogs: vi.fn(async (q?: { route?: string; errors?: boolean; limit?: number }) => {
      if (o.listError !== undefined) throw o.listError;
      if (o.logs === null) throw new Error('boom');
      let rows = o.logs ?? [];
      if (q?.route) rows = rows.filter((r) => r.route === q.route);
      if (q?.errors) rows = rows.filter((r) => r.status >= 400);
      return { requests: o.ignoreLimit ? rows : rows.slice(0, q?.limit ?? 100) };
    }),
    getLog: vi.fn(async (id: string) => {
      if (o.getLog) return o.getLog(id);
      return o.one ?? (o.logs ?? []).find((r) => r.id === id) ?? log(id);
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
        <MemoryRouter initialEntries={[o.at ?? '/logs']}>
          <Where out={loc} />
          <Routes>
            <Route path="/logs/*" element={ui} />
            <Route path="/test" element={<span data-testid="test-chat" />} />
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
    listenerCount: () => listeners.size,
    path: () => loc.path,
    rerenderState: (s: ConnState) => view.rerender(tree(s)),
  });
}

export function completed(l: Log, seq = 1): RelayEvent {
  return { seq, ts: l.received_at, type: 'request.completed', data: l };
}
