// SPDX-License-Identifier: Apache-2.0
// The JSON-RPC peer, tested as a state machine with a fake clock and a recording `write`. The peer talks to an
// UNTRUSTED process, so most tests are about what it must NOT do: answer a notification or a response, echo input,
// call a handler with something unvalidated, answer twice, keep a request after the end, or look a method name up in
// an object. Nothing here depends on the wall clock: time moves only when a test says so.
import { getEventListeners } from 'node:events';
import { describe, expect, test } from 'vitest';
import { RPC_ERRORS, RpcClosedError, RpcError, RpcTimeoutError } from './errors';
import type { SendResult } from './framing';
import {
  isValidRequestId,
  RpcPeer,
  type MethodSpec,
  type NotificationSpec,
  type PeerFatalReason,
  type RequestContext,
  type RpcPeerOptions,
} from './jsonrpc';
import { DEFAULT_REQUEST_TIMEOUT_MS } from './limits';
import { deferred, FakeClock, flush, outcome } from './jsonrpc.testkit';
import { s } from './schema';

// A frame is read back from the wire as plain JSON of unknown shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Obj = Record<string, any>;

const CANARY = 'CANARY-7f3a91';

// ---------- the rig ----------

type Handler = (params: unknown, ctx: RequestContext) => Promise<unknown>;
interface Sent {
  msg: Obj;
  droppable: boolean;
}

interface Rig {
  peer: RpcPeer;
  clock: FakeClock;
  sent: Sent[];
  calls: { method: string; params: unknown; ctx: RequestContext }[];
  notes: { method: string; params: unknown }[];
  fatals: PeerFatalReason[];
  handlers: Map<string, Handler>;
  writeResult: { value: SendResult | ((msg: Obj, o?: { droppable?: boolean }) => SendResult) };
  line(v: unknown): void;
  text(t: string): void;
  frames(): Obj[];
}

function rig(over: Partial<RpcPeerOptions> = {}): Rig {
  const clock = new FakeClock();
  const sent: Sent[] = [];
  const calls: Rig['calls'] = [];
  const notes: Rig['notes'] = [];
  const fatals: PeerFatalReason[] = [];
  const handlers = new Map<string, Handler>();
  const writeResult: Rig['writeResult'] = { value: 'written' };
  const peer = new RpcPeer({
    role: 'server',
    write: (msg, o) => {
      sent.push({ msg: msg as Obj, droppable: o?.droppable === true });
      const w = writeResult.value;
      return typeof w === 'function' ? w(msg as Obj, o) : w;
    },
    onRequest: (method, params, ctx) => {
      calls.push({ method, params, ctx });
      const h = handlers.get(method);
      if (h === undefined)
        return Promise.reject(
          new RpcError(RPC_ERRORS.methodNotFound, { code: 'method_not_found' }),
        );
      return h(params, ctx);
    },
    onNotification: (method, params) => {
      notes.push({ method, params });
    },
    limits: { maxInflight: 4, maxPendingOutbound: 4, maxConsecutiveErrors: 1000 },
    onFatal: (reason) => {
      fatals.push(reason);
    },
    clock,
    ...over,
  });
  return {
    peer,
    clock,
    sent,
    calls,
    notes,
    fatals,
    handlers,
    writeResult,
    line: (v) => peer.receive({ kind: 'line', text: JSON.stringify(v) }),
    text: (t) => peer.receive({ kind: 'line', text: t }),
    frames: () => sent.map((x) => x.msg),
  };
}

const REQ = { jsonrpc: '2.0', method: 'echo' } as const;
const err = (id: unknown, code: number, message: string, data?: unknown): Obj => ({
  jsonrpc: '2.0',
  id,
  error: data === undefined ? { code, message } : { code, message, data },
});

function echoRig(over: Partial<RpcPeerOptions> = {}): Rig {
  const r = rig(over);
  r.handlers.set('echo', (params) => Promise.resolve({ got: params }));
  return r;
}

function nest(containers: number): unknown {
  let v: unknown = 1;
  for (let i = 0; i < containers; i++) v = { a: v };
  return v;
}

// ---------- requests ----------

describe('requests', () => {
  test('a request gets its result with the same id', async () => {
    const r = echoRig();
    r.line({ ...REQ, id: 7, params: { a: 1 } });
    r.line({ ...REQ, id: 'abc' });
    await flush();
    expect(r.frames()).toEqual([
      { jsonrpc: '2.0', id: 7, result: { got: { a: 1 } } },
      { jsonrpc: '2.0', id: 'abc', result: { got: {} } },
    ]);
    expect(r.sent.every((x) => !x.droppable)).toBe(true);
  });

  test('responses are written in completion order, not arrival order', async () => {
    const r = rig();
    const slow = deferred();
    r.handlers.set('slow', () => slow.promise);
    r.handlers.set('fast', () => Promise.resolve('f'));
    r.line({ jsonrpc: '2.0', id: 1, method: 'slow' });
    r.line({ jsonrpc: '2.0', id: 2, method: 'fast' });
    await flush();
    expect(r.frames().map((f) => f['id'])).toEqual([2]);
    slow.resolve('s');
    await flush();
    expect(r.frames().map((f) => f['id'])).toEqual([2, 1]);
  });

  test('the handler gets the id and a signal that is not aborted', async () => {
    const r = echoRig();
    r.line({ ...REQ, id: 'k1' });
    await flush();
    expect(r.calls[0]?.ctx.id).toBe('k1');
    expect(r.calls[0]?.ctx.signal.aborted).toBe(false);
    expect(r.calls[0]?.method).toBe('echo');
  });

  test('a handler that throws a plain Error gives -32603 with a fixed message that does not contain the error text', async () => {
    const r = rig({
      limits: { maxInflight: 16, maxPendingOutbound: 4, maxConsecutiveErrors: 1000 },
    });
    r.handlers.set('boom', () =>
      Promise.reject(new Error(`secret ${CANARY} at /home/u/.config/relay.json`)),
    );
    r.handlers.set('sync', () => {
      throw new Error(`sync ${CANARY}`);
    });
    r.handlers.set('str', () => Promise.reject(`string ${CANARY}`));
    r.handlers.set('nul', () => Promise.reject(null));
    r.handlers.set('fake', () =>
      Promise.reject({ code: RPC_ERRORS.sessionError, message: CANARY, data: { code: 'x' } }),
    );
    for (const [i, m] of ['boom', 'sync', 'str', 'nul', 'fake'].entries())
      r.line({ jsonrpc: '2.0', id: i + 1, method: m });
    await flush();
    expect(r.frames()).toHaveLength(5);
    for (const [i, f] of r.frames().entries())
      expect(f).toEqual(err(i + 1, -32603, 'Internal error', { code: 'internal' }));
    expect(JSON.stringify(r.sent)).not.toContain(CANARY);
  });

  test('an RpcError keeps its code and its allow-listed data, and its message is the fixed one', async () => {
    const r = rig();
    r.handlers.set('locked', () =>
      Promise.reject(
        new RpcError(RPC_ERRORS.sessionError, { code: 'session_locked', holder: 'other' }),
      ),
    );
    r.handlers.set('plain', () => Promise.reject(new RpcError(RPC_ERRORS.turnInProgress)));
    r.handlers.set('weird', () => Promise.reject(new RpcError(5, { code: 'weird' })));
    r.handlers.set('huge', () =>
      Promise.reject(
        new RpcError(RPC_ERRORS.configError, { code: 'too_big', text: 'x'.repeat(100_000) }),
      ),
    );
    for (const [i, m] of ['locked', 'plain', 'weird', 'huge'].entries())
      r.line({ jsonrpc: '2.0', id: i + 1, method: m });
    await flush();
    expect(r.frames()).toEqual([
      err(1, -32012, 'Session error', { code: 'session_locked', holder: 'other' }),
      err(2, -32004, 'A turn is in progress'),
      err(3, -32603, 'Internal error', { code: 'internal' }),
      err(4, -32011, 'Configuration error', { code: 'too_big' }),
    ]);
  });

  test('an unknown method is -32601 and the next request still works', async () => {
    const r = echoRig();
    r.line({ jsonrpc: '2.0', id: 1, method: 'nope' });
    r.line({ ...REQ, id: 2 });
    await flush();
    expect(r.frames()).toEqual([
      err(1, -32601, 'Method not found', { code: 'method_not_found' }),
      { jsonrpc: '2.0', id: 2, result: { got: {} } },
    ]);
  });

  test('a handler that resolves undefined, a BigInt or a cycle is -32603 invalid_result, never a half answer', async () => {
    const r = rig();
    const cyc: Record<string, unknown> = {};
    cyc['me'] = cyc;
    r.handlers.set('undef', () => Promise.resolve(undefined));
    r.handlers.set('big', () => Promise.resolve({ n: 1n }));
    r.handlers.set('cyc', () => Promise.resolve(cyc));
    r.handlers.set('nul', () => Promise.resolve(null));
    for (const [i, m] of ['undef', 'big', 'cyc', 'nul'].entries())
      r.line({ jsonrpc: '2.0', id: i + 1, method: m });
    await flush();
    expect(r.frames()).toEqual([
      err(1, -32603, 'Internal error', { code: 'invalid_result' }),
      err(2, -32603, 'Internal error', { code: 'invalid_result' }),
      err(3, -32603, 'Internal error', { code: 'invalid_result' }),
      { jsonrpc: '2.0', id: 4, result: null },
    ]);
  });

  test('a result that is an internal object (class instance, getter, toJSON) does not leave the process', async () => {
    class Runtime {
      token = CANARY;
    }
    const r = rig({
      limits: { maxInflight: 16, maxPendingOutbound: 4, maxConsecutiveErrors: 1000 },
    });
    r.handlers.set('inst', () => Promise.resolve(new Runtime()));
    r.handlers.set('nested', () => Promise.resolve({ ok: 1, inner: { rt: new Runtime() } }));
    r.handlers.set('getter', () =>
      Promise.resolve({
        get secret(): string {
          return CANARY;
        },
      }),
    );
    r.handlers.set('tojson', () => Promise.resolve({ toJSON: () => ({ leak: CANARY }) }));
    r.handlers.set('map', () => Promise.resolve(new Map([['k', CANARY]])));
    r.handlers.set('fn', () => Promise.resolve({ f: () => CANARY }));
    for (const [i, m] of ['inst', 'nested', 'getter', 'tojson', 'map', 'fn'].entries())
      r.line({ jsonrpc: '2.0', id: i + 1, method: m });
    await flush();
    expect(r.frames()).toHaveLength(6);
    for (const f of r.frames()) expect(f['error']['data']).toEqual({ code: 'invalid_result' });
    expect(JSON.stringify(r.sent)).not.toContain(CANARY);
  });

  test('a result is written as a copy: changing the handler object afterwards changes nothing', async () => {
    const r = rig();
    const result = { list: [1] };
    r.writeResult.value = 'queued';
    r.handlers.set('a', () => Promise.resolve(result));
    r.line({ jsonrpc: '2.0', id: 1, method: 'a' });
    await flush();
    result.list.push(2);
    expect(r.frames()[0]?.['result']).toEqual({ list: [1] });
    expect(r.frames()[0]?.['result']).not.toBe(result);
  });

  test('a result nested too deep for the receiver is -32603 invalid_result (the envelope counts as one level)', async () => {
    const r = rig();
    r.handlers.set('ok', () => Promise.resolve(nest(31)));
    r.handlers.set('deep', () => Promise.resolve(nest(32)));
    r.line({ jsonrpc: '2.0', id: 1, method: 'ok' });
    r.line({ jsonrpc: '2.0', id: 2, method: 'deep' });
    await flush();
    expect(r.frames()[0]?.['result']).toEqual(nest(31));
    expect(r.frames()[1]).toEqual(err(2, -32603, 'Internal error', { code: 'invalid_result' }));
  });

  test('an id can be reused after its response was sent', async () => {
    const r = echoRig();
    r.line({ ...REQ, id: 5, params: { n: 1 } });
    await flush();
    r.line({ ...REQ, id: 5, params: { n: 2 } });
    await flush();
    expect(r.frames()).toEqual([
      { jsonrpc: '2.0', id: 5, result: { got: { n: 1 } } },
      { jsonrpc: '2.0', id: 5, result: { got: { n: 2 } } },
    ]);
  });

  test('a handler that returns a non-promise value or throws synchronously is still answered once', async () => {
    const r = rig();
    r.handlers.set('plain', (() => 'not a promise') as unknown as Handler);
    r.line({ jsonrpc: '2.0', id: 1, method: 'plain' });
    await flush();
    expect(r.frames()).toEqual([{ jsonrpc: '2.0', id: 1, result: 'not a promise' }]);
  });
});

