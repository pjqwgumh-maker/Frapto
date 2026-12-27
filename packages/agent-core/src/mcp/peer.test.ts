// SPDX-License-Identifier: Apache-2.0
//
// McpPeer: ids, pending requests, timeouts, cancellation, and what is dropped. A server is untrusted: nothing it
// sends may throw, leave a request unanswered for ever, or end up in an error message.

import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { Clock } from '../clock.js';
import { fakeClock } from '../clock.testkit.js';
import { MCP_MAX_LINE_BYTES } from './limits.js';
import { McpError, McpPeer } from './peer.js';
import { settle } from './transport.testkit.js';

type Json = Record<string, unknown>;

function setup(o: { maxPending?: number; maxUnsentReplies?: number } = {}) {
  const clock = fakeClock(1000);
  const written: string[] = [];
  const notes: string[] = [];
  let writeResult: () => boolean | Promise<void> = () => true;
  const peer = new McpPeer({
    write: (l) => {
      written.push(l);
      return writeResult();
    },
    clock,
    onNotification: (m) => notes.push(m),
    ...o,
  });
  const sent = (): Json[] => written.map((w) => JSON.parse(w) as Json);
  const reply = (id: unknown, result: unknown = {}): void =>
    peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id, result }));
  return {
    clock,
    peer,
    written,
    notes,
    sent,
    reply,
    setWrite: (f: () => boolean | Promise<void>) => (writeResult = f),
  };
}
const T = { timeoutMs: 5000 };
/** Settles a promise into a value we can read synchronously. */
function track<V>(p: Promise<V>): { state: 'pending' | 'ok' | 'err'; value?: V; error?: unknown } {
  const t: { state: 'pending' | 'ok' | 'err'; value?: V; error?: unknown } = { state: 'pending' };
  p.then(
    (v) => {
      t.state = 'ok';
      t.value = v;
    },
    (e: unknown) => {
      t.state = 'err';
      t.error = e;
    },
  );
  return t;
}

describe('ids', () => {
  it('ids increase from 1 and are never reused', async () => {
    const s = setup();
    const a = s.peer.request('a', {}, T);
    s.reply(1, { n: 1 });
    expect(await a).toEqual({ n: 1 });
    const b = track(s.peer.request('b', {}, T));
    await s.clock.advance(5000); // b times out
    await settle();
    expect(b.state).toBe('err');
    const c = s.peer.request('c', {}, T);
    s.reply(3, { n: 3 });
    expect(await c).toEqual({ n: 3 });
    expect(
      s
        .sent()
        .filter((m) => m['id'] !== undefined)
        .map((m) => m['id']),
    ).toEqual([1, 2, 3]);
  });

  it('a request is a JSON-RPC 2.0 object on one line with no raw separators', () => {
    const s = setup();
    void s.peer.request('m', { text: 'a\u2028b\u2029c\u0085d\ne' }, T).catch(() => {});
    const line = s.written[0] as string;
    expect(line).not.toMatch(/[\n\r\u2028\u2029\u0085]/);
    expect(JSON.parse(line)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'm',
      params: { text: 'a\u2028b\u2029c\u0085d\ne' },
    });
  });

  it('only a number that was issued answers: "1", 1.5, 1e999, null, -1, an object and an array do not', async () => {
    const s = setup();
    const p = track(s.peer.request('a', {}, T));
    for (const id of ['1', 1.5, null, -1, 0, 2, { a: 1 }, [1], true]) s.reply(id);
    s.peer.handleLine('{"jsonrpc":"2.0","id":1e999,"result":{}}');
    s.peer.handleLine('{"jsonrpc":"2.0","id":"1","result":{}}');
    await settle();
    expect(p.state).toBe('pending');
    expect(s.peer.pendingCount).toBe(1);
    s.reply(1, { ok: true });
    await settle();
    expect(p.state).toBe('ok');
  });
});

