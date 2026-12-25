// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, Secret, type AdminClient, type Schemas } from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { stringify } from 'smol-toml';
import { vi } from 'vitest';
import type { ConnState } from '../../app/connection/state';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';

type Problem = Schemas['Problem'];
type Change = Schemas['Change'];
type Fn = ReturnType<typeof vi.fn>;

export const online: ConnState = {
  kind: 'online',
  info: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
  stream: { state: 'open' },
};

export const apiError = (
  status: number,
  type: string,
  extra: Partial<ConstructorParameters<typeof AdminApiError>[0]> = {},
) => new AdminApiError({ status, type, message: `${type} message`, ...extra });

/** What the fake relay holds: one config file and its ETag. */
export interface FakeConfigServer {
  text: string;
  etag: string;
  hasLiterals: boolean;
  /** Accepted writes, in order. */
  writes: { kind: 'toml' | 'json'; body: string | unknown; ifMatch: string }[];
  /** Problems the next validate answers with (empty = valid). */
  problems: (config: Record<string, unknown>) => Problem[];
  changes: (config: Record<string, unknown>) => Change[];
  /** Make the next PUT fail with this (once). */
  failNext: unknown;
  /** The relay re-encodes a JSON save: the file it writes may hold more than was sent (zero values). */
  reencode: (config: Record<string, unknown>) => Record<string, unknown>;
  /** Another writer changes the file behind the screen's back. */
  change(text: string): void;
}

export const BASE_TOML = '# my relay\nversion = 1\n\n[[routes]]\nname = "main"\ntargets = []\n';

export function renderConfig(
  ui: ReactNode,
  o: {
    text?: string;
    state?: ConnState;
    valid?: boolean;
    problems?: Problem[];
    hasLiterals?: boolean;
  } = {},
) {
  let n = 1;
  const server: FakeConfigServer = {
    text: o.text ?? BASE_TOML,
    etag: '"e1"',
    hasLiterals: o.hasLiterals ?? false,
    writes: [],
    problems: () => [],
    changes: () => [],
    failNext: null,
    reencode: (c) => c,
    change(text) {
      server.text = text;
      server.etag = `"e${++n}"`;
    },
  };
  const take = (): void => {
    if (server.failNext) {
      const e = server.failNext;
      server.failNext = null;
      throw e;
    }
  };
  const put = (kind: 'toml' | 'json', body: string | unknown, ifMatch: string, text: string) => {
    take();
    if (ifMatch !== server.etag) throw apiError(412, 'precondition_failed');
    server.writes.push({ kind, body, ifMatch });
    server.text = text;
    server.etag = `"e${++n}"`;
    return { etag: server.etag, changed: true, warnings: [] as Problem[] };
  };
  const verdict = (config: Record<string, unknown>) => {
    const problems = server.problems(config);
    return {
      valid: problems.length === 0,
      problems,
      warnings: [] as Problem[],
      base_etag: server.etag,
    };
  };
  const client = {
    getConfig: vi.fn(async () => ({
      config: null,
      etag: server.etag,
      activeEtag: server.etag,
      valid: o.valid ?? true,
      problems: o.problems ?? [],
      warnings: [] as Problem[],
    })),
    getConfigToml: vi.fn(async () => ({
      text: server.text,
      etag: server.etag,
      hasLiterals: server.hasLiterals,
    })),
    putConfigToml: vi.fn(async (ifMatch: string, text: string) => put('toml', text, ifMatch, text)),
    putConfig: vi.fn(async (ifMatch: string, config: unknown) =>
      put(
        'json',
        config,
        ifMatch,
        `# written as JSON\n${stringify(server.reencode(config as Record<string, unknown>))}\n`,
      ),
    ),
    validateConfig: vi.fn(async (p: { config?: Record<string, unknown> }) =>
      verdict(p.config ?? {}),
    ),
    diffConfig: vi.fn(async (p: { config?: Record<string, unknown> }) => ({
      ...verdict(p.config ?? {}),
      patch: [],
      changes: server.changes(p.config ?? {}),
    })),
  } satisfies Record<string, Fn>;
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
      { path: '/settings', element: ui },
      { path: '/routes', element: null },
      { path: '/providers', element: null },
    ],
    { initialEntries: ['/settings'] },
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
    rerenderState: (s: ConnState) => view.rerender(tree(s)),
  });
}