// ---------- the envelope ----------

describe('the message envelope', () => {
  test('batch arrays are -32600 and no element of them runs', async () => {
    const r = echoRig();
    for (const b of [[], [{ ...REQ, jsonrpc: '2.0', id: 1 }], [1, 2], [[]], ['x']]) r.line(b);
    await flush();
    expect(r.calls).toHaveLength(0);
    expect(r.frames()).toHaveLength(5);
    for (const f of r.frames())
      expect(f).toEqual(err(null, -32600, 'Invalid request', { code: 'batch_unsupported' }));
    expect(r.sent.every((x) => x.droppable)).toBe(true);
    expect(r.peer.stats.protocolErrors).toBe(5);
  });

  test.each([
    ['a number', 5],
    ['a string', '"x"'],
    ['null', null],
    ['true', true],
  ])('a message that is %s is -32600 with a null id', async (_n, v) => {
    const r = echoRig();
    r.line(v);
    await flush();
    expect(r.frames()).toEqual([err(null, -32600, 'Invalid request', { code: 'invalid_request' })]);
  });

  test('a missing or wrong jsonrpc version is -32600 (with the id when it is a good one)', async () => {
    const r = echoRig();
    r.line({ id: 1, method: 'echo' });
    r.line({ jsonrpc: '1.0', id: 2, method: 'echo' });
    r.line({ jsonrpc: 2, id: 3, method: 'echo' });
    r.line({ jsonrpc: null, id: 4, method: 'echo' });
    r.line({ jsonrpc: '2.0 ', id: 'bad id', method: 'echo' });
    await flush();
    expect(r.calls).toHaveLength(0);
    expect(r.frames().map((f) => [f['id'], f['error']['code']])).toEqual([
      [1, -32600],
      [2, -32600],
      [3, -32600],
      [4, -32600],
      [null, -32600],
    ]);
  });

  test.each([
    ['null', null],
    ['true', true],
    ['false', false],
    ['a float', 1.5],
    ['a string of 65 characters', 'x'.repeat(65)],
    ['an empty string', ''],
    ['a string with a space', 'a b'],
    ['a string with a non-ASCII character', 'caf\u00e9'],
    ['a string with a slash', 'a/b'],
    ['a negative number', -1],
    ['2^53', 9007199254740992],
    ['1e300', 1e300],
    ['an object', { a: 1 }],
    ['an array', [1]],
  ])('id %s is -32600 with a null id in the reply, and nothing runs', async (_n, id) => {
    const r = echoRig();
    r.line({ ...REQ, id });
    await flush();
    expect(r.calls).toHaveLength(0);
    expect(r.frames()).toEqual([err(null, -32600, 'Invalid request', { code: 'invalid_id' })]);
    expect(r.sent[0]?.droppable).toBe(true);
    expect(r.peer.stats.protocolErrors).toBe(1);
  });

  test('a number too big to be exact is refused even when the text looks like a small step', async () => {
    const r = echoRig();
    r.text('{"jsonrpc":"2.0","id":9007199254740993,"method":"echo"}');
    r.text('{"jsonrpc":"2.0","id":123456789012345678901234567890,"method":"echo"}');
    await flush();
    expect(r.calls).toHaveLength(0);
    expect(r.frames()).toHaveLength(2);
  });

  test.each([
    [0],
    [1],
    [9007199254740991],
    ['0'],
    ['a'],
    ['a'.repeat(64)],
    ['A_b.c:d-E'],
    ['s:00ff00ff00ff00ff:12'],
    ['__proto__'],
    ['constructor'],
  ])('id %j is accepted and echoed back with its own type', async (id) => {
    const r = echoRig();
    r.line({ ...REQ, id });
    await flush();
    expect(r.frames()).toEqual([{ jsonrpc: '2.0', id, result: { got: {} } }]);
    expect(isValidRequestId(id)).toBe(true);
  });

  test('isValidRequestId agrees with the rule', () => {
    for (const bad of [
      null,
      undefined,
      true,
      1.5,
      -1,
      2 ** 53,
      NaN,
      Infinity,
      '',
      'a b',
      'x'.repeat(65),
      {},
      [],
      1n,
    ])
      expect(isValidRequestId(bad)).toBe(false);
    for (const good of [0, 5, 2 ** 53 - 1, 'a', 'x'.repeat(64), 'a:b_c.d-e'])
      expect(isValidRequestId(good)).toBe(true);
  });

  test('id -0 is the id 0', async () => {
    const r = echoRig();
    r.text('{"jsonrpc":"2.0","id":-0,"method":"echo"}');
    await flush();
    expect(r.frames()).toEqual([{ jsonrpc: '2.0', id: 0, result: { got: {} } }]);
  });

  test('a method that is not a string is -32600 (with the id when it is a good one)', async () => {
    const r = echoRig();
    r.line({ jsonrpc: '2.0', id: 1, method: 5 });
    r.line({ jsonrpc: '2.0', id: 2, method: null });
    r.line({ jsonrpc: '2.0', id: 3, method: ['echo'] });
    r.line({ jsonrpc: '2.0', method: 5 });
    r.line({ jsonrpc: '2.0' });
    r.line({});
    await flush();
    expect(r.calls).toHaveLength(0);
    expect(r.frames().map((f) => [f['id'], f['error']['code']])).toEqual([
      [1, -32600],
      [2, -32600],
      [3, -32600],
      [null, -32600],
      [null, -32600],
      [null, -32600],
    ]);
  });

  test('a request that also carries result or error is -32600', async () => {
    const r = echoRig();
    r.line({ ...REQ, id: 1, result: 1 });
    r.line({ ...REQ, id: 2, error: { code: 1, message: 'm' } });
    r.line({ ...REQ, id: 3, result: 1, error: { code: 1, message: 'm' } });
    await flush();
    expect(r.calls).toHaveLength(0);
    expect(r.frames().map((f) => [f['id'], f['error']['code']])).toEqual([
      [1, -32600],
      [2, -32600],
      [3, -32600],
    ]);
  });

  test('an unknown envelope member is -32600, and a __proto__ member moves no prototype', async () => {
    const r = echoRig();
    r.line({ ...REQ, id: 1, extra: 1 });
    r.text('{"jsonrpc":"2.0","id":2,"method":"echo","__proto__":{"polluted":true}}');
    await flush();
    expect(r.calls).toHaveLength(0);
    expect(r.frames().map((f) => f['error']['code'])).toEqual([-32600, -32600]);
    expect(({} as Obj)['polluted']).toBeUndefined();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });

  test('a lone-surrogate escape (valid JSON, not text) is -32600 and nothing echoes', async () => {
    const r = echoRig();
    r.text('{"jsonrpc":"2.0","id":1,"method":"echo","params":{"a":"\\ud800"}}');
    await flush();
    expect(r.calls).toHaveLength(0);
    expect(r.frames()).toEqual([err(null, -32600, 'Invalid request', { code: 'invalid_request' })]);
  });

  test('invalid JSON is -32700 with a null id and the reply does not contain the input', async () => {
    const r = echoRig();
    r.text(`{"jsonrpc":"2.0","id":1,"method":"${CANARY}`);
    r.text(`not json ${CANARY}`);
    r.text(`{"a":${CANARY}}`);
    await flush();
    expect(r.frames()).toHaveLength(3);
    for (const f of r.frames())
      expect(f).toEqual(err(null, -32700, 'Parse error', { code: 'parse_error' }));
    expect(r.sent.every((x) => x.droppable)).toBe(true);
    expect(JSON.stringify(r.sent)).not.toContain(CANARY);
    expect(r.peer.stats.protocolErrors).toBe(3);
  });

  test('a too_long / too_deep / invalid_utf8 / nul / bom / truncated line event is answered and counted', async () => {
    const r = echoRig();
    const reasons = ['too_long', 'too_deep', 'invalid_utf8', 'nul', 'bom', 'truncated'] as const;
    for (const reason of reasons) r.peer.receive({ kind: 'rejected', reason, bytes: 9 });
    await flush();
    expect(r.frames()).toEqual([
      err(null, -32600, 'Invalid request', { code: 'too_long' }),
      err(null, -32600, 'Invalid request', { code: 'too_deep' }),
      err(null, -32700, 'Parse error', { code: 'invalid_utf8' }),
      err(null, -32700, 'Parse error', { code: 'nul' }),
      err(null, -32700, 'Parse error', { code: 'bom' }),
      err(null, -32700, 'Parse error', { code: 'truncated' }),
    ]);
    expect(r.sent.every((x) => x.droppable)).toBe(true);
    expect(r.peer.stats.protocolErrors).toBe(6);
  });

  test('receive never throws, whatever it is given', () => {
    const r = echoRig();
    const junk: unknown[] = [
      undefined,
      null,
      5,
      'line',
      {},
      { kind: 'line' },
      { kind: 'line', text: 5 },
      { kind: 'rejected' },
      { kind: 'rejected', reason: 'martian', bytes: 1 },
      { kind: 'other', text: '{}' },
    ];
    for (const j of junk) expect(() => r.peer.receive(j as never)).not.toThrow();
  });
});

// ---------- ids ----------