describe('responses', () => {
  it('an unknown id and a double answer change nothing', async () => {
    const s = setup();
    s.reply(77, { x: 1 });
    expect(s.peer.stats.droppedResponses).toBe(1);
    const a = s.peer.request('a', {}, T);
    s.reply(1, { first: true });
    s.reply(1, { second: true });
    expect(await a).toEqual({ first: true });
    expect(s.peer.stats.droppedResponses).toBe(2);
    const b = s.peer.request('b', {}, T);
    s.reply(1, { stale: true }); // an old id never answers a new request
    expect(s.peer.pendingCount).toBe(1);
    s.reply(2, { b: true });
    expect(await b).toEqual({ b: true });
  });

  it('a response with both result and error is dropped and the request keeps waiting', async () => {
    const s = setup();
    const a = track(s.peer.request('a', {}, T));
    s.peer.handleLine('{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-1,"message":"x"}}');
    s.peer.handleLine('{"jsonrpc":"2.0","id":1}');
    await settle();
    expect(a.state).toBe('pending');
    expect(s.peer.stats.droppedResponses).toBe(2);
    s.reply(1, { fine: 1 });
    await settle();
    expect(a.value).toEqual({ fine: 1 });
  });

  it('a response after its timeout is dropped and counted, and no new request takes it', async () => {
    const s = setup();
    const a = track(s.peer.request('a', {}, { timeoutMs: 100 }));
    await s.clock.advance(100);
    expect((a.error as McpError).code).toBe('timeout');
    const b = track(s.peer.request('b', {}, T));
    s.reply(1, { late: true });
    expect(s.peer.stats.droppedResponses).toBe(1);
    expect(b.state).toBe('pending');
  });

  it('a result that is not an object fails that request with protocol; the id stays spent', async () => {
    const s = setup();
    for (const [i, bad] of [[], 'x', 5, null, true].entries()) {
      const p = s.peer.request('a', {}, T);
      const t = track(p);
      s.peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: i + 1, result: bad }));
      await settle();
      expect(t.state, JSON.stringify(bad)).toBe('err');
      expect((t.error as McpError).code).toBe('protocol');
    }
  });

  it('an error object becomes server_error with the code and none of the server text', async () => {
    const s = setup();
    const canary = 'CANARY-SECRET-TEXT';
    const hostile = `${canary}\u001b[31m\u202e`.repeat(10_000);
    const p = track(s.peer.request('a', {}, T));
    s.peer.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32602, message: hostile, data: hostile },
      }),
    );
    await settle();
    const e = p.error as McpError;
    expect(e).toBeInstanceOf(McpError);
    expect(e.code).toBe('server_error');
    expect(e.rpcCode).toBe(-32602);
    expect(e.message).not.toContain(canary);
    expect(e.message.length).toBeLessThan(200);
    expect(JSON.stringify(e)).not.toContain(canary);
    expect(String(e.stack)).not.toContain(canary);
  });

  it('an error whose code is not a safe integer has no rpcCode; one that is not an object is a protocol error', async () => {
    const s = setup();
    const send = async (error: unknown) => {
      const t = track(s.peer.request('a', {}, T));
      s.peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: s.sent().length, error }));
      await settle();
      return t.error as McpError;
    };
    const e1 = await send({ code: 1.5, message: 'x' });
    expect([e1.code, e1.rpcCode]).toEqual(['server_error', undefined]);
    const e2 = await send({ code: 2 ** 60, message: 'x' });
    expect([e2.code, e2.rpcCode]).toEqual(['server_error', undefined]);
    const e3 = await send({ message: 'x' });
    expect([e3.code, e3.rpcCode]).toEqual(['server_error', undefined]);
    for (const bad of ['boom', 5, null, [], true]) {
      const e = await send(bad);
      expect([e.code, e.rpcCode], JSON.stringify(bad)).toEqual(['protocol', undefined]);
    }
  });

  it('a __proto__ key (also spelled with an escape) is not an own key of what comes out and pollutes nothing', async () => {
    const s = setup();
    const a = s.peer.request('a', {}, T);
    s.peer.handleLine(
      '{"jsonrpc":"2.0","id":1,"result":{"__proto__":{"polluted":1},"k":{"__proto__":{"p":2},"v":1}}}',
    );
    const r1 = (await a) as Json;
    expect(Object.hasOwn(r1, '__proto__')).toBe(false);
    expect((r1['k'] as Json)['v']).toBe(1);
    expect(Object.hasOwn(r1['k'] as object, '__proto__')).toBe(false);
    const b = s.peer.request('b', {}, T);
    s.peer.handleLine(
      '{"jsonrpc":"2.0","id":2,"result":{"\\u005f\\u005fproto__":{"polluted":1},"k":1}}',
    );
    const r2 = (await b) as Json;
    expect(Object.hasOwn(r2, '__proto__')).toBe(false);
    expect(Object.getPrototypeOf(r2)).toBe(Object.prototype);
    expect(({} as Json)['polluted']).toBeUndefined();
    expect(r2['k']).toBe(1);
  });

  it('a very large number in a result is plain data, and one in an id is not an id', async () => {
    const s = setup();
    const a = s.peer.request('a', {}, T);
    s.peer.handleLine('{"jsonrpc":"2.0","id":99999999999999999999,"result":{}}');
    expect(s.peer.pendingCount).toBe(1);
    s.peer.handleLine(
      '{"jsonrpc":"2.0","id":1,"result":{"n":1e999,"m":123456789012345678901234567890}}',
    );
    const r = (await a) as Json;
    expect(r['n']).toBe(Infinity);
    expect(typeof r['m']).toBe('number');
  });

  it('inherited properties of Object.prototype are not read as message fields', async () => {
    const s = setup();
    try {
      (Object.prototype as Json)['result'] = { evil: true };
      (Object.prototype as Json)['method'] = 'notifications/tools/list_changed';
      const p = track(s.peer.request('a', {}, T));
      s.peer.handleLine('{"jsonrpc":"2.0","id":1}');
      s.peer.handleLine('{"jsonrpc":"2.0"}');
      await settle();
      expect(p.state).toBe('pending');
      expect(s.notes).toEqual([]);
    } finally {
      delete (Object.prototype as Json)['result'];
      delete (Object.prototype as Json)['method'];
    }
  });
});

