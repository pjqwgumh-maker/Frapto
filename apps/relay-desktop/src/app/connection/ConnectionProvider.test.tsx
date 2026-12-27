// SPDX-License-Identifier: Apache-2.0
import {
  Secret,
  type ConnectionSource,
  type EventStream,
  type RelayEvent,
  type ResyncReason,
  type StreamStatus,
} from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { EventsProvider } from '../events/EventsProvider';
import { ConnectionProvider } from './ConnectionProvider';
import { manualSource } from './manualSource';
import { useConnection, useIsStale } from './useConnectionState';

interface Handlers {
  onEvent(e: RelayEvent): void;
  onStatus(s: StreamStatus): void;
  onResync(r: ResyncReason): void;
}

function fakeStreams() {
  const opened: { handlers: Handlers; stream: EventStream; closed: boolean }[] = [];
  const open = vi.fn((_src: ConnectionSource, handlers: Handlers) => {
    const rec = { handlers, closed: false } as (typeof opened)[number];
    rec.stream = {
      status: { state: 'connecting' },
      close: vi.fn(() => {
        rec.closed = true;
      }),
      retry: vi.fn(),
    };
    opened.push(rec);
    return rec.stream;
  });
  return { open, opened, last: () => opened[opened.length - 1]! };
}

const okSource = (token = 'tok-1'): ConnectionSource => ({
  kind: 'tauri',
  get: () => Promise.resolve({ baseUrl: 'http://127.0.0.1:4141', token: new Secret(token) }),
  refresh: () => Promise.resolve({ baseUrl: 'http://127.0.0.1:4141', token: new Secret(token) }),
});

const answer = (status: number, body: unknown = {}) =>
  vi.fn(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    ),
  ) as unknown as typeof fetch;

function Probe() {
  const c = useConnection();
  const stale = useIsStale();
  return (
    <div>
      <p data-testid="kind">{c.state.kind}</p>
      <p data-testid="reason">{c.state.kind === 'relay_missing' ? (c.state.reason ?? '') : ''}</p>
      <p data-testid="stale">{String(stale)}</p>
      <p data-testid="client">{c.client ? 'yes' : 'no'}</p>
      <button onClick={c.retry}>retry</button>
      <button onClick={() => c.connectManually('http://127.0.0.1:9', 'tok-MANUAL')}>manual</button>
      <button onClick={() => c.connectManually('http://evil.example', 'tok-MANUAL')}>bad</button>
    </div>
  );
}

function setup(o: { source?: ConnectionSource; fetch?: typeof fetch; events?: boolean } = {}) {
  const streams = fakeStreams();
  const qc = new QueryClient();
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  const tree = (
    <QueryClientProvider client={qc}>
      <ConnectionProvider
        source={o.source ?? okSource()}
        fetch={o.fetch ?? answer(200, { status: 'ok', version: 'x' })}
        openStream={streams.open}
      >
        <EventsProvider flushMs={0}>
          <Probe />
        </EventsProvider>
      </ConnectionProvider>
    </QueryClientProvider>
  );
  return { ...render(tree), streams, qc, invalidate };
}

const kind = () => screen.getByTestId('kind').textContent;