describe('request ids', () => {
  test('a request id already in flight is refused, with a null id, and the first one is not affected', async () => {
    const r = rig();
    const first = deferred();
    r.handlers.set('wait', () => first.promise);
    r.line({ jsonrpc: '2.0', id: 1, method: 'wait' });
    r.line({ jsonrpc: '2.0', id: 1, method: 'wait' });
    await flush();
    expect(r.calls).toHaveLength(1);
    expect(r.frames()).toEqual([err(null, -32600, 'Invalid request', { code: 'duplicate_id' })]);
    expect(r.sent[0]?.droppable).toBe(true);
    expect(r.peer.stats.inflight).toBe(1);
    // the first request is still running and still gets its answer, under its id
    expect(r.calls[0]?.ctx.signal.aborted).toBe(false);
    first.resolve('done');
    await flush();
    expect(r.frames()[1]).toEqual({ jsonrpc: '2.0', id: 1, result: 'done' });
    expect(r.frames()).toHaveLength(2);
  });

  test('an error for a message whose id belongs to a request in flight is sent with a null id, so it cannot answer that request', async () => {
    const r = rig();
    const hold = deferred();
    r.handlers.set('wait', () => hold.promise);
    r.line({ jsonrpc: '2.0', id: 1, method: 'wait' });
    r.line({ jsonrpc: '1.0', id: 1, method: 'wait' }); // wrong version, same id
    r.line({ jsonrpc: '2.0', id: 1, method: 'wait', extra: true });
    r.line({ jsonrpc: '2.0', id: 1, method: 'wait', params: [1] });
    r.line({ jsonrpc: '2.0', id: 1, method: 'a b' });
    await flush();
    expect(r.frames()).toHaveLength(4);
    for (const f of r.frames()) expect(f['id']).toBeNull();
    expect(r.sent.every((x) => x.droppable)).toBe(true);
    hold.resolve('done');
    await flush();
    expect(r.frames().at(-1)).toEqual({ jsonrpc: '2.0', id: 1, result: 'done' });
  });

  test('1 and "1" are different ids', async () => {
    const r = rig();
    const a = deferred();
    const b = deferred();
    r.handlers.set('a', () => a.promise);
    r.handlers.set('b', () => b.promise);
    r.line({ jsonrpc: '2.0', id: 1, method: 'a' });
    r.line({ jsonrpc: '2.0', id: '1', method: 'b' });
    await flush();
    expect(r.calls).toHaveLength(2);
    expect(r.sent).toHaveLength(0);
    b.resolve('B');
    a.resolve('A');
    await flush();
    expect(r.frames()).toEqual([
      { jsonrpc: '2.0', id: '1', result: 'B' },
      { jsonrpc: '2.0', id: 1, result: 'A' },
    ]);
  });

  test('1 and "1" are different ids for the requests this peer sends, too', async () => {
    const ids = [1, '1'];
    const r = rig({ role: 'client', newId: () => ids.shift() as string | number });
    const p1 = outcome(r.peer.request('m', {}));
    const p2 = outcome(r.peer.request('m', {}));
    expect(r.frames().map((f) => f['id'])).toEqual([1, '1']);
    r.line({ jsonrpc: '2.0', id: '1', result: 'string one' });
    await flush();
    expect(p1.state).toBe('pending');
    expect(p2).toMatchObject({ state: 'ok', value: 'string one' });
    r.line({ jsonrpc: '2.0', id: 1, result: 'number one' });
    await flush();
    expect(p1).toMatchObject({ state: 'ok', value: 'number one' });
    expect(r.peer.stats.pending).toBe(0);
  });

  test('a request id of the other side that equals one of our pending ids does not answer our request', async () => {
    const r = rig({ newId: () => 'same-id' });
    r.handlers.set('echo', () => Promise.resolve('mine'));
    const p = outcome(r.peer.request('approval', {}));
    r.line({ ...REQ, id: 'same-id' });
    await flush();
    // the incoming REQUEST got its own answer; the outgoing request is still waiting for ITS response
    expect(r.frames().map((f) => f['result'] ?? f['error'] ?? f['method'])).toEqual([
      'approval',
      'mine',
    ]);
    expect(p.state).toBe('pending');
    r.line({ jsonrpc: '2.0', id: 'same-id', result: 'theirs' });
    await flush();
    expect(p).toMatchObject({ state: 'ok', value: 'theirs' });
  });

  test('an incoming request in flight with our pending id: the response resolves ours and the handler still answers once', async () => {
    const r = rig({ newId: () => 'q' });
    const h = deferred();
    r.handlers.set('wait', () => h.promise);
    r.line({ jsonrpc: '2.0', id: 'q', method: 'wait' });
    const p = outcome(r.peer.request('out', {}));
    r.line({ jsonrpc: '2.0', id: 'q', result: 'for ours' });
    await flush();
    expect(p).toMatchObject({ state: 'ok', value: 'for ours' });
    expect(r.peer.stats.inflight).toBe(1);
    h.resolve('for theirs');
    await flush();
    expect(r.frames().filter((f) => f['result'] === 'for theirs')).toHaveLength(1);
  });

  test('server-originated ids are s:<64 bits of randomness hex>:<sequence>, unpredictable and unique (10,000 ids)', () => {
    const r = rig({
      limits: { maxInflight: 4, maxPendingOutbound: 20_000, maxConsecutiveErrors: 10 },
    });
    const settled: Promise<unknown>[] = [];
    for (let i = 0; i < 10_000; i++) settled.push(r.peer.request('m', {}).catch(() => undefined));
    const ids = r.frames().map((f) => f['id'] as string);
    expect(ids).toHaveLength(10_000);
    expect(new Set(ids).size).toBe(10_000);
    const rx = /^s:([0-9a-f]{16}):(\d+)$/;
    const hex = new Set<string>();
    const seen: Set<string>[] = Array.from({ length: 16 }, () => new Set<string>());
    for (const [i, id] of ids.entries()) {
      const m = rx.exec(id);
      expect(m, id).not.toBeNull();
      expect(Number(m?.[2])).toBe(i + 1);
      expect(id.length).toBeLessThanOrEqual(64);
      hex.add(m?.[1] ?? '');
      for (let k = 0; k < 16; k++) seen[k]?.add((m?.[1] ?? '')[k] ?? '');
    }
    // every one of the 10,000 random parts differs, and every position takes every hex digit (a counter would not)
    expect(hex.size).toBe(10_000);
    for (const set of seen) expect(set.size).toBe(16);
    r.peer.close('end');
    return Promise.all(settled).then(() => undefined);
  });

  test('two peers do not produce the same ids', () => {
    const a = rig();
    const b = rig();
    void a.peer.request('m', {}).catch(() => undefined);
    void b.peer.request('m', {}).catch(() => undefined);
    expect(a.frames()[0]?.['id']).not.toBe(b.frames()[0]?.['id']);
    a.peer.close('x');
    b.peer.close('x');
  });

  test('client ids are integers counting up from 1', () => {
    const r = rig({ role: 'client' });
    for (let i = 0; i < 3; i++) void r.peer.request('m', {}).catch(() => undefined);
    expect(r.frames().map((f) => f['id'])).toEqual([1, 2, 3]);
    r.peer.close('x');
  });

  test('an id generator that repeats a pending id or makes a bad one is refused before anything is written', async () => {
    const queue: (string | number)[] = ['dup', 'dup', 'has space', 1.5, ''];
    const r = rig({ newId: () => queue.shift() as string | number });
    const first = outcome(r.peer.request('m', {}));
    const rest = [
      outcome(r.peer.request('m', {})),
      outcome(r.peer.request('m', {})),
      outcome(r.peer.request('m', {})),
      outcome(r.peer.request('m', {})),
    ];
    await flush();
    expect(r.sent).toHaveLength(1);
    expect(first.state).toBe('pending');
    for (const o of rest) {
      expect(o.state).toBe('err');
      expect(o.value).toBeInstanceOf(RpcError);
      expect((o.value as RpcError).code).toBe(RPC_ERRORS.internal);
      expect((o.value as RpcError).data).toEqual({ code: 'bad_request_id' });
    }
    expect(r.peer.stats.pending).toBe(1);
    r.peer.close('x');
  });
});

// ---------- inflight limits ----------