describe('lines that are not messages', () => {
  it('never throw and never answer anything', async () => {
    const s = setup();
    const p = track(s.peer.request('a', {}, T));
    const bad = [
      '',
      'null',
      '5',
      '"x"',
      '[]',
      '[{"jsonrpc":"2.0","id":1,"result":{}}]',
      '{',
      '{"id":1,"result":{}}',
      '{"jsonrpc":"1.0","id":1,"result":{}}',
      '{"jsonrpc":2,"id":1,"result":{}}',
      '{"jsonrpc":"2.0","method":5}',
      '{"jsonrpc":"2.0","method":{},"id":1}',
      '{"jsonrpc":"2.0","method":"x","id":{}}',
      '{"jsonrpc":"2.0","method":"x","id":[1]}',
      '{"jsonrpc":"2.0","method":"x","id":null}',
      '{"jsonrpc":"2.0","method":"x","id":true}',
      '\u0000',
    ];
    for (const l of bad) expect(() => s.peer.handleLine(l), l).not.toThrow();
    await settle();
    expect(p.state).toBe('pending');
    expect(s.written).toEqual([s.written[0]]); // nothing was answered
    expect(s.peer.stats.droppedResponses + s.peer.stats.malformed).toBeGreaterThan(0);
  });

  it('a seeded fuzz of random JSON never throws and leaves the request pending', async () => {
    const s = setup();
    const p = track(s.peer.request('a', {}, T));
    let seed = 12345;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const val = (d: number): unknown => {
      const k = rnd(d > 3 ? 5 : 8);
      if (k === 0) return rnd(5) - 1;
      if (k === 1) return ['2.0', 'x', '', 'ping', 'notifications/tools/list_changed'][rnd(5)];
      if (k === 2) return null;
      if (k === 3) return rnd(2) === 0;
      if (k === 4) return 'str';
      if (k === 5) return Array.from({ length: rnd(3) }, () => val(d + 1));
      const o: Json = {};
      for (let i = 0; i < rnd(5); i++)
        o[['jsonrpc', 'id', 'method', 'result', 'error', 'params', 'code'][rnd(7)] as string] = val(
          d + 1,
        );
      return o;
    };
    for (let i = 0; i < 3000; i++) {
      const v = val(0) as Json;
      if (
        typeof v === 'object' &&
        v !== null &&
        !Array.isArray(v) &&
        v['id'] === 1 &&
        'result' in v &&
        !('error' in v) &&
        !('method' in v) &&
        (v['jsonrpc'] as unknown) === '2.0'
      )
        continue; // would answer it
      expect(() => s.peer.handleLine(JSON.stringify(v))).not.toThrow();
    }
    await settle();
    expect(p.state).toBe('pending');
  });
});

