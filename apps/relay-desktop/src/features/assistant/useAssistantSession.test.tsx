// SPDX-License-Identifier: Apache-2.0
import { createRedactor } from '@frapto/agent-core/browser';
import { Secret, type AdminClient, type ConnectionInfo } from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import '../../i18n';
import type { ConnState } from '../../app/connection/state';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';
import { ASSISTANT_PORT_METHODS } from './port';
import { SYSTEM_PROMPT } from './reply/prompt';
import { useAssistantSession } from './useAssistantSession';

const info: ConnectionInfo = { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') };

function fakeClient(
  routes: unknown[] = [{ name: 'fast', category: 'chat', strategy: 'priority', targets: [] }],
) {
  const reads = Object.fromEntries(
    ASSISTANT_PORT_METHODS.map((m) => [m, vi.fn(() => Promise.resolve({}))]),
  );
  reads['healthDeep'] = vi.fn(() => Promise.resolve({ status: 'ok' }));
  reads['listLogs'] = vi.fn(() => Promise.resolve({ requests: [] }));
  reads['listRoutes'] = vi.fn(() =>
    Promise.resolve({
      routes,
      etag: 'e',
    }),
  );
  return reads as unknown as AdminClient;
}

function conn(client: AdminClient, chat: AdminClient, epoch: object): ConnectionApi {
  return {
    state: { kind: 'online', info, stream: { state: 'open' } } as ConnState,
    client,
    kind: 'manual',
    retry: vi.fn(),
    connectManually: vi.fn(() => ({ ok: true as const })),
    subscribe: () => () => undefined,
    assistant: { epoch, redactor: () => Promise.resolve(createRedactor([])), chatClient: chat },
  };
}

describe('useAssistantSession: the conversation belongs to one connection', () => {
  it('a new session from the connection layer (token rotation, another relay) drops the turns and stops a call on its way', async () => {
    const client = fakeClient();
    let signal: AbortSignal | undefined;
    const chatClient = {
      chat: vi.fn((_req: unknown, o?: { signal?: AbortSignal }) => {
        signal = o?.signal;
        return Promise.resolve({
          status: 200,
          requestId: 'r',
          body: { choices: [{ message: { role: 'assistant', content: 'Hello' } }] },
        });
      }),
    } as unknown as AdminClient;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let current = conn(client, chatClient, {});
    const wrap = ({ value, children }: { value: ConnectionApi; children: ReactNode }) => (
      <QueryClientProvider client={qc}>
        <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>
      </QueryClientProvider>
    );
    const h = renderHook(() => useAssistantSession(true), {
      wrapper: ({ children }) => wrap({ value: current, children }),
    });
    await act(async () => {
      h.result.current.assistant.setRoute('fast');
    });
    await act(async () => {
      await h.result.current.assistant.ask('one');
    });
    await act(async () => {
      await h.result.current.assistant.confirm();
    });
    expect(h.result.current.assistant.turns).toHaveLength(2);

    // A second call is on its way when the token rotates.
    (chatClient.chat as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (_r: unknown, o?: { signal?: AbortSignal }) => {
        signal = o?.signal;
        return new Promise(() => undefined);
      },
    );
    await act(async () => {
      await h.result.current.assistant.ask('two');
    });
    await act(async () => {
      void h.result.current.assistant.confirm();
    });
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(signal!.aborted).toBe(false);

    current = conn(client, chatClient, {}); // same relay, a new session object
    h.rerender();
    await vi.waitFor(() => expect(h.result.current.assistant.turns).toHaveLength(0));
    expect(h.result.current.assistant.phase).toEqual({ kind: 'idle' });
    expect(signal!.aborted).toBe(true);
  });

  it('the same session object keeps the conversation across renders', async () => {
    const client = fakeClient();
    const chatClient = {
      chat: vi.fn(() =>
        Promise.resolve({
          status: 200,
          requestId: 'r',
          body: { choices: [{ message: { role: 'assistant', content: 'Hello' } }] },
        }),
      ),
    } as unknown as AdminClient;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const value = conn(client, chatClient, {});
    const h = renderHook(() => useAssistantSession(true), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>
          <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>
        </QueryClientProvider>
      ),
    });
    await act(async () => h.result.current.assistant.setRoute('fast'));
    await act(async () => h.result.current.assistant.ask('one'));
    await act(async () => h.result.current.assistant.confirm());
    h.rerender();
    expect(h.result.current.assistant.turns).toHaveLength(2);
  });
});

describe('useAssistantSession: wiring', () => {
  const ok = () =>
    Promise.resolve({
      status: 200,
      requestId: 'r',
      body: { choices: [{ message: { role: 'assistant', content: 'Hello' } }] },
    });
  function mount(
    state: ConnState = { kind: 'online', info, stream: { state: 'open' } } as ConnState,
    routes?: unknown[],
  ) {
    const client = fakeClient(routes);
    const chat = vi.fn<(req: unknown) => ReturnType<typeof ok>>(() => ok());
    const chatClient = { chat } as unknown as AdminClient;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const value = { ...conn(client, chatClient, {}), state };
    const h = renderHook(() => useAssistantSession(true), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>
          <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>
        </QueryClientProvider>
      ),
    });
    return { h, chat };
  }

  it('the request carries the system prompt of the language the app is in', async () => {
    const { i18n } = await import('../../i18n').then((m) => ({ i18n: m.default }));
    const before = i18n.language;
    try {
      for (const [lng, lang] of [
        ['ja', 'ja'],
        ['en', 'en'],
      ] as const) {
        await i18n.changeLanguage(lng);
        const { h, chat } = mount();
        await act(async () => h.result.current.assistant.setRoute('fast'));
        await act(async () => h.result.current.assistant.ask('q'));
        await act(async () => h.result.current.assistant.confirm());
        const req = chat.mock.calls[0]![0] as { messages: { content: string }[] };
        expect(req.messages[0]!.content).toBe(SYSTEM_PROMPT(lang));
      }
    } finally {
      await i18n.changeLanguage(before);
    }
  });

  it('a route that carries no category is a chat route (the relay leaves the default out), other categories are not offered', async () => {
    const { h } = mount(undefined, [
      { name: 'plain', strategy: 'priority', targets: [] },
      { name: 'said', category: 'chat', targets: [] },
      { name: 'web', category: 'search', targets: [] },
    ]);
    await waitFor(() => expect(h.result.current.routes.status).toBe('ready'));
    expect(h.result.current.routes.names).toEqual(['plain', 'said']);
  });

  it('is connected while online and not while the connection is stale', () => {
    expect(mount().h.result.current.connected).toBe(true);
    const stale = mount({ kind: 'lost', since: 0, lastGood: info } as ConnState);
    expect(stale.h.result.current.connected).toBe(false);
  });
});