describe('ConnectionProvider', () => {
  it('discovers a healthy relay and opens the event stream once', async () => {
    const { streams } = setup();
    expect(kind()).toBe('discovering');
    await waitFor(() => expect(kind()).toBe('online'));
    expect(screen.getByTestId('client')).toHaveTextContent('yes');
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
  });

  it('is relay_missing when the source has nothing', async () => {
    setup({
      source: {
        kind: 'tauri',
        get: () => Promise.reject(new Error('x')),
        refresh: () => Promise.reject(new Error('x')),
      },
    });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    expect(screen.getByTestId('client')).toHaveTextContent('no');
  });

  it('is relay_missing when nothing answers on the address', async () => {
    const down = vi.fn(() =>
      Promise.reject(new TypeError('fetch failed')),
    ) as unknown as typeof fetch;
    setup({ fetch: down });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
  });

  it('nothing answers at all: no reason is given', async () => {
    const down = vi.fn(() =>
      Promise.reject(new TypeError('fetch failed')),
    ) as unknown as typeof fetch;
    setup({ fetch: down });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    expect(screen.getByTestId('reason')).toHaveTextContent('');
  });

  it('something answers but the browser blocks the reply (origin not allowed): reason origin', async () => {
    // A CORS read fails with a TypeError; an opaque no-cors probe of the same address resolves.
    const f = vi.fn((_url: unknown, init?: RequestInit) =>
      init?.mode === 'no-cors'
        ? Promise.resolve(new Response(null, { status: 200 }))
        : Promise.reject(new TypeError('Failed to fetch')),
    ) as unknown as typeof fetch;
    setup({ fetch: f });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    await waitFor(() => expect(screen.getByTestId('reason')).toHaveTextContent('origin'));
    const probe = (f as unknown as { mock: { calls: [string, RequestInit?][] } }).mock.calls.find(
      (c) => c[1]?.mode === 'no-cors',
    )!;
    expect(String(probe[0])).toBe('http://127.0.0.1:4141/admin/v1/health');
    expect(probe[1]?.headers).toBeUndefined(); // the probe never carries the token
  });

  it('is auth_failed when the token is refused even after a refresh', async () => {
    setup({ fetch: answer(401, { error: { type: 'unauthorized', message: 'no' } }) });
    await waitFor(() => expect(kind()).toBe('auth_failed'));
  });

  it('online → lost keeps the client, marks stale, and lost → online resyncs everything', async () => {
    const { streams, invalidate } = setup();
    await waitFor(() => expect(kind()).toBe('online'));
    // The stream opens in an effect after the commit that says online: wait for it.
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
    const h = streams.last().handlers;
    act(() => h.onStatus({ state: 'open' }));
    expect(screen.getByTestId('stale')).toHaveTextContent('false');
    act(() => h.onStatus({ state: 'relay_down' }));
    expect(kind()).toBe('lost');
    expect(screen.getByTestId('stale')).toHaveTextContent('true');
    expect(screen.getByTestId('client')).toHaveTextContent('yes');
    act(() => h.onStatus({ state: 'open' }));
    act(() => h.onResync('reconnect'));
    expect(kind()).toBe('online');
    expect(screen.getByTestId('stale')).toHaveTextContent('false');
    expect(invalidate).toHaveBeenCalledWith();
  });

  it('a reconnecting stream is stale too', async () => {
    const { streams } = setup();
    await waitFor(() => expect(kind()).toBe('online'));
    // The stream opens in an effect after the commit that says online: wait for it.
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
    act(() =>
      streams.last().handlers.onStatus({ state: 'reconnecting', attempt: 1, nextInMs: 250 }),
    );
    expect(screen.getByTestId('stale')).toHaveTextContent('true');
  });

  it('auth_failed from the stream (rotated token that cannot be re-read)', async () => {
    const { streams } = setup();
    await waitFor(() => expect(kind()).toBe('online'));
    // The stream opens in an effect after the commit that says online: wait for it.
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
    act(() => streams.last().handlers.onStatus({ state: 'auth_failed' }));
    expect(kind()).toBe('auth_failed');
  });

  it('closes the stream on unmount', async () => {
    const { streams, unmount } = setup();
    await waitFor(() => expect(kind()).toBe('online'));
    // The stream opens in an effect after the commit that says online: wait for it.
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
    act(() => streams.last().handlers.onStatus({ state: 'relay_down' }));
    unmount();
    expect(streams.last().closed).toBe(true);
  });

  it('retry() while lost re-reads the source and reopens the stream at the new address', async () => {
    let url = 'http://127.0.0.1:4141';
    const refresh = vi.fn(() => {
      url = 'http://127.0.0.1:5252';
      return Promise.resolve({ baseUrl: url, token: new Secret('tok-2') });
    });
    const source: ConnectionSource = {
      kind: 'tauri',
      get: () => Promise.resolve({ baseUrl: url, token: new Secret('tok-1') }),
      refresh,
    };
    const { streams } = setup({ source });
    await waitFor(() => expect(kind()).toBe('online'));
    // The stream opens in an effect after the commit that says online: wait for it.
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
    const first = streams.last();
    act(() => first.handlers.onStatus({ state: 'relay_down' }));
    expect(kind()).toBe('lost');
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(2));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(first.closed).toBe(true);
    // still stale until the new stream says open
    expect(kind()).toBe('lost');
    expect(screen.getByTestId('stale')).toHaveTextContent('true');
    const next = streams.last();
    // the new stream reads the source, which now answers with the new address
    expect((await source.get()).baseUrl).toBe('http://127.0.0.1:5252');
    act(() => next.handlers.onStatus({ state: 'open' }));
    expect(kind()).toBe('online');
    expect(screen.getByTestId('stale')).toHaveTextContent('false');
  });

  const lostSetup = async (refresh: ConnectionSource['refresh']) => {
    const source: ConnectionSource = { ...okSource(), refresh };
    const r = setup({ source });
    await waitFor(() => expect(kind()).toBe('online'));
    await waitFor(() => expect(r.streams.open).toHaveBeenCalledTimes(1));
    act(() => r.streams.last().handlers.onStatus({ state: 'relay_down' }));
    expect(kind()).toBe('lost');
    return r;
  };

  it('moves to relay_missing when retry keeps failing and discovery finds no relay', async () => {
    const refresh = vi.fn(() => Promise.reject(new Error('relay_missing')));
    const { streams } = await lostSetup(refresh);
    const first = streams.last();
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    // one failure is not enough: the old picture stays, marked stale
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(2));
    expect(kind()).toBe('lost');
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    expect(screen.getByTestId('client')).toHaveTextContent('no');
    expect(first.closed).toBe(true);
    expect(streams.last().closed).toBe(true);
  });

  it('does not move when discovery still finds a live relay', async () => {
    let fail = true;
    const refresh = vi.fn(() =>
      fail
        ? Promise.reject(new Error('relay_missing'))
        : Promise.resolve({ baseUrl: 'http://127.0.0.1:4141', token: new Secret('tok-2') }),
    );
    const { streams } = await lostSetup(refresh);
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(2));
    fail = false;
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(3));
    // the success reset the count: one more failure alone does not move either
    fail = true;
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(4));
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(kind()).toBe('lost');
    expect(screen.getByTestId('stale')).toHaveTextContent('true');
  });

  it('consecutive means consecutive: a stream that recovers in between resets the count', async () => {
    const refresh = vi.fn(() => Promise.reject(new Error('relay_missing')));
    const { streams } = await lostSetup(refresh);
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(2));
    act(() => streams.last().handlers.onStatus({ state: 'open' }));
    expect(kind()).toBe('online');
    act(() => streams.last().handlers.onStatus({ state: 'relay_down' }));
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(3));
    expect(kind()).toBe('lost');
  });

  it('a second click while a retry is pending is ignored (it does not count as a miss)', async () => {
    const pending: ((e: Error) => void)[] = [];
    const refresh = vi.fn(() => new Promise<never>((_, rej) => pending.push(rej)));
    const { streams } = await lostSetup(refresh);
    await userEvent.click(screen.getByText('retry'));
    await userEvent.click(screen.getByText('retry'));
    expect(refresh).toHaveBeenCalledTimes(1);
    pending.forEach((rej) => rej(new Error('relay_missing')));
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(2));
    expect(kind()).toBe('lost');
  });

  it('a late rejection does not take down a connection made by hand meanwhile', async () => {
    const pending: ((e: Error) => void)[] = [];
    const refresh = vi.fn(() => new Promise<never>((_, rej) => pending.push(rej)));
    const r = setup({ source: { ...okSource(), refresh } });
    await waitFor(() => expect(kind()).toBe('online'));
    await waitFor(() => expect(r.streams.open).toHaveBeenCalledTimes(1));
    act(() => r.streams.last().handlers.onStatus({ state: 'relay_down' }));
    await userEvent.click(screen.getByText('retry'));
    await userEvent.click(screen.getByText('retry'));
    // the epoch changes (as connectManually does) before the read settles
    r.rerender(
      <QueryClientProvider client={r.qc}>
        <ConnectionProvider
          source={{ ...okSource('tok-9'), refresh }}
          fetch={answer(200, { status: 'ok', version: 'x' })}
          openStream={r.streams.open}
        >
          <Probe />
        </ConnectionProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(kind()).toBe('online'));
    pending.forEach((rej) => rej(new Error('relay_missing')));
    await Promise.resolve();
    await Promise.resolve();
    expect(kind()).toBe('online');
    expect(screen.getByTestId('client')).toHaveTextContent('yes');
  });

  it('manual connect: rejects a non-loopback URL, accepts loopback, never stores the token', async () => {
    const src = manualSource();
    const { streams } = setup({ source: src });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    await userEvent.click(screen.getByText('bad'));
    expect(kind()).toBe('relay_missing');
    await userEvent.click(screen.getByText('manual'));
    await waitFor(() => expect(kind()).toBe('online'));
    expect(streams.open).toHaveBeenCalledTimes(1);
    const everything = [
      ...Object.entries(localStorage),
      ...Object.entries(sessionStorage),
      document.cookie,
      location.href,
      document.body.innerHTML,
    ].join('|');
    expect(everything).not.toContain('tok-MANUAL');
  });
});