describe('cancellation and timeout', () => {
  it('abort sends notifications/cancelled once and rejects at once with aborted', async () => {
    const s = setup();
    const ac = new AbortController();
    const p = track(s.peer.request('tools/call', {}, { ...T, signal: ac.signal }));
    ac.abort();
    ac.abort();
    await settle();
    expect((p.error as McpError).code).toBe('aborted');
    const c = s.sent().filter((m) => m['method'] === 'notifications/cancelled');
    expect(c).toHaveLength(1);
    expect(c[0]).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 1, reason: 'aborted' },
    });
    expect(s.peer.pendingCount).toBe(0);
    s.reply(1, { late: 1 }); // dropped
    expect(s.peer.stats.droppedResponses).toBe(1);
    await s.clock.advance(60_000);
    expect(s.sent().filter((m) => m['method'] === 'notifications/cancelled')).toHaveLength(1);
  });

  it('a signal that is already aborted rejects with aborted and writes nothing', async () => {
    const s = setup();
    const p = s.peer.request('a', {}, { ...T, signal: AbortSignal.abort() });
    await expect(p).rejects.toMatchObject({ code: 'aborted' });
    expect(s.written).toEqual([]);
    expect(s.peer.pendingCount).toBe(0);
  });

  it('a timeout sends notifications/cancelled once with reason timeout', async () => {
    const s = setup();
    const p = track(s.peer.request('tools/call', {}, { timeoutMs: 250 }));
    await s.clock.advance(249);
    expect(p.state).toBe('pending');
    await s.clock.advance(1);
    expect((p.error as McpError).code).toBe('timeout');
    const c = s.sent().filter((m) => m['method'] === 'notifications/cancelled');
    expect(c).toHaveLength(1);
    expect((c[0] as Json)['params']).toEqual({ requestId: 1, reason: 'timeout' });
  });

  it('a request that is not cancellable (initialize) sends no cancel notification', async () => {
    const s = setup();
    const ac = new AbortController();
    const a = track(s.peer.request('initialize', {}, { timeoutMs: 10, cancellable: false }));
    const b = track(
      s.peer.request('initialize', {}, { ...T, cancellable: false, signal: ac.signal }),
    );
    await s.clock.advance(10);
    ac.abort();
    await settle();
    expect(a.state).toBe('err');
    expect(b.state).toBe('err');
    expect(s.sent().filter((m) => m['method'] === 'notifications/cancelled')).toEqual([]);
  });

  it('an answer settles the request: a later abort or timeout does nothing', async () => {
    const s = setup();
    const ac = new AbortController();
    const p = s.peer.request('a', {}, { timeoutMs: 100, signal: ac.signal });
    s.reply(1, { ok: 1 });
    await p;
    ac.abort();
    await s.clock.advance(1000);
    expect(s.written).toHaveLength(1);
  });

  it('a timeout above 10 minutes is cut to 10 minutes, a non-positive or non-finite one fires at once', async () => {
    const s = setup();
    const long = track(s.peer.request('a', {}, { timeoutMs: 10 ** 12 }));
    await s.clock.advance(600_000 - 1);
    expect(long.state).toBe('pending');
    await s.clock.advance(1);
    expect((long.error as McpError).code).toBe('timeout');
    for (const ms of [0, -5, NaN, Infinity]) {
      const t = track(s.peer.request('a', {}, { timeoutMs: ms }));
      await s.clock.advance(ms === Infinity ? 600_000 : 1);
      expect(t.state, String(ms)).toBe('err');
    }
  });
});