describe('limits on work in flight', () => {
  test('beyond maxInflight a request is -32007 overloaded, and it recovers after completion', async () => {
    const r = rig({
      limits: { maxInflight: 2, maxPendingOutbound: 4, maxConsecutiveErrors: 1000 },
    });
    const hold = [deferred(), deferred()];
    let n = 0;
    r.handlers.set('wait', () => (hold[n++] as ReturnType<typeof deferred>).promise);
    r.handlers.set('echo', () => Promise.resolve('ok'));
    r.line({ jsonrpc: '2.0', id: 1, method: 'wait' });
    r.line({ jsonrpc: '2.0', id: 2, method: 'wait' });
    r.line({ jsonrpc: '2.0', id: 3, method: 'echo' });
    await flush();
    expect(r.peer.stats.inflight).toBe(2);
    expect(r.calls).toHaveLength(2);
    expect(r.frames()).toEqual([err(3, -32007, 'Server busy', { code: 'overloaded' })]);
    expect(r.sent[0]?.droppable).toBe(false);
    hold[0]?.resolve('one');
    await flush();
    expect(r.peer.stats.inflight).toBe(1);
    // the refused id was never registered: it can be used again, and now it works
    r.line({ jsonrpc: '2.0', id: 3, method: 'echo' });
    await flush();
    expect(r.frames().at(-1)).toEqual({ jsonrpc: '2.0', id: 3, result: 'ok' });
    hold[1]?.resolve('two');
    await flush();
    expect(r.peer.stats.inflight).toBe(0);
  });

  test('a flood of 10,000 requests runs at most maxInflight handlers and keeps the rest out', async () => {
    const r = rig({
      limits: { maxInflight: 32, maxPendingOutbound: 4, maxConsecutiveErrors: 100_000 },
    });
    const hold: ReturnType<typeof deferred>[] = [];
    r.handlers.set('wait', () => {
      const d = deferred();
      hold.push(d);
      return d.promise;
    });
    for (let i = 0; i < 10_000; i++) r.line({ jsonrpc: '2.0', id: i, method: 'wait' });
    await flush();
    expect(hold).toHaveLength(32);
    expect(r.peer.stats.inflight).toBe(32);
    expect(r.frames()).toHaveLength(10_000 - 32);
    expect(r.frames().every((f) => f['error']?.['code'] === -32007)).toBe(true);
    for (const d of hold) d.resolve(null);
    await flush();
    expect(r.peer.stats.inflight).toBe(0);
    expect(r.frames()).toHaveLength(10_000);
  });

  test('a handler that never settles, with handlerTimeoutMs, is answered -32603 handler_timeout and its signal is aborted', async () => {
    const r = rig({
      handlerTimeoutMs: 1000,
      limits: {
        maxInflight: 1,
        maxPendingOutbound: 4,
        maxConsecutiveErrors: 1000,
        maxStuckHandlers: 5,
      },
    });
    const never = deferred();
    r.handlers.set('hang', () => never.promise);
    r.handlers.set('echo', () => Promise.resolve('ok'));
    r.line({ jsonrpc: '2.0', id: 1, method: 'hang' });
    await flush();
    r.clock.advance(999);
    expect(r.sent).toHaveLength(0);
    r.clock.advance(1);
    expect(r.frames()).toEqual([err(1, -32603, 'Internal error', { code: 'handler_timeout' })]);
    expect(r.calls[0]?.ctx.signal.aborted).toBe(true);
    // the id is free, but the slot is held until the handler really ends (it may still be doing work)
    r.line({ jsonrpc: '2.0', id: 1, method: 'echo' });
    await flush();
    expect(r.frames()[1]).toEqual(err(1, -32007, 'Server busy', { code: 'overloaded' }));
    expect(r.peer.stats.inflight).toBe(1);
    // a late result is not a second answer
    never.resolve('late');
    await flush();
    expect(r.frames()).toHaveLength(2);
    expect(r.peer.stats.inflight).toBe(0);
    r.line({ jsonrpc: '2.0', id: 2, method: 'echo' });
    await flush();
    expect(r.frames()[2]).toEqual({ jsonrpc: '2.0', id: 2, result: 'ok' });
    expect(r.clock.timers).toBe(0);
  });

  test('handlers that never settle are abandoned at their timeout, and too many of them end the connection (handlers_stuck)', async () => {
    const r = rig({
      handlerTimeoutMs: 1000,
      limits: {
        maxInflight: 6,
        maxPendingOutbound: 4,
        maxConsecutiveErrors: 1000,
        maxStuckHandlers: 3,
      },
    });
    r.handlers.set('hang', () => new Promise(() => undefined));
    for (let i = 1; i <= 3; i++) r.line({ jsonrpc: '2.0', id: i, method: 'hang' });
    await flush();
    r.clock.advance(1000);
    // the third abandoned handler is the last one the peer will carry
    expect(r.fatals).toEqual(['handlers_stuck']);
    expect(r.frames().map((f) => f['error']['data']['code'])).toEqual([
      'handler_timeout',
      'handler_timeout',
      'handler_timeout',
    ]);
    expect(r.calls.every((c) => c.ctx.signal.aborted)).toBe(true);
    r.line({ jsonrpc: '2.0', id: 9, method: 'hang' });
    await flush();
    expect(r.calls).toHaveLength(3); // closed: nothing more runs
    expect(r.clock.timers).toBe(0);
  });

  test('a stuck handler that does settle late is not abandoned any more', async () => {
    const r = rig({
      handlerTimeoutMs: 1000,
      limits: {
        maxInflight: 6,
        maxPendingOutbound: 4,
        maxConsecutiveErrors: 1000,
        maxStuckHandlers: 2,
      },
    });
    const slow = deferred();
    r.handlers.set('slow', () => slow.promise);
    r.handlers.set('hang', () => new Promise(() => undefined));
    r.line({ jsonrpc: '2.0', id: 1, method: 'slow' });
    r.clock.advance(1000);
    slow.resolve('late');
    await flush();
    r.line({ jsonrpc: '2.0', id: 2, method: 'hang' });
    r.clock.advance(1000);
    await flush();
    expect(r.fatals).toEqual([]); // 1 abandoned (the first settled): below the cap of 2
    r.line({ jsonrpc: '2.0', id: 3, method: 'hang' });
    r.clock.advance(1000);
    expect(r.fatals).toEqual(['handlers_stuck']);
  });

  test('the cap of abandoned handlers defaults to 8 or maxInflight, whichever is less, and must be a positive integer', async () => {
    const r = rig({
      handlerTimeoutMs: 10,
      limits: { maxInflight: 32, maxPendingOutbound: 4, maxConsecutiveErrors: 1000 },
    });
    r.handlers.set('hang', () => new Promise(() => undefined));
    for (let i = 1; i <= 8; i++) r.line({ jsonrpc: '2.0', id: i, method: 'hang' });
    r.clock.advance(10);
    expect(r.fatals).toEqual(['handlers_stuck']);
    const mk = (n: number): RpcPeerOptions['limits'] => ({
      maxInflight: 1,
      maxPendingOutbound: 1,
      maxConsecutiveErrors: 1,
      maxStuckHandlers: n,
    });
    expect(() => new RpcPeer({ ...baseOptions(), limits: mk(0) })).toThrow(RangeError);
  });

  test("an invalid result counts as a healthy request (it is the server's fault, not the peer's)", async () => {
    const r = rig({ limits: { maxInflight: 4, maxPendingOutbound: 4, maxConsecutiveErrors: 2 } });
    r.handlers.set('bad', () => Promise.resolve(undefined));
    r.text('{');
    r.line({ jsonrpc: '2.0', id: 1, method: 'bad' });
    await flush();
    r.text('{');
    expect(r.fatals).toEqual([]);
  });

  test('a handler that finishes in time clears its timeout', async () => {
    const r = rig({ handlerTimeoutMs: 1000 });
    r.handlers.set('echo', () => Promise.resolve('ok'));
    r.line({ jsonrpc: '2.0', id: 1, method: 'echo' });
    await flush();
    expect(r.clock.timers).toBe(0);
    r.clock.advance(5000);
    expect(r.frames()).toEqual([{ jsonrpc: '2.0', id: 1, result: 'ok' }]);
  });

  test('without handlerTimeoutMs no timer is made for a handler', async () => {
    const r = rig();
    const never = deferred();
    r.handlers.set('hang', () => never.promise);
    r.line({ jsonrpc: '2.0', id: 1, method: 'hang' });
    await flush();
    expect(r.calls).toHaveLength(1);
    expect(r.clock.timers).toBe(0);
  });
});

// ---------- method names ----------

describe('method names', () => {
  const PROTOTYPE_NAMES = [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'toLocaleString',
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
  ];

  test('names every object has never reach the dispatcher, even one that looks names up in a plain object', async () => {
    const table: Record<string, () => Promise<unknown>> = { echo: () => Promise.resolve('ok') };
    let reached: string[] = [];
    const r = rig({
      onRequest: (method) => {
        reached.push(method);
        const h = table[method]; // the mistake a caller could make: a plain object is not a method table
        return typeof h === 'function' ? Promise.resolve(h()) : Promise.reject(new Error('x'));
      },
    });
    for (const [i, m] of PROTOTYPE_NAMES.entries())
      r.line({ jsonrpc: '2.0', id: i + 1, method: m });
    await flush();
    expect(reached).toEqual([]);
    expect(r.frames()).toHaveLength(PROTOTYPE_NAMES.length);
    for (const f of r.frames())
      expect(f['error']).toEqual({
        code: -32601,
        message: 'Method not found',
        data: { code: 'method_not_found' },
      });
    reached = [];
    r.line({ ...REQ, id: 99 });
    await flush();
    expect(reached).toEqual(['echo']);
  });

  test('names every object has are ignored as notifications, and answered with nothing', async () => {
    const r = rig();
    for (const m of PROTOTYPE_NAMES) r.line({ jsonrpc: '2.0', method: m, params: {} });
    await flush();
    expect(r.notes).toHaveLength(0);
    expect(r.sent).toHaveLength(0);
    expect(r.peer.stats.ignoredNotifications).toBe(PROTOTYPE_NAMES.length);
    expect(r.peer.stats.protocolErrors).toBe(0);
  });

  test('a method name that is empty, too long or made of odd characters is -32601 and never dispatched', async () => {
    const r = echoRig();
    const names = [
      '',
      'x'.repeat(65),
      'a b',
      'a/b',
      'a\nb',
      'a\u0000b',
      'caf\u00e9',
      '.start',
      'a..b',
      '9lives',
      ' echo',
      'echo ',
      'ECHO\t',
    ];
    for (const [i, m] of names.entries()) r.line({ jsonrpc: '2.0', id: i + 1, method: m });
    await flush();
    expect(r.calls).toHaveLength(0);
    expect(r.frames().map((f) => f['error']['code'])).toEqual(names.map(() => -32601));
  });

  test('plain dotted and camelCase names of up to 64 characters are dispatched', async () => {
    const r = rig({
      limits: { maxInflight: 16, maxPendingOutbound: 4, maxConsecutiveErrors: 1000 },
    });
    const names = [
      'initialize',
      'session.start',
      'session.setApproval',
      'tool.output.delta',
      'a'.repeat(64),
    ];
    for (const n of names) r.handlers.set(n, () => Promise.resolve(n));
    for (const [i, n] of names.entries()) r.line({ jsonrpc: '2.0', id: i + 1, method: n });
    await flush();
    expect(r.frames().map((f) => f['result'])).toEqual(names);
  });

  test('a method table is an allow-list: only its names are dispatched, and its lookup is not a property lookup', async () => {
    const methods = new Map<string, MethodSpec>([
      ['echo', { params: s.object({}, { open: true }) }],
    ]);
    const r = rig({ methods });
    r.handlers.set('echo', () => Promise.resolve('e'));
    r.handlers.set('secret', () => Promise.resolve('leak'));
    r.line({ jsonrpc: '2.0', id: 1, method: 'secret' });
    r.line({ jsonrpc: '2.0', id: 2, method: 'echo' });
    await flush();
    expect(r.calls.map((c) => c.method)).toEqual(['echo']);
    expect(r.frames()).toEqual([
      err(1, -32601, 'Method not found', { code: 'method_not_found' }),
      { jsonrpc: '2.0', id: 2, result: 'e' },
    ]);
  });

  test('changing the table after construction changes nothing', async () => {
    const methods = new Map<string, MethodSpec>([['echo', { params: s.object({}) }]]);
    const r = rig({ methods });
    methods.set('later', { params: s.object({}) });
    methods.delete('echo');
    r.handlers.set('later', () => Promise.resolve('l'));
    r.handlers.set('echo', () => Promise.resolve('e'));
    r.line({ jsonrpc: '2.0', id: 1, method: 'later' });
    r.line({ jsonrpc: '2.0', id: 2, method: 'echo' });
    await flush();
    expect(r.frames().map((f) => f['error']?.['code'] ?? f['result'])).toEqual([-32601, 'e']);
  });
});

// ---------- params ----------

