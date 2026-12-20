// SPDX-License-Identifier: Apache-2.0
import {
  AdminApiError,
  Secret,
  type AdminClient,
  type RelayEvent,
  type Schemas,
} from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import type { ConnState } from '../../app/connection/state';
import {
  ConnectionContext,
  type BusListener,
  type ConnectionApi,
} from '../../app/connection/useConnectionState';

export type Key = Schemas['Key'];
export type Probe = Schemas['ProbeResult'];

/** The one value every test types. It must be found nowhere afterwards. */
export const SECRET = 'sk-test-SECRET-value-9f3a1c0d77';

export function mkKey(name: string, over: { [K in keyof Key]?: Key[K] | undefined } = {}): Key {
  const k = {
    id: `key_${name.replace(/\W/g, '').padEnd(16, '0').slice(0, 16)}`,
    ref: `keychain:${name}`,
    name,
    scheme: 'keychain',
    backend: 'keychain',
    masked: '…abcd',
    available: true,
    disabled: false,
    orphan: false,
    providers: [{ provider: 'groq', state: 'ok' }],
    ...over,
  };
  // an explicit undefined means "the server left this field out"
  return JSON.parse(JSON.stringify(k)) as Key;
}

export function problem(path: string, message: string): AdminApiError {
  return new AdminApiError({
    status: 422,
    type: 'invalid_config',
    message: 'the key is not valid',
    problems: [{ path, message }],
  });
}

export function apiError(status: number, type: string, message = type): AdminApiError {
  return new AdminApiError({ status, type, message });
}

export const okProbe: Probe = {
  ok: true,
  kind: 'list_models',
  models: 24,
  latency_ms: 310,
  keys: [{ ok: true, name: 'groq' }],
};

const online: ConnState = {
  kind: 'online',
  info: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
  stream: { state: 'open' },
};

export interface KeysHarness {
  qc: QueryClient;
  client: Record<
    'listKeys' | 'createKey' | 'testKey' | 'enableKey' | 'disableKey' | 'deleteKey',
    ReturnType<typeof vi.fn>
  >;
  emit(e: RelayEvent): void;
  rerenderState(state: ConnState): void;
}

export function renderKeys(
  ui: ReactNode,
  o: {
    keys?: Key[];
    state?: ConnState;
    client?: Partial<KeysHarness['client']>;
  } = {},
): KeysHarness & ReturnType<typeof render> {
  const listeners = new Set<BusListener>();
  const client = {
    listKeys: vi.fn(async () => ({ keys: o.keys ?? [] })),
    createKey: vi.fn(async (i: { name: string }) => mkKey(i.name)),
    testKey: vi.fn(async () => okProbe),
    enableKey: vi.fn(async () => mkKey('x')),
    disableKey: vi.fn(async () => mkKey('x', { disabled: true })),
    deleteKey: vi.fn(async () => undefined),
    ...o.client,
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
        <MemoryRouter>{ui}</MemoryRouter>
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
    rerenderState: (s: ConnState) => view.rerender(tree(s)),
  });
}

/** Everything a leak could hide in: DOM markup, every input value, both Query caches. */
export function everywhere(qc: QueryClient): string {
  const inputs = Array.from(document.querySelectorAll('input,textarea')).map(
    (i) => (i as HTMLInputElement).value,
  );
  return JSON.stringify({
    html: document.body.innerHTML,
    inputs,
    mutations: qc
      .getMutationCache()
      .getAll()
      .map((m) => ({
        key: m.options.mutationKey,
        vars: m.state.variables,
        data: m.state.data,
        error: m.state.error ? String(m.state.error) : null,
      })),
    queries: qc
      .getQueryCache()
      .getAll()
      .map((q) => ({
        key: q.queryKey,
        data: q.state.data,
        error: q.state.error ? String(q.state.error) : null,
      })),
  });
}
