// SPDX-License-Identifier: Apache-2.0
import { NetworkError, Secret, type ConnectionSource } from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionProvider } from './ConnectionProvider';
import { manualSource } from './manualSource';
import { useConnection, type ConnectionApi } from './useConnectionState';

const TOKEN = 'frl_' + 'Qz7Lm2Xw'.repeat(5);
let current: ConnectionApi | null = null;

function Probe() {
  current = useConnection();
  return <p data-testid="kind">{current.state.kind}</p>;
}

function fakeStream() {
  return vi.fn(() => ({ status: { state: 'connecting' }, close: vi.fn(), retry: vi.fn() }));
}

const healthy = (): typeof fetch =>
  vi.fn(() =>
    Promise.resolve(
      new Response(JSON.stringify({ status: 'ok', version: 'x' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ),
  ) as unknown as typeof fetch;

function source(token: () => string): ConnectionSource {
  const info = () => ({ baseUrl: 'http://127.0.0.1:4141', token: new Secret(token()) });
  return {
    kind: 'tauri',
    get: () => Promise.resolve(info()),
    refresh: () => Promise.resolve(info()),
  };
}

function mount(src: ConnectionSource, f: typeof fetch = healthy()) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <ConnectionProvider
        source={src}
        fetch={f}
        openStream={fakeStream() as unknown as typeof import('@frapto/api-client').openEventStream}
      >
        <Probe />
      </ConnectionProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.useRealTimers();
  current = null;
});

describe('connection: assistant session', () => {
  it('has no assistant session before a client exists, and one once online', async () => {
    mount(source(() => TOKEN));
    expect(current!.assistant).toBeUndefined();
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('online'));
    expect(current!.assistant).toBeDefined();
  });

  it('hands out a redactor that masks the token in every form, and never the token itself', async () => {
    mount(source(() => TOKEN));
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('online'));
    const redact = await current!.assistant!.redactor();
    for (const form of [TOKEN, btoa(TOKEN), `x ${TOKEN} y`]) {
      expect(redact(form)).not.toContain(TOKEN);
      expect(redact(form)).not.toContain(btoa(TOKEN));
    }
    expect(JSON.stringify(current)).not.toContain(TOKEN);
  });

  it('the redactor learns a rotated token', async () => {
    let tok = 'plain-first-secret-55';
    mount(source(() => tok));
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('online'));
    await current!.assistant!.redactor();
    const rotated = 'plain-rotated-secret-77';
    tok = rotated;
    const redact = await current!.assistant!.redactor();
    expect(redact(`t ${rotated}`)).not.toContain(rotated);
    expect(redact('t plain-first-secret-55')).not.toContain('plain-first-secret-55');
  });

  it('keeps the same epoch across renders and changes it on a retry that re-reads the source', async () => {
    mount(source(() => TOKEN));
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('online'));
    const e1 = current!.assistant!.epoch;
    await act(async () => undefined);
    expect(current!.assistant!.epoch).toBe(e1);
    await act(async () => {
      current!.retry();
    });
    await waitFor(() => expect(current!.assistant!.epoch).not.toBe(e1));
  });

  it('changes the epoch when the relay is changed by hand', async () => {
    const src = manualSource();
    mount(src);
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('relay_missing'));
    expect(current!.assistant).toBeUndefined();
    await act(async () => {
      current!.connectManually('http://127.0.0.1:9', TOKEN);
    });
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('online'));
    const e1 = current!.assistant!.epoch;
    await act(async () => {
      current!.connectManually('http://127.0.0.1:8', 'frl_' + 'Zz1Yy2Xx'.repeat(5));
    });
    await waitFor(() => expect(current!.assistant!.epoch).not.toBe(e1));
  });

  it('chat gets a longer time than the 15 s of an ordinary read', async () => {
    const f = vi.fn((url: unknown) =>
      String(url).includes('/v1/chat/')
        ? new Promise<Response>(() => undefined)
        : Promise.resolve(
            new Response(JSON.stringify({ status: 'ok', version: 'x' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          ),
    ) as unknown as typeof fetch;
    mount(
      source(() => TOKEN),
      f,
    );
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('online'));
    const chat = current!.assistant!.chatClient;
    expect(chat).not.toBe(current!.client);
    vi.useFakeTimers();
    let settled = false;
    const p = chat.chat({ model: 'm', messages: [] }).catch((e: unknown) => {
      settled = true;
      return e;
    });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(110_000);
    expect(await p).toBeInstanceOf(NetworkError);
    expect(settled).toBe(true);
  });
});