describe('params', () => {
  const methods = new Map<string, MethodSpec>([
    [
      'echo',
      {
        params: s.object({
          a: s.optional(s.int({ min: 0, max: 10 })),
          name: s.optional(s.string({ max: 8 })),
        }),
      },
    ],
    ['strict', { params: s.object({ must: s.string() }), result: s.object({ ok: s.bool() }) }],
  ]);

  test('params are checked by the schema before the handler runs: -32602 with paths and codes only', async () => {
    const r = rig({ methods });
    r.handlers.set('echo', () => Promise.resolve('ran'));
    r.line({ ...REQ, id: 1, params: { a: 99 } });
    r.line({ ...REQ, id: 2, params: { a: 'x' } });
    r.line({ ...REQ, id: 3, params: { name: `${CANARY}-too-long` } });
    r.line({ ...REQ, id: 4, params: { [`unknown_${CANARY}`]: CANARY } });
    r.line({ jsonrpc: '2.0', id: 5, method: 'strict', params: {} });
    await flush();
    expect(r.calls).toHaveLength(0);
    expect(r.frames()).toEqual([
      err(1, -32602, 'Invalid params', {
        code: 'invalid_params',
        issues: [{ path: '/a', code: 'range' }],
      }),
      err(2, -32602, 'Invalid params', {
        code: 'invalid_params',
        issues: [{ path: '/a', code: 'type' }],
      }),
      err(3, -32602, 'Invalid params', {
        code: 'invalid_params',
        issues: [{ path: '/name', code: 'length' }],
      }),
      err(4, -32602, 'Invalid params', {
        code: 'invalid_params',
        issues: [{ path: '', code: 'unknown_key' }],
      }),
      err(5, -32602, 'Invalid params', {
        code: 'invalid_params',
        issues: [{ path: '/must', code: 'missing' }],
      }),
    ]);
    expect(JSON.stringify(r.sent)).not.toContain(CANARY);
  });

  test('absent params are the empty object', async () => {
    const r = rig({ methods });
    r.handlers.set('echo', (p) => Promise.resolve(p));
    r.line({ ...REQ, id: 1 });
    await flush();
    expect(r.frames()).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);
  });

  test.each([
    ['an array', []],
    ['a non-empty array', [1, 2]],
    ['a string', 'x'],
    ['a number', 5],
    ['null', null],
    ['true', true],
  ])(
    'params that are %s are -32602, with or without a method table, and the handler does not run',
    async (_n, params) => {
      for (const withTable of [true, false]) {
        const r = withTable ? rig({ methods }) : rig();
        r.handlers.set('echo', () => Promise.resolve('ran'));
        r.line({ ...REQ, id: 1, params });
        await flush();
        expect(r.calls).toHaveLength(0);
        expect(r.frames()[0]?.['error']['code']).toBe(-32602);
        expect(r.frames()[0]?.['id']).toBe(1);
      }
    },
  );

  test('the handler gets the validated copy, and a __proto__ key is data in it, not a prototype', async () => {
    const r = rig();
    r.handlers.set('echo', () => Promise.resolve('ok'));
    r.text(
      '{"jsonrpc":"2.0","id":1,"method":"echo","params":{"__proto__":{"polluted":true},"a":1}}',
    );
    await flush();
    const params = r.calls[0]?.params as Obj;
    expect(Object.getPrototypeOf(params)).toBe(Object.prototype);
    expect(Object.hasOwn(params, '__proto__')).toBe(true);
    expect(params['polluted']).toBeUndefined();
    expect(({} as Obj)['polluted']).toBeUndefined();
  });

  test('a closed schema refuses a __proto__ key', async () => {
    const r = rig({ methods });
    r.handlers.set('echo', () => Promise.resolve('ok'));
    r.text('{"jsonrpc":"2.0","id":1,"method":"echo","params":{"__proto__":{"a":1}}}');
    await flush();
    expect(r.calls).toHaveLength(0);
    expect(r.frames()[0]?.['error']['data']['issues']).toEqual([{ path: '', code: 'unknown_key' }]);
  });

  test('params with a lone surrogate or too deep never reach a handler', async () => {
    const r = rig();
    r.handlers.set('echo', () => Promise.resolve('ok'));
    r.text('{"jsonrpc":"2.0","id":1,"method":"echo","params":{"a":"\\udc00"}}');
    r.line({ ...REQ, id: 2, params: nest(31) });
    await flush();
    expect(r.calls.map((c) => c.ctx.id)).toEqual([2]);
    expect(r.frames()[0]?.['error']['code']).toBe(-32600);
  });

  test('a result that does not match the result schema is -32603 invalid_result and does not leave', async () => {
    const r = rig({ methods });
    r.handlers.set('strict', () => Promise.resolve({ ok: 1, extra: CANARY }));
    r.line({ jsonrpc: '2.0', id: 1, method: 'strict', params: { must: 'x' } });
    await flush();
    expect(r.frames()).toEqual([err(1, -32603, 'Internal error', { code: 'invalid_result' })]);
    r.handlers.set('strict', () => Promise.resolve({ ok: true }));
    r.line({ jsonrpc: '2.0', id: 2, method: 'strict', params: { must: 'x' } });
    await flush();
    expect(r.frames()[1]).toEqual({ jsonrpc: '2.0', id: 2, result: { ok: true } });
  });
});

// ---------- notifications ----------

describe('notifications', () => {
  test('a notification never gets a reply, even a malformed one', async () => {
    const r = rig();
    r.handlers.set('echo', () => Promise.resolve('x'));
    r.line({ jsonrpc: '2.0', method: 'note', params: { a: 1 } });
    r.line({ jsonrpc: '2.0', method: 'note' });
    r.line({ method: 'note' }); // no version
    r.line({ jsonrpc: '1.0', method: 'note' });
    r.line({ jsonrpc: '2.0', method: 'note', params: [1] });
    r.line({ jsonrpc: '2.0', method: 'note', params: 'x' });
    r.line({ jsonrpc: '2.0', method: 'note', extra: 1 });
    r.line({ jsonrpc: '2.0', method: 'note', result: 1 });
    r.line({ jsonrpc: '2.0', method: 'x'.repeat(65) });
    r.line({ jsonrpc: '2.0', method: 'a b' });
    await flush();
    expect(r.sent).toHaveLength(0);
    expect(r.notes.map((n) => n.method)).toEqual(['note', 'note']);
    expect(r.notes[0]?.params).toEqual({ a: 1 });
    expect(r.notes[1]?.params).toEqual({});
    expect(r.peer.stats.protocolErrors).toBe(8);
  });

  test('a notification handler that throws or rejects is swallowed and answers nothing', async () => {
    const r = rig({
      onNotification: (m) => {
        if (m === 'sync') throw new Error(CANARY);
        if (m === 'async') return Promise.reject(new Error(CANARY)) as unknown as void;
      },
    });
    r.line({ jsonrpc: '2.0', method: 'sync' });
    r.line({ jsonrpc: '2.0', method: 'async' });
    await flush();
    expect(r.sent).toHaveLength(0);
    expect(r.peer.stats.internalErrors).toBe(2);
  });

  test('a notification table ignores unknown names and checks the params of known ones', async () => {
    const notifications = new Map<string, NotificationSpec>([
      ['turn.started', { params: s.object({ seq: s.int({ min: 1 }) }, { open: true }) }],
    ]);
    const r = rig({ notifications });
    r.line({ jsonrpc: '2.0', method: 'turn.started', params: { seq: 1, extra: 'ok' } });
    r.line({ jsonrpc: '2.0', method: 'future.thing', params: { whatever: true } });
    r.line({ jsonrpc: '2.0', method: 'turn.started', params: { seq: 0 } });
    await flush();
    expect(r.sent).toHaveLength(0);
    expect(r.notes).toEqual([{ method: 'turn.started', params: { seq: 1, extra: 'ok' } }]);
    expect(r.peer.stats.ignoredNotifications).toBe(1);
    expect(r.peer.stats.protocolErrors).toBe(1);
  });

  test('a response or request-shaped message sent as a "notification" is not one', async () => {
    const r = rig();
    r.line({ jsonrpc: '2.0', result: 1 }); // no id, no method: not a response we can match
    await flush();
    expect(r.notes).toHaveLength(0);
    expect(r.sent).toHaveLength(0);
    expect(r.peer.stats.protocolErrors).toBe(1);
  });
});

// ---------- responses ----------