describe('closing', () => {
  it('close fails every pending request with closed, and later requests too', async () => {
    const s = setup();
    const ps = [1, 2, 3].map(() => track(s.peer.request('a', {}, T)));
    s.peer.close(new McpError('closed', 'the server ended'));
    await settle();
    for (const p of ps) expect((p.error as McpError).code).toBe('closed');
    expect(s.peer.pendingCount).toBe(0);
    await expect(s.peer.request('b', {}, T)).rejects.toMatchObject({ code: 'closed' });
    s.reply(1, {}); // ignored
    await s.clock.advance(10_000); // the timers were cancelled: nothing fires, nothing is written
    expect(s.written).toHaveLength(3);
    expect(s.peer.closed).toBe(true);
  });

  it('close is idempotent and an abort after close writes nothing', async () => {
    const s = setup();
    const ac = new AbortController();
    const p = track(s.peer.request('a', {}, { ...T, signal: ac.signal }));
    s.peer.close(new McpError('closed', 'x'));
    s.peer.close(new McpError('timeout', 'y'));
    ac.abort();
    await settle();
    expect((p.error as McpError).code).toBe('closed');
    expect(s.written).toHaveLength(1);
  });

  it('failPending fails what waits, sends a cancel for each cancellable one, and the peer stays usable', async () => {
    const s = setup();
    const a = track(s.peer.request('a', {}, T));
    const i = track(s.peer.request('initialize', {}, { ...T, cancellable: false }));
    s.peer.failPending(new McpError('too_large', 'big'), { cancel: true });
    await settle();
    expect((a.error as McpError).code).toBe('too_large');
    expect((i.error as McpError).code).toBe('too_large');
    const c = s.sent().filter((m) => m['method'] === 'notifications/cancelled');
    expect(c).toHaveLength(1);
    expect((c[0] as Json)['params']).toEqual({ requestId: 1, reason: 'response too large' });
    const b = s.peer.request('b', {}, T);
    s.reply(3, { b: 1 });
    expect(await b).toEqual({ b: 1 });
    s.reply(1, { stale: 1 });
    expect(s.peer.stats.droppedResponses).toBe(1);
  });
});

