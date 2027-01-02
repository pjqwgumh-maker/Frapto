// SPDX-License-Identifier: Apache-2.0
import {
  Secret,
  type ConnectionInfo,
  type EventStream,
  type StreamStatus,
} from '@frapto/api-client';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionProvider } from './ConnectionProvider';
import { manualSource } from './manualSource';
import { SourceError, type ConnectionSource, type SourceErrorCode } from './source';
import { tauriSource } from './tauriSource';
import { connectionInfo } from './state';
import { useConnection, useIsStale } from './useConnectionState';

const TOKEN = 'frl_TOKEN_provider_test_4711';

interface Handlers {
  onEvent(e: unknown): void;
  onStatus(s: StreamStatus): void;
  onResync(r: string): void;
}

function fakeStreams() {
  const opened: { handlers: Handlers; stream: EventStream; closed: boolean }[] = [];
  const open = vi.fn((_src: unknown, handlers: Handlers) => {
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

const infoOf = (token = TOKEN, baseUrl = 'http://127.0.0.1:4141'): ConnectionInfo => ({
  baseUrl,
  token: new Secret(token),
  mode: 'attached',
  owned: false,
});

const okSource = (token = TOKEN): ConnectionSource => ({
  kind: 'tauri',
  read: () => Promise.resolve(infoOf(token)),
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
const healthy = () => answer(200, { status: 'ok', version: 'x' });

let lastApi: ReturnType<typeof useConnection> | undefined;

function Probe() {
  const c = useConnection();
  lastApi = c;
  const stale = useIsStale();
  const i = connectionInfo(c.state);
  return (
    <div>
      <p data-testid="kind">{c.state.kind}</p>
      <p data-testid="reason">{c.state.kind === 'relay_missing' ? (c.state.reason ?? '') : ''}</p>
      <p data-testid="stale">{String(stale)}</p>
      <p data-testid="client">{c.client ? 'yes' : 'no'}</p>
      <p data-testid="can-start">{String(c.canStart)}</p>
      <p data-testid="starting">{String(c.starting)}</p>
      <p data-testid="url">{i?.baseUrl ?? ''}</p>
      <button onClick={c.retry}>retry</button>
      <button onClick={c.start}>start</button>
      <button onClick={() => c.connectManually('http://127.0.0.1:9', 'tok-MANUAL')}>manual</button>
      <button onClick={() => c.connectManually('http://evil.example', 'tok-MANUAL')}>bad</button>
    </div>
  );
}

function setup(o: { source?: ConnectionSource; fetch?: typeof fetch } = {}) {
  const streams = fakeStreams();
  const fetchImpl = o.fetch ?? healthy();
  const tree = (
    <ConnectionProvider
      source={o.source ?? okSource()}
      fetch={fetchImpl}
      openStream={streams.open as never}
    >
      <Probe />
    </ConnectionProvider>
  );
  return { ...render(tree), streams, fetch: fetchImpl };
}

const kind = () => screen.getByTestId('kind').textContent;
const reason = () => screen.getByTestId('reason').textContent;

const failing = (code: SourceErrorCode): ConnectionSource => ({
  kind: 'tauri',
  read: () => Promise.reject(new SourceError(code)),
});

let consoleSpies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined),
  );
});
afterEach(() => {
  consoleSpies.forEach((s) => s.mockRestore());
});

describe('ConnectionProvider: discovery', () => {
  it('discovers a healthy relay, opens the event stream once and exposes the details', async () => {
    const { streams } = setup();
    expect(kind()).toBe('discovering');
    await waitFor(() => expect(kind()).toBe('online'));
    expect(screen.getByTestId('client')).toHaveTextContent('yes');
    expect(screen.getByTestId('url')).toHaveTextContent('http://127.0.0.1:4141');
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
  });

  it('a source that finds no relay (not_found) is relay_missing, with no client', async () => {
    setup({ source: failing('not_found') });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    expect(reason()).toBe('');
    expect(screen.getByTestId('client')).toHaveTextContent('no');
  });

  it('the codes the source can give map to states: auth to auth_failed, the rest to relay_missing', async () => {
    const { unmount } = setup({ source: failing('auth') });
    await waitFor(() => expect(kind()).toBe('auth_failed'));
    unmount();
    for (const code of ['unavailable', 'invalid', 'timeout', 'start_failed'] as const) {
      const r = setup({ source: failing(code) });
      await waitFor(() => expect(kind()).toBe('relay_missing'));
      expect(reason(), code).toBe('');
      r.unmount();
    }
  });

  it('a rejection that is not a SourceError (a bug, a hostile source) is relay_missing and shows nothing of it', async () => {
    const PATH = '/home/bob/.local/share/frapto/relay.json';
    setup({
      source: {
        kind: 'tauri',
        read: () => Promise.reject(new Error(`cannot read ${PATH} token=${TOKEN}`)),
      },
    });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    expect(document.body.innerHTML).not.toContain(PATH);
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it('no command error text reaches the DOM, the console or storage (real tauriSource, hostile rejection)', async () => {
    const PATH = '/home/alice/.local/share/frapto/run/relay.json';
    const invoke = vi.fn().mockRejectedValue(`open ${PATH} failed, token ${TOKEN}`);
    setup({ source: tauriSource(invoke) });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    const everything = [
      document.body.innerHTML,
      ...Object.entries(localStorage),
      ...Object.entries(sessionStorage),
      location.href,
      JSON.stringify(consoleSpies.flatMap((s) => s.mock.calls)),
    ].join('|');
    expect(everything).not.toContain(PATH);
    expect(everything).not.toContain(TOKEN);
  });

  it('is relay_missing when nothing answers on the address, with no reason', async () => {
    const down = vi.fn(() =>
      Promise.reject(new TypeError('fetch failed')),
    ) as unknown as typeof fetch;
    setup({ fetch: down });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    expect(reason()).toBe('');
  });

  it('something answers but the browser blocks the reply (origin not allowed): reason origin, probe carries no token', async () => {
    const f = vi.fn((_url: unknown, init?: RequestInit) =>
      init?.mode === 'no-cors'
        ? Promise.resolve(new Response(null, { status: 200 }))
        : Promise.reject(new TypeError('Failed to fetch')),
    ) as unknown as typeof fetch;
    setup({ fetch: f });
    await waitFor(() => expect(reason()).toBe('origin'));
    const calls = (f as unknown as { mock: { calls: [string, RequestInit?][] } }).mock.calls;
    const probe = calls.find((c) => c[1]?.mode === 'no-cors')!;
    expect(String(probe[0])).toBe('http://127.0.0.1:4141/admin/v1/health');
    expect(probe[1]?.headers).toBeUndefined();
  });

  it('is auth_failed when the token is refused', async () => {
    setup({ fetch: answer(401, { error: { type: 'unauthorized', message: 'no' } }) });
    await waitFor(() => expect(kind()).toBe('auth_failed'));
  });

  it('the state handed to consumers holds the token only as a Secret, whatever is done with it', async () => {
    const { streams } = setup();
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
    const states = [lastApi!.state];
    act(() => streams.last().handlers.onStatus({ state: 'relay_down' }));
    states.push(lastApi!.state);
    expect(states.map((s) => s.kind)).toEqual(['online', 'lost']);
    for (const s of states) {
      expect(connectionInfo(s)?.token).toBeInstanceOf(Secret);
      for (const text of [
        JSON.stringify(s),
        inspect(s, { depth: null }),
        `${JSON.stringify(lastApi)}`,
      ]) {
        expect(text).not.toContain(TOKEN);
      }
    }
  });

  it('the token goes only to the loopback address, in the Authorization header, and nowhere else', async () => {
    const { fetch: f } = setup();
    await waitFor(() => expect(kind()).toBe('online'));
    const calls = (f as unknown as { mock: { calls: [unknown, RequestInit?][] } }).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const [url, init] of calls) {
      expect(String(url)).toMatch(/^http:\/\/127\.0\.0\.1:4141\//);
      expect(String(url)).not.toContain(TOKEN);
      expect(JSON.stringify(init?.body ?? '')).not.toContain(TOKEN);
    }
    // And the page itself shows it nowhere.
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(location.href).not.toContain(TOKEN);
    expect(JSON.stringify(consoleSpies.flatMap((s) => s.mock.calls))).not.toContain(TOKEN);
    expect(
      [...Object.entries(localStorage), ...Object.entries(sessionStorage)].join(),
    ).not.toContain(TOKEN);
  });
});

describe('ConnectionProvider: stream and retry', () => {
  it('online to lost keeps the client and marks stale; lost to online on open', async () => {
    const { streams } = setup();
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(kind()).toBe('online'));
    const h = streams.last().handlers;
    act(() => h.onStatus({ state: 'open' }));
    expect(screen.getByTestId('stale')).toHaveTextContent('false');
    act(() => h.onStatus({ state: 'relay_down' }));
    expect(kind()).toBe('lost');
    expect(screen.getByTestId('stale')).toHaveTextContent('true');
    expect(screen.getByTestId('client')).toHaveTextContent('yes');
    expect(screen.getByTestId('url')).toHaveTextContent('http://127.0.0.1:4141');
    act(() => h.onStatus({ state: 'open' }));
    expect(kind()).toBe('online');
    expect(screen.getByTestId('stale')).toHaveTextContent('false');
  });

  it('auth_failed from the stream is auth_failed', async () => {
    const { streams } = setup();
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
    act(() => streams.last().handlers.onStatus({ state: 'auth_failed' }));
    expect(kind()).toBe('auth_failed');
  });

  it('closes the stream on unmount', async () => {
    const { streams, unmount } = setup();
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
    unmount();
    expect(streams.last().closed).toBe(true);
  });

  it('retry() while lost re-reads the source and reopens the stream', async () => {
    let url = 'http://127.0.0.1:4141';
    const read = vi.fn(() => Promise.resolve(infoOf(TOKEN, url)));
    const { streams } = setup({ source: { kind: 'tauri', read } });
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
    const first = streams.last();
    act(() => first.handlers.onStatus({ state: 'relay_down' }));
    expect(kind()).toBe('lost');
    const reads = read.mock.calls.length;
    url = 'http://127.0.0.1:5252';
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(2));
    expect(read.mock.calls.length).toBeGreaterThan(reads);
    expect(first.closed).toBe(true);
    expect(kind()).toBe('lost'); // still stale until the new stream says open
    act(() => streams.last().handlers.onStatus({ state: 'open' }));
    expect(kind()).toBe('online');
    expect(screen.getByTestId('url')).toHaveTextContent('http://127.0.0.1:5252');
  });

  it('two retries in a row that find no relay go to the gate', async () => {
    let gone = false;
    const read = vi.fn(() =>
      gone ? Promise.reject(new SourceError('not_found')) : Promise.resolve(infoOf()),
    );
    const { streams } = setup({ source: { kind: 'tauri', read } });
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(1));
    act(() => streams.last().handlers.onStatus({ state: 'relay_down' }));
    gone = true;
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(streams.open).toHaveBeenCalledTimes(2));
    expect(kind()).toBe('lost'); // one miss keeps the picture
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    expect(screen.getByTestId('client')).toHaveTextContent('no');
    expect(streams.last().closed).toBe(true);
  });

  it('retry() at the gate reads the source again and connects when a relay appeared', async () => {
    let up = false;
    const read = vi.fn(() =>
      up ? Promise.resolve(infoOf()) : Promise.reject(new SourceError('not_found')),
    );
    setup({ source: { kind: 'tauri', read } });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    up = true;
    await userEvent.click(screen.getByText('retry'));
    await waitFor(() => expect(kind()).toBe('online'));
  });
});