describe('responses to our requests', () => {
  function client(over: Partial<RpcPeerOptions> = {}): Rig {
    return rig({ role: 'client', ...over });
  }
  const idOf = (r: Rig, n = 0): string | number => r.frames()[n]?.['id'] as string | number;

  test('a request goes out as a JSON-RPC request and its response resolves it', async () => {
    const r = client();
    const p = outcome(r.peer.request('session.start', { cwd: '/x' }));
    expect(r.frames()).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'session.start', params: { cwd: '/x' } },
    ]);
    expect(r.sent[0]?.droppable).toBe(false);
    expect(r.peer.stats.pending).toBe(1);
    r.line({ jsonrpc: '2.0', id: 1, result: { sessionId: 'a' } });
    await flush();
    expect(p).toMatchObject({ state: 'ok', value: { sessionId: 'a' } });
    expect(r.peer.stats.pending).toBe(0);
    expect(r.clock.timers).toBe(0);
  });

  test('a request without params has no params member', () => {
    const r = client();
    void r.peer.request('shutdown', undefined).catch(() => undefined);
    expect(Object.keys(r.frames()[0] ?? {})).toEqual(['jsonrpc', 'id', 'method']);
    r.peer.close('x');
  });

  test('an error response rejects with an RpcError: its code and data, not the remote message', async () => {
    const r = client();
    const p = outcome(r.peer.request('m', {}));
    r.line({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32012, message: `secret ${CANARY}`, data: { code: 'session_locked', n: 1 } },
    });
    await flush();
    expect(p.state).toBe('err');
    const e = p.value as RpcError;
    expect(e).toBeInstanceOf(RpcError);
    expect(e.code).toBe(-32012);
    expect(e.data).toEqual({ code: 'session_locked' }); // peer text other than the code is not kept
    expect(e.message).toBe('Session error');
    expect(String(e.stack)).not.toContain(CANARY);
  });

  test('terminal and bidi control text in the data of an error from the peer is not kept', async () => {
    const r = client();
    const p = outcome(r.peer.request('m', {}));
    r.line({
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32012,
        message: 'm',
        data: {
          code: 'oops',
          detail: `\u001b]0;${CANARY}\u0007\u001b[31m\nforged log line`,
          arr: ['\u202e'],
        },
      },
    });
    await flush();
    const e = p.value as RpcError;
    expect(e.data).toEqual({ code: 'oops' });
    expect(JSON.stringify(e)).not.toContain(CANARY);
  });

  test('an error response with a code we do not know and hostile data keeps only what is safe', async () => {
    const r = client();
    const p = outcome(r.peer.request('m', {}));
    r.line({
      jsonrpc: '2.0',
      id: 1,
      error: { code: 4242, message: CANARY, data: { code: 'Not Allowed', path: '/home/x' } },
    });
    await flush();
    const e = p.value as RpcError;
    expect(e.code).toBe(4242);
    expect(e.data).toBeUndefined();
    expect(e.message).toBe('Unknown error');
  });

  test('a response to an unknown id is dropped and counted, with no reply of any kind', async () => {
    const r = client();
    r.line({ jsonrpc: '2.0', id: 99, result: 1 });
    r.line({ jsonrpc: '2.0', id: 'nope', error: { code: -32603, message: 'm' } });
    r.line({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    await flush();
    expect(r.sent).toHaveLength(0);
    expect(r.peer.stats.droppedResponses).toBe(3);
    expect(r.peer.stats.protocolErrors).toBe(0);
  });

  test('a response with both result and error is invalid: dropped, counted, and the request keeps waiting', async () => {
    const r = client();
    const p = outcome(r.peer.request('m', {}));
    r.line({ jsonrpc: '2.0', id: 1, result: 1, error: { code: -32603, message: 'm' } });
    await flush();
    expect(p.state).toBe('pending');
    expect(r.peer.stats.protocolErrors).toBe(1);
    expect(r.peer.stats.pending).toBe(1);
    expect(r.sent).toHaveLength(1); // the request only: no reply to the bad response
    r.line({ jsonrpc: '2.0', id: 1, result: 'good' });
    await flush();
    expect(p).toMatchObject({ state: 'ok', value: 'good' });
  });

  test('a response with neither result nor error is invalid', async () => {
    const r = client();
    const p = outcome(r.peer.request('m', {}));
    r.line({ jsonrpc: '2.0', id: 1 });
    await flush();
    expect(p.state).toBe('pending');
    expect(r.peer.stats.protocolErrors).toBe(1);
    expect(r.sent).toHaveLength(1);
  });

  test.each([
    ['a wrong version', { jsonrpc: '1.0', id: 1, result: 1 }],
    ['no version', { id: 1, result: 1 }],
    ['an extra member', { jsonrpc: '2.0', id: 1, result: 1, extra: 1 }],
    ['an error that is not an object', { jsonrpc: '2.0', id: 1, error: 'bad' }],
    ['an error without a code', { jsonrpc: '2.0', id: 1, error: { message: 'm' } }],
    ['an error with a float code', { jsonrpc: '2.0', id: 1, error: { code: 1.5, message: 'm' } }],
    ['an error without a message', { jsonrpc: '2.0', id: 1, error: { code: 1 } }],
    ['an error with a number message', { jsonrpc: '2.0', id: 1, error: { code: 1, message: 5 } }],
    [
      'an error with an extra member',
      { jsonrpc: '2.0', id: 1, error: { code: 1, message: 'm', x: 1 } },
    ],
    ['an id that is a float', { jsonrpc: '2.0', id: 1.5, result: 1 }],
    ['an id that is a boolean', { jsonrpc: '2.0', id: true, result: 1 }],
    ['no id', { jsonrpc: '2.0', result: 1 }],
    ['a null id with a result', { jsonrpc: '2.0', id: null, result: 1 }],
  ])(
    'a response with %s is invalid, dropped and counted, and nothing is answered',
    async (_n, msg) => {
      const r = client();
      const p = outcome(r.peer.request('m', {}));
      r.line(msg);
      await flush();
      expect(p.state).toBe('pending');
      expect(r.peer.stats.protocolErrors).toBe(1);
      expect(r.sent).toHaveLength(1);
    },
  );

  test('the second response to the same id is dropped', async () => {
    const r = client();
    const p = outcome(r.peer.request('m', {}));
    r.line({ jsonrpc: '2.0', id: 1, result: 'first' });
    r.line({ jsonrpc: '2.0', id: 1, result: 'second' });
    r.line({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'm' } });
    await flush();
    expect(p).toMatchObject({ state: 'ok', value: 'first', count: 1 });
    expect(r.peer.stats.droppedResponses).toBe(2);
    expect(r.sent).toHaveLength(1);
  });

  test('a response is a copy of plain data: __proto__ in it is data', async () => {
    const r = client();
    const p = outcome(r.peer.request('m', {}));
    r.text('{"jsonrpc":"2.0","id":1,"result":{"__proto__":{"polluted":true},"a":1}}');
    await flush();
    const v = p.value as Obj;
    expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
    expect(v['polluted']).toBeUndefined();
    expect(({} as Obj)['polluted']).toBeUndefined();
  });

  test('a request that times out rejects, leaves the table, and a late response is dropped', async () => {
    const r = client();
    const p = outcome(r.peer.request('m', {}));
    r.clock.advance(DEFAULT_REQUEST_TIMEOUT_MS - 1);
    expect(p.state).toBe('pending');
    r.clock.advance(1);
    await flush();
    expect(p.state).toBe('err');
    expect(p.value).toBeInstanceOf(RpcTimeoutError);
    expect((p.value as RpcTimeoutError).timeoutMs).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(r.peer.stats.pending).toBe(0);
    r.line({ jsonrpc: '2.0', id: 1, result: 'late' });
    await flush();
    expect(p.count).toBe(1);
    expect(p.state).toBe('err');
    expect(r.peer.stats.droppedResponses).toBe(1);
    expect(r.peer.stats.protocolErrors).toBe(0);
  });

  test('timeoutMs sets this request only', async () => {
    const r = client();
    const quick = outcome(r.peer.request('m', {}, { timeoutMs: 100 }));
    const normal = outcome(r.peer.request('m', {}));
    r.clock.advance(100);
    await flush();
    expect(quick.state).toBe('err');
    expect(normal.state).toBe('pending');
    r.peer.close('x');
  });

  test.each([[0], [-1], [NaN], [Infinity], [1.5], [2 ** 31]])(
    'timeoutMs %s is refused before anything is written',
    async (timeoutMs) => {
      const r = client();
      const p = outcome(r.peer.request('m', {}, { timeoutMs }));
      await flush();
      expect(p.state).toBe('err');
      expect(p.value).toBeInstanceOf(RangeError);
      expect(r.sent).toHaveLength(0);
      expect(r.peer.stats.pending).toBe(0);
      expect(r.clock.timers).toBe(0);
    },
  );

  test('request abort rejects with the abort reason, frees the slot, and a late response is dropped', async () => {
    const r = client();
    const ac = new AbortController();
    const p = outcome(r.peer.request('m', {}, { signal: ac.signal }));
    const why = new Error('user cancelled');
    ac.abort(why);
    await flush();
    expect(p.state).toBe('err');
    expect(p.value).toBe(why);
    expect(r.peer.stats.pending).toBe(0);
    expect(r.clock.timers).toBe(0);
    r.line({ jsonrpc: '2.0', id: 1, result: 'late' });
    await flush();
    expect(r.peer.stats.droppedResponses).toBe(1);
    expect(p.count).toBe(1);
  });

  test('an already aborted signal rejects at once and writes nothing', async () => {
    const r = client();
    const ac = new AbortController();
    ac.abort();
    const p = outcome(r.peer.request('m', {}, { signal: ac.signal }));
    await flush();
    expect(p.state).toBe('err');
    expect((p.value as Error).name).toBe('AbortError');
    expect(r.sent).toHaveLength(0);
    expect(r.peer.stats.pending).toBe(0);
  });

  test('the abort listener is removed once the request is done (no leak on a long-lived signal)', async () => {
    const r = client();
    const ac = new AbortController();
    const done = outcome(r.peer.request('m', {}, { signal: ac.signal }));
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(1);
    r.line({ jsonrpc: '2.0', id: 1, result: 1 });
    await flush();
    expect(done.state).toBe('ok');
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0);
    const t = outcome(r.peer.request('m', {}, { signal: ac.signal, timeoutMs: 10 }));
    r.clock.advance(10);
    await flush();
    expect(t.state).toBe('err');
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0);
    const c = outcome(r.peer.request('m', {}, { signal: ac.signal }));
    r.peer.close('x');
    await flush();
    expect(c.state).toBe('err');
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0);
    ac.abort();
    await flush();
    expect(c.count).toBe(1);
  });

  test('more than maxPendingOutbound requests: the extra one is a typed busy error and nothing is written for it', async () => {
    const r = client({
      limits: { maxInflight: 4, maxPendingOutbound: 2, maxConsecutiveErrors: 10 },
    });
    const a = outcome(r.peer.request('m', {}));
    const b = outcome(r.peer.request('m', {}));
    const c = outcome(r.peer.request('m', {}));
    await flush();
    expect(c.state).toBe('err');
    expect(c.value).toBeInstanceOf(RpcError);
    expect((c.value as RpcError).code).toBe(RPC_ERRORS.overloaded);
    expect((c.value as RpcError).data).toEqual({ code: 'too_many_pending' });
    expect(r.sent).toHaveLength(2);
    expect(r.peer.stats.pending).toBe(2);
    r.line({ jsonrpc: '2.0', id: idOf(r, 0), result: 1 });
    await flush();
    expect(a.state).toBe('ok');
    const d = outcome(r.peer.request('m', {}));
    expect(r.sent).toHaveLength(3);
    expect(d.state).toBe('pending');
    expect(b.state).toBe('pending');
    r.peer.close('x');
  });

  test('a request whose write is too large rejects and leaves nothing behind', async () => {
    const r = client();
    r.writeResult.value = 'too_large';
    const p = outcome(r.peer.request('m', { big: 1 }));
    await flush();
    expect(p.state).toBe('err');
    expect((p.value as RpcError).code).toBe(RPC_ERRORS.internal);
    expect((p.value as RpcError).data).toEqual({ code: 'request_too_large' });
    expect(r.peer.stats.pending).toBe(0);
    expect(r.clock.timers).toBe(0);
    r.writeResult.value = 'unserializable';
    const q = outcome(r.peer.request('m', { n: 1n }));
    await flush();
    expect((q.value as RpcError).data).toEqual({ code: 'request_unserializable' });
    expect(r.peer.stats.pending).toBe(0);
    expect(r.fatals).toEqual([]);
  });

  test('a response that arrives while write is still running resolves the request (it is registered first)', async () => {
    const wired: { peer?: RpcPeer } = {};
    const p0 = rig({
      role: 'client',
      write: (msg) => {
        const id = (msg as Obj)['id'] as number;
        wired.peer?.receive({
          kind: 'line',
          text: JSON.stringify({ jsonrpc: '2.0', id, result: 'instant' }),
        });
        return 'written';
      },
    });
    wired.peer = p0.peer;
    const p = outcome(p0.peer.request('m', {}));
    await flush();
    expect(p).toMatchObject({ state: 'ok', value: 'instant' });
    expect(p0.peer.stats.pending).toBe(0);
  });
});

// ---------- fatal accounting ----------