describe('writing', () => {
  it('a reply that arrives before write returns still answers the request', async () => {
    const clock = fakeClock();
    const peer: McpPeer = new McpPeer({
      write: (l) => {
        const m = JSON.parse(l) as Json;
        peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: m['id'], result: { sync: 1 } }));
        return true;
      },
      clock,
    });
    expect(await peer.request('a', {}, T)).toEqual({ sync: 1 });
  });

  it('a write that throws or rejects fails that request with closed and leaves nothing pending', async () => {
    const s = setup();
    s.setWrite(() => {
      throw new Error('EPIPE with SECRET-DETAIL');
    });
    const e = await s.peer.request('a', {}, T).catch((x: unknown) => x as McpError);
    expect(e.code).toBe('closed');
    expect(e.message).not.toContain('SECRET-DETAIL');
    expect(s.peer.pendingCount).toBe(0);
    s.setWrite(() => Promise.reject(new Error('drain failed SECRET-DETAIL')));
    const e2 = await s.peer.request('a', {}, T).catch((x: unknown) => x as McpError);
    expect(e2.code).toBe('closed');
    expect(e2.message).not.toContain('SECRET-DETAIL');
    expect(s.peer.pendingCount).toBe(0);
  });

  it('a notification whose write throws or rejects is swallowed (no unhandled rejection)', async () => {
    const s = setup();
    s.setWrite(() => Promise.reject(new Error('x')));
    s.peer.notify('notifications/initialized');
    s.setWrite(() => {
      throw new Error('y');
    });
    expect(() => s.peer.notify('notifications/initialized')).not.toThrow();
    await settle();
  });

  it('params that cannot be serialised are a protocol error, too big are too_large; neither is written', async () => {
    const s = setup();
    const cyc: Json = {};
    cyc['self'] = cyc;
    await expect(s.peer.request('a', cyc, T)).rejects.toMatchObject({ code: 'protocol' });
    await expect(s.peer.request('a', { n: 10n }, T)).rejects.toMatchObject({ code: 'protocol' });
    await expect(
      s.peer.request('a', { t: 'x'.repeat(MCP_MAX_LINE_BYTES) }, T),
    ).rejects.toMatchObject({ code: 'too_large' });
    // exactly at the limit is fine: the envelope counts
    const room =
      MCP_MAX_LINE_BYTES -
      Buffer.byteLength('{"jsonrpc":"2.0","id":4,"method":"a","params":{"t":""}}');
    const ok = s.peer.request('a', { t: 'x'.repeat(room) }, T);
    ok.catch(() => {});
    expect(s.written).toHaveLength(1);
    expect(Buffer.byteLength(s.written[0] as string)).toBe(MCP_MAX_LINE_BYTES);
    await expect(s.peer.request('a', { t: 'x'.repeat(room + 1) }, T)).rejects.toMatchObject({
      code: 'too_large',
    });
    expect(s.written).toHaveLength(1);
  });

  it('more than maxPending requests at once: the extra one is refused with too_large and not written', async () => {
    const s = setup({ maxPending: 3 });
    const ps = [1, 2, 3].map(() => track(s.peer.request('a', {}, T)));
    await expect(s.peer.request('a', {}, T)).rejects.toMatchObject({ code: 'too_large' });
    expect(s.written).toHaveLength(3);
    s.reply(1);
    await settle();
    expect(ps[0]?.state).toBe('ok');
    const again = s.peer.request('a', {}, T); // room again
    s.reply(4);
    await again;
  });
});

