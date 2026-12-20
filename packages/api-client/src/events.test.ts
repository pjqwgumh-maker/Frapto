// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  nextBackoff,
  openEventStream,
  type EventType,
  type RelayEvent,
  type StreamStatus,
} from './events';
import { FakeWebSocket } from './testing/fake-websocket';
import { BASE, TOKEN, fakeFetch, json, stubSource } from './testkit';

const WS = FakeWebSocket as unknown as typeof WebSocket;

const problem = (status: number) =>
  json(status, { error: { type: status === 401 ? 'unauthorized' : 'x', message: 'm' } });
const deepOk = () => json(200, { status: 'ok', providers: [], routes: [] });

function setup(
  o: {
    answers?: Parameters<typeof fakeFetch>[0];
    tokens?: string[];
    types?: EventType[];
    random?: () => number;
  } = {},
) {
  const src = stubSource(o.tokens);
  const f = fakeFetch(o.answers ?? [json(200, { status: 'ok' })]);
  const events: RelayEvent[] = [];
  const statuses: StreamStatus[] = [];
  const resyncs: string[] = [];
  const stream = openEventStream(
    src,
    {
      onEvent: (e) => events.push(e),
      onStatus: (s) => statuses.push(s),
      onResync: (r) => resyncs.push(r),
    },
    {
      WebSocketImpl: WS,
      fetch: f.fetch,
      random: o.random ?? (() => 0.5),
      ...(o.types ? { types: o.types } : {}),
    },
  );
  return { src, f, events, statuses, resyncs, stream };
}

/** Let pending promise continuations run. */
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