describe('fatal protocol errors', () => {
  const lim = (n: number): RpcPeerOptions['limits'] => ({
    maxInflight: 4,
    maxPendingOutbound: 4,
    maxConsecutiveErrors: n,
  });

  test('after N consecutive protocol errors onFatal runs once, and the counter resets on a valid message', async () => {
    const r = echoRig({ limits: lim(3) });
    r.text('{');
    r.text('{');
    expect(r.fatals).toEqual([]);
    r.line({ jsonrpc: '2.0', method: 'note' }); // a valid notification
    r.text('{');
    r.text('{');
    expect(r.fatals).toEqual([]);
    r.text('{');
    expect(r.fatals).toEqual(['too_many_protocol_errors']);
    expect(r.frames()).toHaveLength(5); // every error was answered, including the one that ended it
    // the peer is closed: nothing more is read, answered or counted
    r.text('{');
    r.line({ ...REQ, id: 1 });
    await flush();
    expect(r.fatals).toEqual(['too_many_protocol_errors']);
    expect(r.frames()).toHaveLength(5);
    expect(r.calls).toHaveLength(0);
    expect(r.peer.stats.protocolErrors).toBe(5);
  });

  test('a valid request, a notification and a matched response each reset the counter; an unknown-id response does not', async () => {
    const r = echoRig({ role: 'client', limits: lim(2) });
    const p = outcome(r.peer.request('m', {}));
    r.text('{');
    r.line({ ...REQ, id: 7 }); // a valid request that is answered with a result
    await flush();
    r.text('{');
    r.line({ jsonrpc: '2.0', method: 'n' });
    r.text('{');
    r.line({ jsonrpc: '2.0', id: 1, result: 1 }); // matches
    await flush();
    expect(p.state).toBe('ok');
    r.text('{');
    expect(r.fatals).toEqual([]);
    r.line({ jsonrpc: '2.0', id: 12345, result: 1 }); // unknown: neither a fault nor proof of health
    r.text('{');
    expect(r.fatals).toEqual(['too_many_protocol_errors']);
  });

  test('a request that ends in an application error counts as healthy, one that ends in -32602 does not', async () => {
    const r = rig({ limits: lim(2) });
    r.handlers.set('app', () =>
      Promise.reject(new RpcError(RPC_ERRORS.sessionError, { code: 'session_locked' })),
    );
    r.handlers.set('params', () =>
      Promise.reject(new RpcError(RPC_ERRORS.invalidParams, { code: 'bad_cwd' })),
    );
    r.text('{'); // one protocol error ...
    r.line({ jsonrpc: '2.0', id: 1, method: 'app' }); // ... forgiven by a request that was handled
    await flush();
    r.line({ jsonrpc: '2.0', id: 2, method: 'params' });
    await flush();
    expect(r.fatals).toEqual([]);
    r.line({ jsonrpc: '2.0', id: 3, method: 'params' });
    await flush();
    expect(r.fatals).toEqual(['too_many_protocol_errors']);
  });

  test('a flood of requests for methods that do not exist ends the connection', async () => {
    const r = echoRig({ limits: lim(5) });
    for (let i = 0; i < 5; i++) r.line({ jsonrpc: '2.0', id: i, method: 'nope' });
    await flush();
    expect(r.fatals).toEqual(['too_many_protocol_errors']);
  });

  test('with a method table, unknown methods and bad params are counted at once; overload as well', async () => {
    const methods = new Map<string, MethodSpec>([
      ['echo', { params: s.object({ a: s.optional(s.int()) }) }],
    ]);
    const r = rig({ methods, limits: lim(4) });
    const hang = deferred();
    r.handlers.set('echo', () => hang.promise);
    r.line({ jsonrpc: '2.0', id: 1, method: 'nope' });
    r.line({ jsonrpc: '2.0', id: 2, method: 'echo', params: { a: 'x' } });
    expect(r.peer.stats.protocolErrors).toBe(2);
    expect(r.fatals).toEqual([]);
    r.line({ jsonrpc: '2.0', id: 3, method: 'nope' });
    r.line({ jsonrpc: '2.0', id: 4, method: 'nope' });
    expect(r.fatals).toEqual(['too_many_protocol_errors']);
  });

  test('overload counts as a protocol error', async () => {
    const r = rig({ limits: { maxInflight: 1, maxPendingOutbound: 1, maxConsecutiveErrors: 2 } });
    r.handlers.set('wait', () => new Promise(() => undefined));
    r.line({ jsonrpc: '2.0', id: 1, method: 'wait' });
    r.line({ jsonrpc: '2.0', id: 2, method: 'wait' });
    expect(r.fatals).toEqual([]);
    r.line({ jsonrpc: '2.0', id: 3, method: 'wait' });
    expect(r.fatals).toEqual(['too_many_protocol_errors']);
  });

  test('fatal closes the peer: pending requests reject with the reason and running handlers are aborted', async () => {
    const r = echoRig({ limits: lim(2) });
    const wait = deferred();
    r.handlers.set('wait', () => wait.promise);
    r.line({ jsonrpc: '2.0', id: 1, method: 'wait' });
    const p = outcome(r.peer.request('m', {}));
    r.text('{');
    r.text('{');
    await flush();
    expect(p.state).toBe('err');
    expect(p.value).toBeInstanceOf(RpcClosedError);
    expect((p.value as RpcClosedError).reason).toBe('too_many_protocol_errors');
    expect(r.calls[0]?.ctx.signal.aborted).toBe(true);
    wait.resolve('late');
    await flush();
    expect(r.frames().filter((f) => f['result'] === 'late')).toHaveLength(0);
  });

  test('a throwing onFatal does not escape', () => {
    let fatalCalls = 0;
    const r = echoRig({
      limits: lim(1),
      onFatal: () => {
        fatalCalls++;
        throw new Error('callback bug');
      },
    });
    expect(() => r.text('{')).not.toThrow();
    expect(r.peer.stats.protocolErrors).toBe(1);
    expect(r.sent).toHaveLength(1);
    expect(fatalCalls).toBe(1);
  });
});

// ---------- what write says ----------

describe('write outcomes', () => {
  test('overflow turns into onFatal write_overflow, once, and closes the peer', async () => {
    const r = echoRig();
    r.writeResult.value = 'overflow';
    const p = outcome(r.peer.request('m', {}));
    await flush();
    expect(r.fatals).toEqual(['write_overflow']);
    expect(p.state).toBe('err');
    expect(p.value).toBeInstanceOf(RpcClosedError);
    r.line({ ...REQ, id: 1 });
    r.text('{');
    await flush();
    expect(r.fatals).toEqual(['write_overflow']);
    expect(r.calls).toHaveLength(0);
  });

  test('overflow while answering a request is fatal as well', async () => {
    const r = echoRig();
    r.writeResult.value = 'overflow';
    r.line({ ...REQ, id: 1 });
    await flush();
    expect(r.fatals).toEqual(['write_overflow']);
    expect(r.sent).toHaveLength(1);
  });

  test('overflow of a notification is fatal as well', () => {
    const r = echoRig();
    r.writeResult.value = 'overflow';
    r.peer.notify('n', {});
    expect(r.fatals).toEqual(['write_overflow']);
  });

  test('a response that is too large becomes a fixed error under the same id, not silence', async () => {
    const r = echoRig();
    r.writeResult.value = (msg) => (msg['result'] !== undefined ? 'too_large' : 'written');
    r.line({ ...REQ, id: 'big' });
    await flush();
    expect(r.frames()).toEqual([
      { jsonrpc: '2.0', id: 'big', result: { got: {} } },
      err('big', -32603, 'Internal error', { code: 'response_too_large' }),
    ]);
    expect(r.fatals).toEqual([]);
  });

  test('a response the writer cannot serialise becomes a fixed error under the same id', async () => {
    const r = echoRig();
    r.writeResult.value = (msg) => (msg['result'] !== undefined ? 'unserializable' : 'written');
    r.line({ ...REQ, id: 4 });
    await flush();
    expect(r.frames()[1]).toEqual(
      err(4, -32603, 'Internal error', { code: 'response_unserializable' }),
    );
  });

  test('closed from the writer closes the peer: pending requests reject and later input is ignored', async () => {
    const r = echoRig({ role: 'client' });
    const p = outcome(r.peer.request('m', {}));
    r.writeResult.value = 'closed';
    r.line({ ...REQ, id: 9 });
    await flush();
    expect(p.state).toBe('err');
    expect((p.value as RpcClosedError).reason).toBe('write_closed');
    expect(r.fatals).toEqual([]);
    const before = r.sent.length;
    r.line({ ...REQ, id: 10 });
    await flush();
    expect(r.sent).toHaveLength(before);
  });

  test('dropped (a droppable reply that was not kept) is not retried, not fatal, and the error is still counted', async () => {
    const r = echoRig();
    r.writeResult.value = 'dropped';
    r.text('{');
    r.text('{');
    await flush();
    expect(r.sent).toHaveLength(2);
    expect(r.fatals).toEqual([]);
    expect(r.peer.stats.protocolErrors).toBe(2);
    r.writeResult.value = 'written';
    r.line({ ...REQ, id: 1 });
    await flush();
    expect(r.frames().at(-1)).toEqual({ jsonrpc: '2.0', id: 1, result: { got: {} } });
  });

  test('a write that throws, or returns something unknown, is treated as closed and never escapes', async () => {
    for (const bad of ['throw', 'banana', undefined, 7] as const) {
      const r = echoRig({
        role: 'client',
        write: () => {
          if (bad === 'throw') throw new Error(CANARY);
          return bad as unknown as SendResult;
        },
      });
      const p = outcome(r.peer.request('m', {}));
      expect(() => r.line({ ...REQ, id: 1 })).not.toThrow();
      await flush();
      expect(p.state).toBe('err');
      expect((p.value as RpcClosedError).reason).toBe('write_closed');
      expect(JSON.stringify(String(p.value))).not.toContain(CANARY);
    }
  });

  test('notify writes a notification, with the droppable flag only when asked', () => {
    const r = echoRig();
    r.peer.notify('message.delta', { text: 'a' });
    r.peer.notify('relay.meta', { n: 1 }, { droppable: true });
    expect(r.frames()).toEqual([
      { jsonrpc: '2.0', method: 'message.delta', params: { text: 'a' } },
      { jsonrpc: '2.0', method: 'relay.meta', params: { n: 1 } },
    ]);
    expect(r.sent.map((x) => x.droppable)).toEqual([false, true]);
  });

  test('notify survives too_large, unserializable, dropped and closed without throwing', () => {
    const r = echoRig();
    for (const v of ['too_large', 'unserializable', 'dropped', 'closed'] as const) {
      r.writeResult.value = v;
      expect(() => r.peer.notify('n', {})).not.toThrow();
    }
    expect(r.sent).toHaveLength(4);
    r.peer.notify('n', {}); // 'closed' ended the peer: nothing is written after it
    expect(r.sent).toHaveLength(4);
    expect(r.fatals).toEqual([]);
  });

  test('error replies for lines that could not be read are droppable, replies to real requests are not', async () => {
    const r = echoRig();
    r.text('{');
    r.line({ ...REQ, id: 1 });
    r.line({ ...REQ, id: 2, extra: 1 });
    r.line({ jsonrpc: '2.0', id: 3, method: 'nope' });
    await flush();
    const byKind = r.sent.map((x) => `${String(x.msg['id'])}:${x.droppable}`).sort();
    expect(byKind).toEqual(['1:false', '2:false', '3:false', 'null:true']);
  });
});

// ---------- close ----------