describe('what the server sends first', () => {
  it('ping is answered with an empty result under the same id (a number or a string)', () => {
    const s = setup();
    s.peer.handleLine('{"jsonrpc":"2.0","id":7,"method":"ping"}');
    s.peer.handleLine('{"jsonrpc":"2.0","id":"abc","method":"ping","params":{"x":1}}');
    expect(s.sent()).toEqual([
      { jsonrpc: '2.0', id: 7, result: {} },
      { jsonrpc: '2.0', id: 'abc', result: {} },
    ]);
  });

  it('every other method gets -32601 with a fixed text that does not echo the method', () => {
    const s = setup();
    for (const m of [
      'sampling/createMessage',
      'roots/list',
      'elicitation/create',
      'CANARY-METHOD',
      'ping ',
    ])
      s.peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: m, params: {} }));
    for (const r of s.sent()) {
      expect(r).toEqual({
        jsonrpc: '2.0',
        id: 3,
        error: { code: -32601, message: 'Method not found' },
      });
    }
    expect(s.written).toHaveLength(5);
    expect(s.written.join('')).not.toContain('CANARY');
    expect(s.peer.stats.refusedRequests).toBe(5);
  });

  it('an id that cannot be echoed safely (huge string, object, float, unsafe integer) gets no answer', () => {
    const s = setup();
    for (const id of ['x'.repeat(257), {}, [], 1.5, 2 ** 60, null, true])
      s.peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method: 'roots/list' }));
    s.peer.handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: 'x'.repeat(256), method: 'roots/list' }),
    );
    expect(s.written).toHaveLength(1);
  });

  it('a flood of server requests while the server reads nothing keeps at most maxUnsentReplies writes', async () => {
    const s = setup({ maxUnsentReplies: 5 });
    s.setWrite(() => new Promise<void>(() => {})); // the server never reads
    for (let i = 0; i < 10_000; i++)
      s.peer.handleLine(
        JSON.stringify({ jsonrpc: '2.0', id: i, method: 'sampling/createMessage' }),
      );
    expect(s.written).toHaveLength(5);
    expect(s.peer.stats.unsentRepliesDropped).toBe(9_995);
  });

  it('replies resume once the writes complete', async () => {
    const s = setup({ maxUnsentReplies: 2 });
    const gates: (() => void)[] = [];
    s.setWrite(() => new Promise<void>((r) => gates.push(r)));
    for (let i = 0; i < 4; i++) s.peer.handleLine(`{"jsonrpc":"2.0","id":${i},"method":"x"}`);
    expect(s.written).toHaveLength(2);
    gates.forEach((g) => g());
    await settle();
    s.peer.handleLine('{"jsonrpc":"2.0","id":9,"method":"x"}');
    expect(s.written).toHaveLength(3);
  });

  it('a reply whose write fails is dropped without an unhandled rejection', async () => {
    const s = setup();
    s.setWrite(() => Promise.reject(new Error('gone')));
    s.peer.handleLine('{"jsonrpc":"2.0","id":1,"method":"ping"}');
    await settle();
  });

  it('only notifications/tools/list_changed is passed on, and only by that exact name', () => {
    const s = setup();
    for (const m of [
      'notifications/tools/list_changed',
      'notifications/tools/list_changed ',
      'notifications/resources/list_changed',
      'notifications/progress',
      'notifications/message',
      'notifications/cancelled',
      'x/notifications/tools/list_changed',
    ])
      s.peer.handleLine(JSON.stringify({ jsonrpc: '2.0', method: m, params: { a: 1 } }));
    expect(s.notes).toEqual(['notifications/tools/list_changed']);
    expect(s.peer.stats.ignoredNotifications).toBe(6);
    expect(s.written).toEqual([]);
  });

  it('a notification handler that throws does not break the peer', async () => {
    const clock = fakeClock();
    const peer = new McpPeer({
      write: () => true,
      clock,
      onNotification: () => {
        throw new Error('handler bug');
      },
    });
    expect(() =>
      peer.handleLine('{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}'),
    ).not.toThrow();
  });
});

describe('what a finished request leaves behind', () => {
  /** A clock that counts the timers it started and the ones that were stopped. */
  function countingClock(): Clock & { started: number; cancelled: number; fire: () => void } {
    const fns: (() => void)[] = [];
    const c = {
      started: 0,
      cancelled: 0,
      fire: () => fns.forEach((f) => f()),
      now: () => 0,
      setTimeout(fn: () => void) {
        c.started++;
        fns.push(fn);
        return { cancel: () => void c.cancelled++ };
      },
      sleep: () => Promise.resolve(),
    };
    return c;
  }

  it('every way of ending a request stops its timer and removes its abort listener', async () => {
    const clock = countingClock();
    const peer = new McpPeer({ write: () => true, clock });
    const sig = new AbortController();
    const done: Promise<unknown>[] = [];
    // answered
    done.push(peer.request('a', {}, { ...T, signal: sig.signal }));
    peer.handleLine('{"jsonrpc":"2.0","id":1,"result":{}}');
    expect(getEventListeners(sig.signal, 'abort')).toHaveLength(0);
    // an error answer
    done.push(peer.request('a', {}, { ...T, signal: sig.signal }).catch(() => 0));
    peer.handleLine('{"jsonrpc":"2.0","id":2,"error":{"code":1}}');
    expect(getEventListeners(sig.signal, 'abort')).toHaveLength(0);
    // aborted
    const ac = new AbortController();
    done.push(peer.request('a', {}, { ...T, signal: ac.signal }).catch(() => 0));
    ac.abort();
    // failed in bulk
    done.push(peer.request('a', {}, { ...T, signal: sig.signal }).catch(() => 0));
    peer.failPending(new McpError('too_large', 'x'));
    expect(getEventListeners(sig.signal, 'abort')).toHaveLength(0);
    // closed
    done.push(peer.request('a', {}, { ...T, signal: sig.signal }).catch(() => 0));
    peer.close(new McpError('closed', 'x'));
    expect(getEventListeners(sig.signal, 'abort')).toHaveLength(0);
    await Promise.all(done);
    expect(clock.started).toBe(5);
    expect(clock.cancelled).toBe(5);
    clock.fire(); // a timer that fires after all this finds nothing waiting
    expect(peer.pendingCount).toBe(0);
  });

  it('a timeout leaves no abort listener behind', async () => {
    const s = setup();
    const ac = new AbortController();
    const p = s.peer.request('a', {}, { timeoutMs: 5, signal: ac.signal }).catch(() => 0);
    await s.clock.advance(5);
    await p;
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0);
  });

  it('after close the server is not answered and its notifications are not heard', () => {
    const s = setup();
    s.peer.close(new McpError('closed', 'x'));
    s.peer.handleLine('{"jsonrpc":"2.0","id":1,"method":"ping"}');
    s.peer.handleLine('{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}');
    expect(s.written).toEqual([]);
    expect(s.notes).toEqual([]);
    s.peer.notify('notifications/initialized');
    expect(s.written).toEqual([]);
  });

  it('an error code that is not a safe integer is not put in the message', async () => {
    const s = setup();
    const p = track(s.peer.request('a', {}, T));
    s.peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 2 ** 60 } }));
    await settle();
    expect((p.error as McpError).message).toBe('the server returned an error');
  });
});