describe('ConnectionProvider: starting the bundled relay', () => {
  const startable = (
    start: () => Promise<ConnectionInfo>,
    up: { value: boolean },
  ): ConnectionSource => ({
    kind: 'tauri',
    read: () =>
      up.value ? Promise.resolve(infoOf()) : Promise.reject(new SourceError('not_found')),
    start,
  });

  it('nothing is started by itself: a missing relay waits for the person', async () => {
    const start = vi.fn(() => Promise.resolve(infoOf()));
    setup({ source: startable(start, { value: false }) });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    expect(screen.getByTestId('can-start')).toHaveTextContent('true');
    expect(start).not.toHaveBeenCalled();
  });

  it('start() starts once (a second press while starting is ignored) and then connects', async () => {
    const up = { value: false };
    let resolve!: (i: ConnectionInfo) => void;
    const start = vi.fn(
      () =>
        new Promise<ConnectionInfo>((r) => {
          resolve = (i) => {
            up.value = true;
            r(i);
          };
        }),
    );
    setup({ source: startable(start, up) });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    await userEvent.click(screen.getByText('start'));
    await waitFor(() => expect(screen.getByTestId('starting')).toHaveTextContent('true'));
    await userEvent.click(screen.getByText('start'));
    expect(start).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ ...infoOf(), mode: 'owned', owned: true }));
    await waitFor(() => expect(kind()).toBe('online'));
    expect(screen.getByTestId('starting')).toHaveTextContent('false');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each(['start_failed', 'timeout'] as const)(
    'a failed start (%s) stays at the gate with that fixed reason',
    async (code) => {
      const start = vi.fn(() => Promise.reject(new SourceError(code)));
      setup({ source: startable(start, { value: false }) });
      await waitFor(() => expect(kind()).toBe('relay_missing'));
      await userEvent.click(screen.getByText('start'));
      await waitFor(() => expect(reason()).toBe(code));
      expect(kind()).toBe('relay_missing');
      expect(screen.getByTestId('starting')).toHaveTextContent('false');
    },
  );

  it('any other start failure is a plain relay_missing, and shows nothing of its text', async () => {
    const start = vi.fn(() => Promise.reject(new Error(`spawn /usr/bin/x ${TOKEN}`)));
    setup({ source: startable(start, { value: false }) });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    await userEvent.click(screen.getByText('start'));
    await waitFor(() => expect(screen.getByTestId('starting')).toHaveTextContent('false'));
    expect(kind()).toBe('relay_missing');
    expect(reason()).toBe('');
    expect(document.body.innerHTML).not.toContain('/usr/bin/x');
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it('a source without start (web mode, or none) cannot start anything', async () => {
    setup({ source: failing('not_found') });
    await waitFor(() => expect(kind()).toBe('relay_missing'));
    expect(screen.getByTestId('can-start')).toHaveTextContent('false');
    await userEvent.click(screen.getByText('start'));
    expect(kind()).toBe('relay_missing');
    expect(screen.getByTestId('starting')).toHaveTextContent('false');
  });
});

describe('ConnectionProvider: web mode form', () => {
  it('rejects a non-loopback URL, accepts loopback, never stores the token', async () => {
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

  it('connectManually is refused for a source that is not the manual one', async () => {
    let r: ReturnType<ReturnType<typeof useConnection>['connectManually']> | undefined;
    function Try() {
      const c = useConnection();
      return <button onClick={() => (r = c.connectManually('http://127.0.0.1:9', 't'))}>go</button>;
    }
    render(
      <ConnectionProvider
        source={okSource()}
        fetch={healthy()}
        openStream={fakeStreams().open as never}
      >
        <Try />
      </ConnectionProvider>,
    );
    await userEvent.click(screen.getByText('go'));
    expect(r).toEqual({ ok: false, reason: 'unavailable' });
  });
});