describe('close', () => {
  test('close rejects every pending request, once each, and clears every timer', async () => {
    const r = rig({ role: 'client' });
    const ps = [
      outcome(r.peer.request('m', {})),
      outcome(r.peer.request('m', {})),
      outcome(r.peer.request('m', {}, { timeoutMs: 5 })),
    ];
    expect(r.clock.timers).toBe(3);
    r.peer.close('bye');
    r.peer.close('again');
    await flush();
    for (const p of ps) {
      expect(p.state).toBe('err');
      expect(p.count).toBe(1);
      expect(p.value).toBeInstanceOf(RpcClosedError);
      expect((p.value as RpcClosedError).reason).toBe('bye');
    }
    expect(r.peer.stats.pending).toBe(0);
    expect(r.clock.timers).toBe(0);
    r.clock.advance(1_000_000);
    await flush();
    for (const p of ps) expect(p.count).toBe(1);
  });

  test('close aborts every running handler with the close error, and a handler finishing afterwards writes nothing', async () => {
    const r = rig();
    const a = deferred();
    const b = deferred();
    r.handlers.set('a', () => a.promise);
    r.handlers.set('b', () => b.promise);
    r.line({ jsonrpc: '2.0', id: 1, method: 'a' });
    r.line({ jsonrpc: '2.0', id: 2, method: 'b' });
    await flush();
    expect(r.calls).toHaveLength(2);
    r.peer.close('eof');
    for (const c of r.calls) {
      expect(c.ctx.signal.aborted).toBe(true);
      expect(c.ctx.signal.reason).toBeInstanceOf(RpcClosedError);
    }
    a.resolve('late');
    b.reject(new Error('late'));
    await flush();
    expect(r.sent).toHaveLength(0);
    expect(r.peer.stats.inflight).toBe(0);
  });

  test('inflight counts a handler until it ends, even after close', async () => {
    const r = rig();
    const a = deferred();
    r.handlers.set('a', () => a.promise);
    r.line({ jsonrpc: '2.0', id: 1, method: 'a' });
    await flush();
    r.peer.close('x');
    expect(r.peer.stats.inflight).toBe(1);
    a.resolve(1);
    await flush();
    expect(r.peer.stats.inflight).toBe(0);
  });

  test('frames after close are ignored; request rejects; notify writes nothing', async () => {
    const r = echoRig({ role: 'client' });
    r.peer.close('done');
    r.line({ ...REQ, id: 1 });
    r.line({ jsonrpc: '2.0', method: 'n' });
    r.text('garbage');
    r.peer.receive({ kind: 'rejected', reason: 'too_long', bytes: 1 });
    const p = outcome(r.peer.request('m', {}));
    r.peer.notify('n', {});
    await flush();
    expect(r.sent).toHaveLength(0);
    expect(r.calls).toHaveLength(0);
    expect(r.notes).toHaveLength(0);
    expect(r.peer.stats.protocolErrors).toBe(0);
    expect(p.state).toBe('err');
    expect(p.value).toBeInstanceOf(RpcClosedError);
    expect((p.value as RpcClosedError).reason).toBe('done');
    expect(r.peer.stats.pending).toBe(0);
    expect(r.clock.timers).toBe(0);
  });

  test('a response for a pending request that arrives after close does nothing', async () => {
    const r = rig({ role: 'client' });
    const p = outcome(r.peer.request('m', {}));
    expect(r.sent).toHaveLength(1);
    r.peer.close('x');
    r.line({ jsonrpc: '2.0', id: 1, result: 'late' });
    await flush();
    expect(p.state).toBe('err');
    expect(p.count).toBe(1);
    expect(p.value).toBeInstanceOf(RpcClosedError);
  });

  test('close is idempotent and keeps the first reason', async () => {
    const r = rig({ role: 'client' });
    r.peer.close('first');
    r.peer.close('second');
    const p = outcome(r.peer.request('m', {}));
    await flush();
    expect((p.value as RpcClosedError).reason).toBe('first');
  });
});

// ---------- re-entrancy and wiring ----------

describe('re-entrancy', () => {
  test('a handler may send a request while it runs; the two do not disturb each other', async () => {
    const r = rig();
    r.handlers.set('outer', async () => {
      const inner = await r.peer.request<string>('approval.request', { n: 1 });
      return `outer got ${inner}`;
    });
    r.line({ jsonrpc: '2.0', id: 1, method: 'outer' });
    await flush();
    expect(r.frames()).toHaveLength(1);
    expect(r.frames()[0]?.['method']).toBe('approval.request');
    r.line({ jsonrpc: '2.0', id: r.frames()[0]?.['id'], result: 'approve' });
    await flush();
    expect(r.frames()[1]).toEqual({ jsonrpc: '2.0', id: 1, result: 'outer got approve' });
    expect(r.peer.stats.pending).toBe(0);
    expect(r.peer.stats.inflight).toBe(0);
  });

  test('a handler that closes the peer does not make it write or throw', async () => {
    const r = rig();
    r.handlers.set('closer', async () => {
      r.peer.close('handler closed it');
      return 'x';
    });
    r.line({ jsonrpc: '2.0', id: 1, method: 'closer' });
    await flush();
    expect(r.calls).toHaveLength(1);
    expect(r.sent).toHaveLength(0);
    expect(r.peer.stats.inflight).toBe(0);
  });

  test('two peers wired together (synchronously) complete a round trip in both directions', async () => {
    const peers = {} as { server: RpcPeer; client: RpcPeer };
    const clock = new FakeClock();
    const toLine =
      (to: () => RpcPeer) =>
      (msg: unknown): SendResult => {
        to().receive({ kind: 'line', text: JSON.stringify(msg) });
        return 'written';
      };
    peers.server = new RpcPeer({
      role: 'server',
      write: toLine(() => peers.client),
      onRequest: async (method, params) => {
        if (method === 'session.send') {
          const d = await peers.server.request<{ decision: string }>('approval.request', {
            for: params,
          });
          return { turn: 1, decision: d.decision };
        }
        throw new RpcError(RPC_ERRORS.methodNotFound, { code: 'method_not_found' });
      },
      onNotification: () => undefined,
      limits: { maxInflight: 8, maxPendingOutbound: 8, maxConsecutiveErrors: 8 },
      onFatal: () => undefined,
      clock,
    });
    peers.client = new RpcPeer({
      role: 'client',
      write: toLine(() => peers.server),
      onRequest: (method) =>
        Promise.resolve(method === 'approval.request' ? { decision: 'reject' } : null),
      onNotification: () => undefined,
      limits: { maxInflight: 8, maxPendingOutbound: 8, maxConsecutiveErrors: 8 },
      onFatal: () => undefined,
      clock,
    });
    await expect(peers.client.request('session.send', { text: 'hi' })).resolves.toEqual({
      turn: 1,
      decision: 'reject',
    });
    await expect(peers.client.request('nope', {})).rejects.toMatchObject({ code: -32601 });
    expect(
      peers.client.stats.pending +
        peers.server.stats.pending +
        peers.client.stats.inflight +
        peers.server.stats.inflight,
    ).toBe(0);
    expect(clock.timers).toBe(0);
  });

  test('two peers that answer every error never answer each other in a loop', async () => {
    const ends = {} as { a: RpcPeer; b: RpcPeer };
    let aWrites = 0;
    let bWrites = 0;
    const base = {
      limits: { maxInflight: 4, maxPendingOutbound: 4, maxConsecutiveErrors: 1_000_000 },
      onFatal: () => undefined,
      onNotification: () => undefined,
      onRequest: () => Promise.reject(new Error('x')),
    };
    ends.a = new RpcPeer({
      ...base,
      role: 'server',
      write: (m) => {
        aWrites++;
        ends.b.receive({ kind: 'line', text: JSON.stringify(m) });
        return 'written';
      },
    });
    ends.b = new RpcPeer({
      ...base,
      role: 'client',
      write: (m) => {
        bWrites++;
        ends.a.receive({ kind: 'line', text: JSON.stringify(m) });
        return 'written';
      },
    });
    for (let i = 0; i < 100; i++) ends.a.receive({ kind: 'line', text: '{bad' });
    for (let i = 0; i < 100; i++) ends.b.receive({ kind: 'line', text: '[1]' });
    await flush();
    // each bad line is answered once; the answers are responses, and nobody answers a response
    expect(aWrites).toBe(100);
    expect(bWrites).toBe(100);
    expect(ends.a.stats.droppedResponses).toBe(100);
    expect(ends.b.stats.droppedResponses).toBe(100);
  });
});

// ---------- construction ----------

const baseOptions = (): RpcPeerOptions => ({
  role: 'server',
  write: () => 'written',
  onRequest: () => Promise.resolve(null),
  onNotification: () => undefined,
  limits: { maxInflight: 1, maxPendingOutbound: 1, maxConsecutiveErrors: 1 },
  onFatal: () => undefined,
});

describe('construction', () => {
  const base = (): RpcPeerOptions => ({
    role: 'server',
    write: () => 'written',
    onRequest: () => Promise.resolve(null),
    onNotification: () => undefined,
    limits: { maxInflight: 1, maxPendingOutbound: 1, maxConsecutiveErrors: 1 },
    onFatal: () => undefined,
  });

  test.each([
    ['maxInflight 0', { maxInflight: 0, maxPendingOutbound: 1, maxConsecutiveErrors: 1 }],
    ['maxPendingOutbound -1', { maxInflight: 1, maxPendingOutbound: -1, maxConsecutiveErrors: 1 }],
    [
      'maxConsecutiveErrors 1.5',
      { maxInflight: 1, maxPendingOutbound: 1, maxConsecutiveErrors: 1.5 },
    ],
    ['maxInflight NaN', { maxInflight: NaN, maxPendingOutbound: 1, maxConsecutiveErrors: 1 }],
  ])('%s is refused', (_n, limits) => {
    expect(() => new RpcPeer({ ...base(), limits })).toThrow(RangeError);
  });

  test('an unknown role and a bad handlerTimeoutMs are refused', () => {
    expect(() => new RpcPeer({ ...base(), role: 'peer' as never })).toThrow(TypeError);
    expect(() => new RpcPeer({ ...base(), handlerTimeoutMs: 0 })).toThrow(RangeError);
    expect(() => new RpcPeer({ ...base(), handlerTimeoutMs: 2 ** 31 })).toThrow(RangeError);
  });

  test('a fresh peer has zero stats', () => {
    expect(new RpcPeer(base()).stats).toEqual({
      droppedResponses: 0,
      protocolErrors: 0,
      inflight: 0,
      pending: 0,
      ignoredNotifications: 0,
      internalErrors: 0,
    });
  });

  test('a peer uses the real clock when none is given, and closes cleanly', async () => {
    const p = new RpcPeer({ ...base(), role: 'client', write: () => 'written' });
    const out = outcome(p.request('m', {}, { timeoutMs: 60_000 }));
    p.close('x');
    await flush();
    expect(out.state).toBe('err');
  });
});