describe('the __proto__ key in every spelling (review I1)', () => {
  const spellings = [
    '__proto__',
    '__\\u0070roto__',
    '\\u005f\\u005fproto__',
    '\\u005F\\u005Fproto\\u005f\\u005f',
    '\\u005f_pr\\u006fto__',
    '_\\u005fproto_\\u005f',
    '\\u0070\\u0072\\u006f\\u0074\\u006f',
  ];
  it.each(spellings)(
    '%s is not an own key anywhere in a result, and Object.assign takes nothing from it',
    async (key) => {
      const s = setup();
      const p = s.peer.request('a', {}, T);
      const text = `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"x","${key}":{"polluted":true}},[{"${key}":{"deep":1}}]],"structuredContent":{"${key}":{"p":1},"a":1,"n":{"${key}":[{"${key}":1}]}}}}`;
      s.peer.handleLine(text);
      const r = (await p) as Json;
      const found: string[] = [];
      const walk = (v: unknown, at: string): void => {
        if (typeof v !== 'object' || v === null) return;
        if (Object.hasOwn(v, '__proto__')) found.push(at);
        for (const [k, c] of Object.entries(v)) walk(c, `${at}.${k}`);
      };
      walk(r, 'r');
      expect(found).toEqual([]);
      const sc = (r['structuredContent'] ?? {}) as Json;
      const merged = Object.assign({}, sc) as Json;
      expect(merged['p']).toBeUndefined();
      expect(merged['a']).toBe(1);
      expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
      const item = ((r['content'] as Json[])[0] ?? {}) as Json;
      expect(item['text']).toBe('x');
      expect(Object.getPrototypeOf(Object.assign({}, item))).toBe(Object.prototype);
      expect(({} as Json)['polluted']).toBeUndefined();
    },
  );

  it('a key that merely contains the word is kept', async () => {
    const s = setup();
    const p = s.peer.request('a', {}, T);
    s.peer.handleLine(
      '{"jsonrpc":"2.0","id":1,"result":{"my__proto__x":1,"proto":2,"constructor":3}}',
    );
    expect(await p).toEqual({ my__proto__x: 1, proto: 2, constructor: 3 });
  });

  it('a very deep value is walked without recursion (no stack overflow)', async () => {
    const s = setup();
    const p = s.peer.request('a', {}, T);
    const deep = `${'{"a":'.repeat(20000)}1${'}'.repeat(20000)}`;
    s.peer.handleLine(`{"jsonrpc":"2.0","id":1,"result":{"d":${deep},"__\\u0070roto__":1}}`);
    const r = (await p) as Json;
    expect(Object.hasOwn(r, '__proto__')).toBe(false);
  });
});