/** Drive the first connect to an open stream. */
async function openFirst() {
  await flush();
  FakeWebSocket.last.open();
  FakeWebSocket.last.hello();
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.reset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('nextBackoff', () => {
  it('doubles from 250ms, jitters by 20% and caps at 10s', () => {
    expect(nextBackoff(0, () => 0.5)).toBe(250);
    expect(nextBackoff(1, () => 0.5)).toBe(500);
    expect(nextBackoff(3, () => 0.5)).toBe(2000);
    expect(nextBackoff(0, () => 0)).toBe(200);
    expect(nextBackoff(0, () => 1)).toBe(300);
    expect(nextBackoff(10, () => 0.5)).toBe(10_000);
    expect(nextBackoff(10, () => 1)).toBe(10_000);
    expect(nextBackoff(1000, () => 1)).toBe(10_000);
  });
});

describe('openEventStream', () => {
  it('offers frapto.v1 and the token as subprotocols and keeps the token out of the URL', async () => {
    const s = setup();
    await flush();
    const ws = FakeWebSocket.last;
    expect(ws.protocols).toEqual(['frapto.v1', `frapto.token.${TOKEN}`]);
    expect(ws.url).toBe('ws://127.0.0.1:4141/admin/v1/events');
    expect(ws.url).not.toContain(TOKEN);
    expect(s.statuses).toEqual([{ state: 'connecting' }]);
    s.stream.close();
  });

  it('uses wss for an https base URL', async () => {
    const src = stubSource();
    const orig = src.get;
    src.get = async () => ({ ...(await orig()), baseUrl: 'https://relay.example:8443' });
    openEventStream(src, { onEvent() {}, onStatus() {}, onResync() {} }, { WebSocketImpl: WS });
    await flush();
    expect(FakeWebSocket.last.url).toBe('wss://relay.example:8443/admin/v1/events');
  });

  it('rejects a server that echoes the token subprotocol', async () => {
    const s = setup();
    await flush();
    FakeWebSocket.last.open(`frapto.token.${TOKEN}`);
    expect(FakeWebSocket.last.closeCalls).toHaveLength(1);
    expect(s.statuses.at(-1)).toEqual({ state: 'protocol_error' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1); // no retry that would send the token again
    expect(JSON.stringify(s.statuses)).not.toContain(TOKEN);
  });

  it('becomes open on hello and delivers typed events, ignoring unknown types', async () => {
    const s = setup();
    await openFirst();
    expect(s.statuses.at(-1)).toEqual({ state: 'open' });
    expect(s.stream.status).toEqual({ state: 'open' });
    const ws = FakeWebSocket.last;
    ws.message({
      seq: 2,
      type: 'breaker.changed',
      ts: 't',
      data: { target: 'a/b', from: 'closed', to: 'open' },
    });
    ws.message({ seq: 3, type: 'something.new', ts: 't', data: {} });
    ws.message({
      seq: 4,
      type: 'config.reloaded',
      ts: 't',
      data: { ok: true, source: 'api', etag: 'e' },
    });
    expect(s.events.map((e) => [e.seq, e.type])).toEqual([
      [2, 'breaker.changed'],
      [4, 'config.reloaded'],
    ]);
    const e = s.events[0]!;
    if (e.type === 'breaker.changed') expect(e.data.target).toBe('a/b');
    expect(s.resyncs).toEqual([]); // not after the first connect
    s.stream.close();
  });

  it('applies the types filter in the query', async () => {
    setup({ types: ['request.completed', 'config.reloaded'] });
    await flush();
    expect(FakeWebSocket.last.url).toBe(
      'ws://127.0.0.1:4141/admin/v1/events?types=request.completed,config.reloaded',
    );
  });

  it('reconnects with exponential backoff and jitter, capped at 10s', async () => {
    const s = setup({ random: () => 1 }); // +20%
    await openFirst();
    const delays: number[] = [];
    for (let i = 0; i < 9; i++) {
      FakeWebSocket.last.serverClose(1006);
      await flush();
      const st = s.statuses.at(-1)!;
      expect(st.state).toBe('reconnecting');
      if (st.state === 'reconnecting') delays.push(st.nextInMs);
      const n = FakeWebSocket.instances.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(FakeWebSocket.instances.length).toBe(n + 1);
      // the handshake fails again: never reaches hello
    }
    expect(delays[0]).toBe(300);
    expect(delays[1]).toBe(600);
    expect(delays[2]).toBe(1200);
    expect(Math.max(...delays)).toBe(10_000);
    expect(delays.at(-1)).toBe(10_000);
    s.stream.close();
  });

  it('does not reconnect before the delay has passed', async () => {
    const s = setup();
    await openFirst();
    FakeWebSocket.last.serverClose(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(249);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(FakeWebSocket.instances).toHaveLength(2);
    s.stream.close();
  });

  it('calls onResync after every successful reconnect, not after the first connect', async () => {
    const s = setup();
    await openFirst();
    expect(s.resyncs).toEqual([]);
    FakeWebSocket.last.serverClose(1006);
    await vi.advanceTimersByTimeAsync(300);
    FakeWebSocket.last.open();
    expect(s.resyncs).toEqual([]); // wait for hello
    FakeWebSocket.last.hello();
    expect(s.resyncs).toEqual(['reconnect']);
    await vi.advanceTimersByTimeAsync(6000); // stable, outside the resync window
    FakeWebSocket.last.serverClose(1001);
    await vi.advanceTimersByTimeAsync(300);
    FakeWebSocket.last.open();
    FakeWebSocket.last.hello();
    expect(s.resyncs).toEqual(['reconnect', 'reconnect']);
    s.stream.close();
  });

  it('resets the backoff after a successful reconnect', async () => {
    const s = setup();
    await openFirst();
    for (let i = 0; i < 3; i++) {
      FakeWebSocket.last.serverClose(1006);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    FakeWebSocket.last.open();
    FakeWebSocket.last.hello();
    await vi.advanceTimersByTimeAsync(5001); // stable
    FakeWebSocket.last.serverClose(1006);
    await flush();
    expect(s.statuses.at(-1)).toEqual({ state: 'reconnecting', attempt: 1, nextInMs: 250 });
    s.stream.close();
  });

  it('1013 reconnects and reports slow_consumer', async () => {
    const s = setup();
    await openFirst();
    FakeWebSocket.last.serverClose(1013, 'slow consumer');
    await vi.advanceTimersByTimeAsync(300);
    FakeWebSocket.last.open();
    FakeWebSocket.last.hello();
    expect(s.resyncs).toEqual(['slow_consumer']);
    s.stream.close();
  });

  it('1008 refreshes the connection before reconnecting, without waiting', async () => {
    const s = setup({ tokens: ['old-token', 'new-token'] });
    await openFirst();
    expect(FakeWebSocket.last.protocols[1]).toBe('frapto.token.old-token');
    FakeWebSocket.last.serverClose(1008, 'token rotated');
    await flush();
    expect(s.src.refreshes).toBe(1);
    expect(FakeWebSocket.instances).toHaveLength(2); // no timer needed
    expect(FakeWebSocket.last.protocols[1]).toBe('frapto.token.new-token');
    FakeWebSocket.last.open();
    FakeWebSocket.last.hello();
    expect(s.resyncs).toEqual(['token_rotated']);
    s.stream.close();
  });

  it('reports relay_down when the REST probe fails and recovers when it succeeds', async () => {
    const s = setup({
      answers: [
        () => Promise.reject(new TypeError('fetch failed')),
        () => Promise.reject(new TypeError('fetch failed')),
        json(200, { status: 'ok' }),
        deepOk(),
      ],
    });
    await flush();
    FakeWebSocket.last.serverClose(1006); // handshake never completed
    await flush();
    expect(s.statuses.at(-1)).toEqual({ state: 'relay_down' });
    await vi.advanceTimersByTimeAsync(300);
    FakeWebSocket.last.serverClose(1006);
    await flush();
    expect(s.statuses.at(-1)).toEqual({ state: 'relay_down' });
    await vi.advanceTimersByTimeAsync(10_000);
    FakeWebSocket.last.open();
    FakeWebSocket.last.hello();
    expect(s.statuses.at(-1)).toEqual({ state: 'open' });
    expect(s.resyncs).toEqual(['reconnect']);
    s.stream.close();
  });

  it('keeps reconnecting when the relay answers REST but the handshake fails', async () => {
    const s = setup({ answers: [json(200, { status: 'ok' }), deepOk()] });
    await flush();
    FakeWebSocket.last.serverClose(1006);
    await flush();
    expect(s.statuses.at(-1)?.state).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(300);
    expect(FakeWebSocket.instances).toHaveLength(2);
    s.stream.close();
  });

  it('reports auth_failed and stops retrying after a failed refresh', async () => {
    const s = setup({
      tokens: ['t1', 't2'],
      answers: [json(200, { status: 'ok' }), problem(401)],
    });
    await flush();
    FakeWebSocket.last.serverClose(1006);
    await flush();
    await flush();
    expect(s.src.refreshes).toBe(1); // exactly one refresh attempt (inside the REST layer)
    expect(s.statuses.at(-1)).toEqual({ state: 'auth_failed' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    s.stream.close();
  });

  it('retry() resumes after auth_failed', async () => {
    const s = setup({
      answers: [json(200, { status: 'ok' }), problem(401), problem(401)],
    });
    await flush();
    FakeWebSocket.last.serverClose(1006);
    await flush();
    await flush();
    expect(s.stream.status).toEqual({ state: 'auth_failed' });
    s.stream.retry();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(s.statuses.at(-1)).toEqual({ state: 'connecting' });
    FakeWebSocket.last.open();
    FakeWebSocket.last.hello();
    expect(s.stream.status).toEqual({ state: 'open' });
    expect(s.resyncs).toEqual(['reconnect']);
    s.stream.close();
  });

  it('never sends a frame', async () => {
    const s = setup();
    await openFirst();
    FakeWebSocket.last.message({ seq: 2, type: 'config.reloaded', ts: 't', data: {} });
    s.stream.close();
    expect(FakeWebSocket.instances.every((w) => w.sent.length === 0)).toBe(true);
  });

  it('close() cancels timers and does not reconnect', async () => {
    const s = setup();
    await openFirst();
    const ws = FakeWebSocket.last;
    ws.serverClose(1006);
    await flush();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    s.stream.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('close() closes an open socket and ignores its late events', async () => {
    const s = setup();
    await openFirst();
    const ws = FakeWebSocket.last;
    s.stream.close();
    expect(ws.closeCalls).toHaveLength(1);
    const before = s.statuses.length;
    ws.serverClose(1000);
    ws.message({ seq: 9, type: 'config.reloaded', ts: 't', data: {} });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(s.events).toHaveLength(0);
    expect(s.statuses.length).toBe(before);
  });

  it('close() before the connection details arrive opens nothing', async () => {
    const s = setup();
    s.stream.close();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('ignores malformed frames without throwing', async () => {
    const s = setup();
    await openFirst();
    const ws = FakeWebSocket.last;
    for (const bad of [
      'not json',
      '{"seq":',
      'null',
      '42',
      '[]',
      {},
      { seq: 'x', type: 'config.reloaded', ts: 't', data: {} },
      { seq: 1, type: 5, ts: 't', data: {} },
      new ArrayBuffer(4),
    ]) {
      expect(() =>
        bad instanceof ArrayBuffer ? ws.onmessage?.({ data: bad }) : ws.message(bad),
      ).not.toThrow();
    }
    expect(s.events).toEqual([]);
    expect(s.stream.status).toEqual({ state: 'open' });
    s.stream.close();
  });

  it('never puts the token in a status, an event or the REST probe URL', async () => {
    const s = setup();
    await flush();
    FakeWebSocket.last.serverClose(1006);
    await flush();
    expect(JSON.stringify(s.statuses)).not.toContain(TOKEN);
    expect(s.f.calls.every((c) => !c.url.includes(TOKEN))).toBe(true);
    expect(s.f.calls[0]?.url).toBe(`${BASE}/admin/v1/health`);
    s.stream.close();
  });

  it('does not reset the backoff on hello alone: a server that drops right after hello backs off', async () => {
    const s = setup();
    await openFirst();
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      FakeWebSocket.last.serverClose(1013, 'slow consumer');
      await flush();
      const st = s.statuses.at(-1)!;
      if (st.state === 'reconnecting') delays.push(st.nextInMs);
      await vi.advanceTimersByTimeAsync(10_000 - 0);
      FakeWebSocket.last.open();
      FakeWebSocket.last.hello();
    }
    expect(delays).toEqual([250, 500, 1000, 2000]);
    s.stream.close();
  });

  it('rate-limits onResync for a 1013 loop and flushes it once the socket is stable', async () => {
    const s = setup();
    await openFirst();
    await vi.advanceTimersByTimeAsync(6000);
    for (let i = 0; i < 3; i++) {
      FakeWebSocket.last.serverClose(1013);
      await vi.advanceTimersByTimeAsync(1500);
      FakeWebSocket.last.open();
      FakeWebSocket.last.hello();
    }
    // first reconnect resyncs at once; the next two inside the 5s window are held back
    expect(s.resyncs).toEqual(['slow_consumer']);
    await vi.advanceTimersByTimeAsync(5001);
    expect(s.resyncs).toEqual(['slow_consumer', 'slow_consumer']);
    s.stream.close();
  });

  it('1008 without a prior hello backs off instead of reconnecting at once', async () => {
    const s = setup();
    await flush();
    for (let i = 0; i < 5; i++) {
      FakeWebSocket.last.serverClose(1008, 'token rotated');
      await flush();
    }
    expect(FakeWebSocket.instances).toHaveLength(1); // waiting for the backoff timer
    await vi.advanceTimersByTimeAsync(300);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.last.serverClose(1008);
    await flush();
    await vi.advanceTimersByTimeAsync(300);
    expect(FakeWebSocket.instances).toHaveLength(2); // second delay is 500ms
    await vi.advanceTimersByTimeAsync(300);
    expect(FakeWebSocket.instances).toHaveLength(3);
    s.stream.close();
  });

  it('1008 after hello reconnects at once only once per window', async () => {
    const s = setup();
    await openFirst();
    FakeWebSocket.last.serverClose(1008);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.last.open();
    FakeWebSocket.last.hello();
    FakeWebSocket.last.serverClose(1008); // again within the window
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(FakeWebSocket.instances).toHaveLength(3);
    s.stream.close();
  });

  it('a failed refresh on 1008 backs off and reports relay_down', async () => {
    const s = setup({ answers: [() => Promise.reject(new TypeError('fetch failed'))] });
    await openFirst();
    s.src.refresh = () => Promise.reject(new Error('relay.json unreadable'));
    FakeWebSocket.last.serverClose(1008);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(s.statuses.at(-1)).toEqual({ state: 'relay_down' });
    await vi.advanceTimersByTimeAsync(300);
    expect(FakeWebSocket.instances).toHaveLength(2);
    s.stream.close();
  });

  it('keeps relay_down without flicker across repeated failed handshakes', async () => {
    const s = setup({ answers: [() => Promise.reject(new TypeError('fetch failed'))] });
    await flush();
    FakeWebSocket.last.serverClose(1006);
    await flush();
    const n = s.statuses.length;
    await vi.advanceTimersByTimeAsync(300);
    FakeWebSocket.last.serverClose(1006);
    await flush();
    expect(s.statuses.slice(n).map((x) => x.state)).toEqual([]);
    expect(s.statuses.at(-1)).toEqual({ state: 'relay_down' });
    s.stream.close();
  });

  it('applies a slow probe result even after the backoff timer started another attempt', async () => {
    let release: (r: Response) => void = () => {};
    const slow = () => new Promise<Response>((r) => (release = r));
    const s = setup({ answers: [slow, problem(401)] });
    await flush();
    FakeWebSocket.last.serverClose(1006);
    await vi.advanceTimersByTimeAsync(4000);
    // the timer waited for the probe: no second socket (token not sent again) yet
    expect(FakeWebSocket.instances).toHaveLength(1);
    release(json(200, { status: 'ok' }));
    await flush();
    expect(s.statuses.at(-1)).toEqual({ state: 'auth_failed' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    s.stream.close();
  });

  it('times out a hanging REST probe', async () => {
    const hang = () => new Promise<Response>(() => {});
    const s = setup({ answers: [hang] });
    await flush();
    FakeWebSocket.last.serverClose(1006);
    await vi.advanceTimersByTimeAsync(5001);
    expect(s.statuses.at(-1)).toEqual({ state: 'relay_down' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    s.stream.close();
  });

  it('drops a probe result that arrives after close()', async () => {
    let release: (r: Response) => void = () => {};
    const s = setup({ answers: [() => new Promise<Response>((r) => (release = r)), problem(401)] });
    await flush();
    FakeWebSocket.last.serverClose(1006);
    await flush();
    const n = s.statuses.length;
    s.stream.close();
    release(json(200, { status: 'ok' }));
    await flush();
    expect(s.statuses.length).toBe(n);
  });

  it('ignores late events from the old socket after retry()', async () => {
    const s = setup();
    await openFirst();
    const old = FakeWebSocket.last;
    s.stream.retry();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    old.message({ seq: 5, type: 'config.reloaded', ts: 't', data: {} });
    old.serverClose(1006);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.events).toEqual([]);
    expect(FakeWebSocket.instances).toHaveLength(2);
    s.stream.close();
  });

  it('retry() from protocol_error reconnects, and retry() with a pending timer connects once', async () => {
    const s = setup();
    await flush();
    FakeWebSocket.last.open('frapto.token.x');
    expect(s.stream.status).toEqual({ state: 'protocol_error' });
    s.stream.retry();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.last.serverClose(1006);
    await flush();
    s.stream.retry(); // a reconnect timer is pending
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
    s.stream.close();
  });

  it('URL-encodes the types filter', async () => {
    setup({ types: ['a b' as EventType] });
    await flush();
    expect(FakeWebSocket.last.url).toContain('?types=a%20b');
  });
});
