// SPDX-License-Identifier: Apache-2.0
// Seeded fuzzing of the JSON-RPC peer, in three layers. The same seed gives the same run everywhere; the work is
// bounded by the iteration counts (FUZZ_ITERATIONS, FUZZ_SEED override them); time is a FakeClock.
//   1. bytes: random bytes and mutated valid messages go through the real LineSplitter into the peer, whose output goes
//      through the real FrameWriter. Whatever happens: nothing throws, nothing is rejected unhandled, every byte written
//      is a well-formed frame carrying only fixed text, a handler only ever sees validated input, and when it is all
//      over nothing is pending, running or timed.
//   2. a model of the server side: well-formed requests with ids from a small pool (so they collide), checked against a
//      reference that says exactly which frame each one must produce: one answer per request, never two, never none.
//   3. a model of the client side: requests, answers, timeouts, aborts and close, checked so that every request
//      promise settles exactly once, in the way the reference says.
import { describe, expect, test } from 'vitest';
import {
  RPC_ERROR_MESSAGES,
  RPC_ERRORS,
  RpcClosedError,
  RpcError,
  RpcTimeoutError,
} from './errors';
import { FrameWriter, LineSplitter, type ByteSink } from './framing';
import { deferred, FakeClock, flush, outcome } from './jsonrpc.testkit';
import { isValidRequestId, RpcPeer, type MethodSpec, type PeerFatalReason } from './jsonrpc';
import { s, validate } from './schema';

const ITERATIONS = Number(process.env['FUZZ_ITERATIONS'] ?? 10_000);
const SEED = Number(process.env['FUZZ_SEED'] ?? 0x7a9c);
const CANARY = 'CANARY-c0ffee77';
const KNOWN_CODES = new Set<number>(Object.values(RPC_ERRORS));
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rand = () => number;
const int = (r: Rand, n: number): number => Math.floor(r() * n);
const pick = <T>(r: Rand, xs: readonly T[]): T => xs[int(r, xs.length)] as T;
const chance = (r: Rand, p: number): boolean => r() < p;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Obj = Record<string, any>;

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------- the peer under test, wired to the real framing ----------

const MAX_LINE = 2048;
const MAX_QUEUE = 64 * 1024;
const MAX_INFLIGHT = 6;
const MAX_PENDING = 6;

const METHOD_SPECS = new Map<string, MethodSpec>([
  ['ok', { params: s.object({ n: s.optional(s.int({ min: 0, max: 100 })) }) }],
  ['fail', { params: s.object({}, { open: true }) }],
  ['boom', { params: s.object({}, { open: true }) }],
  ['hang', { params: s.object({}, { open: true }) }],
  ['badresult', { params: s.object({}, { open: true }) }],
  ['callout', { params: s.object({}, { open: true }) }],
  ['strict.result', { params: s.object({}, { open: true }), result: s.object({ ok: s.bool() }) }],
]);

interface Violation {
  what: string;
}

class Harness {
  readonly clock = new FakeClock();
  readonly violations: Violation[] = [];
  readonly out: Uint8Array[] = [];
  readonly fatals: PeerFatalReason[] = [];
  readonly hung: { id: string | number; d: ReturnType<typeof deferred> }[] = [];
  readonly outbound: {
    id: string | number | undefined;
    o: ReturnType<typeof outcome>;
    ac?: AbortController;
  }[] = [];
  dispatched = 0;
  sinkFull = false;
  #drain: (() => void) | undefined;
  readonly writer: FrameWriter;
  readonly splitter = new LineSplitter({ maxLineBytes: MAX_LINE, maxDepth: 32 });
  readonly peer: RpcPeer;
  writerOverflowed = false;
  writeCalls = 0;
  writeCallsAtFatal = -1;
  dispatchedAtFatal = -1;

  constructor(
    readonly rand: Rand,
    maxErrors: number,
  ) {
    const sink: ByteSink = {
      write: (chunk) => {
        this.out.push(chunk);
        return !this.sinkFull;
      },
      onDrain: (cb) => {
        this.#drain = cb;
      },
    };
    this.writer = new FrameWriter({
      sink,
      maxLineBytes: 4096,
      maxQueueBytes: MAX_QUEUE,
      onOverflow: () => {
        this.writerOverflowed = true;
      },
      onError: () => this.violations.push({ what: 'sink error' }),
    });
    this.peer = new RpcPeer({
      role: 'server',
      write: (msg, o) => {
        this.writeCalls++;
        return this.writer.send(msg, o);
      },
      onRequest: (method, params, ctx) => this.#onRequest(method, params, ctx),
      onNotification: (method, params) => {
        const ok =
          typeof method === 'string' &&
          typeof params === 'object' &&
          params !== null &&
          !Array.isArray(params);
        if (!ok) this.violations.push({ what: 'notification handler got unvalidated input' });
      },
      limits: {
        maxInflight: MAX_INFLIGHT,
        maxPendingOutbound: MAX_PENDING,
        maxConsecutiveErrors: maxErrors,
      },
      onFatal: (reason) => {
        this.fatals.push(reason);
        this.writeCallsAtFatal = this.writeCalls;
        this.dispatchedAtFatal = this.dispatched;
      },
      methods: METHOD_SPECS,
      clock: this.clock,
      handlerTimeoutMs: 3000,
    });
  }

  drain(): void {
    this.sinkFull = false;
    const cb = this.#drain;
    this.#drain = undefined;
    cb?.();
  }

  #onRequest(
    method: string,
    params: unknown,
    ctx: { id: string | number; signal: AbortSignal },
  ): Promise<unknown> {
    this.dispatched++;
    // INVARIANT: only an allow-listed method, with validated params and a valid id, ever gets here
    const spec = METHOD_SPECS.get(method);
    if (spec === undefined) this.violations.push({ what: `dispatched an unlisted method` });
    else if (!validate(spec.params, params).ok)
      this.violations.push({ what: 'dispatched unvalidated params' });
    if (!isValidRequestId(ctx.id)) this.violations.push({ what: 'dispatched an invalid id' });
    switch (method) {
      case 'ok':
        return Promise.resolve({ done: true });
      case 'fail':
        return Promise.reject(new RpcError(RPC_ERRORS.sessionError, { code: 'h_fail' }));
      case 'boom':
        return Promise.reject(new Error(`${CANARY} boom`));
      case 'badresult':
        return Promise.resolve({ n: 1n });
      case 'strict.result':
        return Promise.resolve(chance(this.rand, 0.5) ? { ok: true } : { ok: 'no', leak: CANARY });
      case 'callout':
        return this.peer
          .request('approval.request', { n: 1 }, { timeoutMs: 100, signal: ctx.signal })
          .then(() => ({ called: true }));
      default: {
        // hang: until released, aborted or timed out by the peer
        const d = deferred();
        this.hung.push({ id: ctx.id, d });
        ctx.signal.addEventListener('abort', () => d.reject(new Error('aborted')), { once: true });
        return d.promise;
      }
    }
  }

  releaseOne(): void {
    const i = int(this.rand, this.hung.length);
    const h = this.hung.splice(i, 1)[0];
    if (h === undefined) return;
    if (chance(this.rand, 0.5)) h.d.resolve({ released: true });
    else h.d.reject(new RpcError(RPC_ERRORS.sessionError, { code: 'h_fail' }));
  }

  /** Every line written so far, parsed; a line that is not a well-formed frame is a violation. */
  frames(): Obj[] {
    const all = concat(this.out);
    const text = dec.decode(all);
    const lines = text.split('\n');
    if (lines.at(-1) !== '') this.violations.push({ what: 'output does not end with a newline' });
    lines.pop();
    const frames: Obj[] = [];
    for (const line of lines) {
      let f: unknown;
      try {
        f = JSON.parse(line);
      } catch {
        this.violations.push({ what: 'output line is not JSON' });
        continue;
      }
      frames.push(f as Obj);
    }
    return frames;
  }
}

/** One output frame must be a well-formed JSON-RPC message that carries only fixed text. */
function checkFrame(f: Obj, h: Harness): void {
  const bad = (what: string): void => {
    h.violations.push({ what });
  };
  if (typeof f !== 'object' || f === null || Array.isArray(f)) return bad('frame is not an object');
  if (f['jsonrpc'] !== '2.0') return bad('frame has no jsonrpc 2.0');
  const keys = Object.keys(f).sort().join(',');
  if (typeof f['method'] === 'string') {
    // a request or a notification this peer sent
    if (
      !/^(id,jsonrpc,method,params|id,jsonrpc,method|jsonrpc,method,params|jsonrpc,method)$/.test(
        keys,
      )
    )
      bad(`odd request keys ${keys}`);
    if ('id' in f && !(typeof f['id'] === 'string' && /^s:[0-9a-f]{16}:\d+$/.test(f['id'])))
      bad('request id is not a server id');
    return;
  }
  if (f['id'] !== null && !isValidRequestId(f['id'])) bad('response id is not valid');
  const hasResult = 'result' in f;
  const hasError = 'error' in f;
  if (hasResult === hasError) return bad('response must have exactly one of result and error');
  if (hasResult) {
    if (f['id'] === null) bad('a result with a null id');
    return;
  }
  const e = f['error'] as Obj;
  if (typeof e !== 'object' || e === null) return bad('error is not an object');
  if (!KNOWN_CODES.has(e['code'])) bad('error code is not in the table');
  if (e['message'] !== RPC_ERROR_MESSAGES[e['code'] as number])
    bad('error message is not the fixed one');
  const data = e['data'] as Obj | undefined;
  if (data !== undefined) {
    if (
      typeof data !== 'object' ||
      data === null ||
      typeof data['code'] !== 'string' ||
      !/^[a-z][a-z0-9_]{0,47}$/.test(data['code'])
    )
      bad('error data is not typed');
  }
  if (
    f['id'] === null &&
    e['code'] !== RPC_ERRORS.parse &&
    e['code'] !== RPC_ERRORS.invalidRequest &&
    e['code'] !== RPC_ERRORS.internal &&
    e['code'] !== RPC_ERRORS.invalidParams &&
    e['code'] !== RPC_ERRORS.methodNotFound &&
    e['code'] !== RPC_ERRORS.overloaded
  )
    bad('null-id error with an odd code');
}

// ---------- generators ----------

const POOL_IDS: readonly unknown[] = [
  1,
  2,
  3,
  '1',
  '2',
  'a',
  0,
  9007199254740991,
  's:0000000000000000:1',
  'x'.repeat(64),
];
const BAD_IDS: readonly unknown[] = [
  null,
  true,
  1.5,
  -1,
  '',
  'a b',
  'x'.repeat(65),
  9007199254740992,
  [],
  {},
  `${CANARY} id`,
  'caf\u00e9',
];
const GOOD_METHODS = ['ok', 'fail', 'boom', 'hang', 'badresult', 'callout', 'strict.result'];
const BAD_METHODS: readonly unknown[] = [
  '__proto__',
  'constructor',
  'toString',
  'hasOwnProperty',
  'prototype',
  '',
  'nope',
  `${CANARY}.method`,
  'a b',
  'x'.repeat(65),
  5,
  null,
  [],
  {},
];
const HOSTILE_VALUES: readonly string[] = [
  'null',
  'true',
  '1.5',
  '-0',
  '1e999',
  '9007199254740993',
  '""',
  `"${CANARY}"`,
  '"\\ud800"',
  '"\\u0000"',
  '[]',
  '{}',
  '[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[1]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]',
  `{"__proto__":{"x":1},"${CANARY}":1}`,
];

function validParams(r: Rand, method: unknown): unknown {
  if (method === 'ok') return chance(r, 0.5) ? { n: int(r, 101) } : {};
  const x = int(r, 4);
  if (x === 0) return {};
  if (x === 1) return { k: CANARY };
  if (x === 2) return { nested: { a: [1, 2, { b: null }] } };
  return { n: int(r, 1000) };
}

function genMessage(r: Rand, h: Harness): string {
  const pendingOut = h.outbound.filter((o) => o.id !== undefined).map((o) => o.id);
  const id = pendingOut.length > 0 && chance(r, 0.15) ? pick(r, pendingOut) : pick(r, POOL_IDS);
  const kind = int(r, 100);
  let msg: Obj;
  if (kind < 38) {
    const method = chance(r, 0.82) ? pick(r, GOOD_METHODS) : pick(r, BAD_METHODS);
    msg = { jsonrpc: '2.0', id, method, params: validParams(r, method) };
    if (chance(r, 0.1)) delete msg['params'];
  } else if (kind < 50) {
    msg = {
      jsonrpc: '2.0',
      method: pick(r, [...GOOD_METHODS, 'turn.started', ...(BAD_METHODS as string[])]),
      params: validParams(r, 'x'),
    };
  } else if (kind < 66) {
    const resp: Obj = { jsonrpc: '2.0', id };
    const form = int(r, 6);
    if (form <= 2) resp['result'] = { decision: 'approve' };
    else if (form === 3) resp['error'] = { code: -32603, message: 'm', data: { code: 'x_y' } };
    else if (form === 4) {
      resp['result'] = 1;
      resp['error'] = { code: 1, message: 'm' };
    }
    msg = resp;
  } else if (kind < 76) {
    msg = { jsonrpc: '2.0', id: pick(r, BAD_IDS), method: pick(r, GOOD_METHODS), params: {} };
  } else if (kind < 84) {
    msg = pick(r, [
      [{ jsonrpc: '2.0', id: 1, method: 'ok' }],
      [],
      [1],
      { jsonrpc: '1.0', id: 1, method: 'ok' },
      { id: 1, method: 'ok' },
      { jsonrpc: '2.0', id: 1, method: 'ok', extra: 1 },
      {},
      { jsonrpc: '2.0' },
    ]) as Obj;
  } else {
    // a well-formed request with one hostile value swapped in
    const text = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: pick(r, GOOD_METHODS),
      params: { k: 'VALUE' },
    });
    return text.replace('"VALUE"', pick(r, HOSTILE_VALUES));
  }
  return JSON.stringify(msg);
}

function mutateText(r: Rand, text: string): string {
  let t = text;
  const n = 1 + int(r, 3);
  for (let i = 0; i < n; i++) {
    const at = int(r, t.length + 1);
    switch (int(r, 6)) {
      case 0:
        t = t.slice(0, at) + t.slice(at + 1 + int(r, 3));
        break;
      case 1:
        t =
          t.slice(0, at) +
          pick(r, [
            '"',
            '\\',
            '{',
            '}',
            '[',
            ']',
            ',',
            ':',
            '\u2028',
            '\u0085',
            ' ',
            'é',
            '\ud83d\ude00',
            '\\ud800',
            '\\u0000',
            CANARY,
          ]) +
          t.slice(at);
        break;
      case 2:
        t = t.slice(0, at);
        break;
      case 3:
        t = t.slice(0, at) + t.slice(Math.max(0, at - 10), at) + t.slice(at);
        break;
      case 4:
        t = t.replace(
          /"jsonrpc":"2.0"/,
          pick(r, ['"jsonrpc":"2.0","jsonrpc":"1.0"', '"jsonrpc":2', '"jsonrpc":null']),
        );
        break;
      default:
        t = `${t}${pick(r, ['', ' ', '\r', '\t', '\u0000'])}`;
    }
  }
  return t;
}

function randomBytes(r: Rand): Uint8Array {
  const n = int(r, 64);
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++)
    b[i] = chance(r, 0.15)
      ? pick(r, [0x0a, 0x0d, 0x00, 0x22, 0x5c, 0x7b, 0x7d, 0xff, 0xc0, 0xef])
      : int(r, 256);
  return b;
}

function toBytes(r: Rand, line: string, h: Harness): Uint8Array {
  let bytes = enc.encode(line);
  if (chance(r, 0.03))
    bytes = enc.encode(
      `${line.slice(0, 20)}${' '.repeat(MAX_LINE + int(r, 500))}${line.slice(20)}`,
    );
  const terminator = chance(r, 0.07)
    ? new Uint8Array(0)
    : chance(r, 0.1)
      ? enc.encode('\r\n')
      : enc.encode('\n');
  if (chance(r, 0.04)) return concat([bytes, terminator, randomBytes(r), terminator]);
  if (chance(r, 0.02)) bytes = concat([new Uint8Array([0xef, 0xbb, 0xbf]), bytes]);
  void h;
  return concat([bytes, terminator]);
}

function feed(h: Harness, bytes: Uint8Array): void {
  let at = 0;
  while (at < bytes.length) {
    const n = chance(h.rand, 0.3) ? 1 + int(h.rand, 3) : 1 + int(h.rand, 200);
    const chunk = bytes.slice(at, at + n);
    at += n;
    for (const ev of h.splitter.push(chunk)) h.peer.receive(ev);
  }
}

// ---------- layer 1: bytes ----------

describe('fuzz: random bytes never crash the peer', () => {
  test(`${ITERATIONS} random byte streams and mutated messages: the invariants hold`, async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    const RUNS = 20;
    const perRun = Math.max(1, Math.floor(ITERATIONS / RUNS));
    let totalDispatched = 0;
    let totalFrames = 0;
    let fatalRuns = 0;
    try {
      for (let run = 0; run < RUNS; run++) {
        const rand = rng(SEED + run * 7919);
        const h = new Harness(rand, run % 2 === 0 ? 1_000_000 : 25);
        let nextSignal = 0;
        for (let step = 0; step < perRun; step++) {
          const x = rand();
          if (x < 0.55)
            feed(
              h,
              toBytes(
                rand,
                chance(rand, 0.35) ? mutateText(rand, genMessage(rand, h)) : genMessage(rand, h),
                h,
              ),
            );
          else if (x < 0.63) feed(h, randomBytes(rand));
          else if (x < 0.72) {
            const ac = chance(rand, 0.3) ? new AbortController() : undefined;
            const o = outcome(
              h.peer.request(
                'approval.request',
                { n: nextSignal++ },
                {
                  timeoutMs: pick(rand, [50, 500, 5000]),
                  ...(ac === undefined ? {} : { signal: ac.signal }),
                },
              ),
            );
            const sent = h.frames().at(-1);
            h.outbound.push({
              id:
                typeof sent?.['id'] === 'string' && typeof sent['method'] === 'string'
                  ? (sent['id'] as string)
                  : undefined,
              o,
              ...(ac === undefined ? {} : { ac }),
            });
          } else if (x < 0.78) h.clock.advance(pick(rand, [1, 40, 400, 4000]));
          else if (x < 0.85) h.releaseOne();
          else if (x < 0.9) h.drain();
          else if (x < 0.93) h.sinkFull = true;
          else if (x < 0.95) h.outbound[int(rand, h.outbound.length)]?.ac?.abort();
          else if (x < 0.97)
            h.peer.notify('message.delta', { text: 'x' }, { droppable: chance(rand, 0.5) });
          if (step % 9 === 0) await flush();
          // bounds that must hold at every step
          if (h.peer.stats.pending > MAX_PENDING)
            h.violations.push({ what: 'pending above its cap' });
          if (h.peer.stats.inflight > MAX_INFLIGHT)
            h.violations.push({ what: 'inflight above its cap' });
          if (h.writer.queuedBytes > MAX_QUEUE)
            h.violations.push({ what: 'write queue above its bound' });
        }
        // the end of the stream, then release everything and let time run out
        for (const ev of h.splitter.end()) h.peer.receive(ev);
        h.drain();
        while (h.hung.length > 0) h.releaseOne();
        await flush();
        h.clock.advance(1_000_000);
        await flush();
        h.drain();
        if (h.fatals.length > 0) {
          fatalRuns++;
          // after a fatal error nothing more is read, run or written
          if (h.writeCalls !== h.writeCallsAtFatal)
            h.violations.push({ what: 'wrote after fatal' });
          if (h.dispatched !== h.dispatchedAtFatal)
            h.violations.push({ what: 'ran a handler after fatal' });
        }
        h.peer.close('end');
        await flush();
        h.clock.advance(1_000_000);
        await flush();

        // the invariants after the run
        const frames = h.frames();
        for (const f of frames) checkFrame(f, h);
        const serialised = concat(h.out);
        expect(dec.decode(serialised)).not.toContain(`${CANARY} boom`);
        expect(h.peer.stats.pending, `run ${run}: pending`).toBe(0);
        expect(h.peer.stats.inflight, `run ${run}: inflight`).toBe(0);
        expect(h.clock.timers, `run ${run}: timers`).toBe(0);
        for (const o of h.outbound)
          expect(o.o.count, `run ${run}: a request settled exactly once`).toBe(1);
        expect(h.fatals.length, `run ${run}: fatal at most once`).toBeLessThanOrEqual(1);
        expect(h.violations, `run ${run}`).toEqual([]);
        // an error's body never carries text that only the INPUT held (its id may: a valid id is echoed as it came)
        for (const f of frames) {
          if ('error' in f) expect(JSON.stringify(f['error'])).not.toContain(CANARY);
        }
        totalDispatched += h.dispatched;
        totalFrames += frames.length;
      }
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    expect(rejections).toEqual([]);
    // the fuzz really exercised the peer
    expect(totalDispatched).toBeGreaterThan(RUNS * 5);
    expect(totalFrames).toBeGreaterThan(RUNS * 20);
    expect(fatalRuns).toBeGreaterThan(0); // the low-limit runs really end in a fatal error
  }, 120_000);
});

// ---------- layer 2: the server side against a reference ----------

describe('fuzz: model of the inbound side', () => {
  test('every request is answered exactly once, whatever the order and the collisions', async () => {
    const CAP = 3;
    const RUNS = 30;
    const STEPS = Math.max(1, Math.floor(ITERATIONS / RUNS / 5));
    for (let run = 0; run < RUNS; run++) {
      const rand = rng(SEED + 1_000_003 * (run + 1));
      const sent: Obj[] = [];
      const holds = new Map<string | number, ReturnType<typeof deferred>>();
      const peer = new RpcPeer({
        role: 'server',
        write: (m) => {
          sent.push(m as Obj);
          return 'written';
        },
        onRequest: (method, _p, ctx) => {
          switch (method) {
            case 'ok':
              return Promise.resolve({ id: ctx.id });
            case 'fail':
              return Promise.reject(new RpcError(RPC_ERRORS.sessionError, { code: 'h_fail' }));
            case 'boom':
              return Promise.reject(new Error(CANARY));
            case 'badresult':
              return Promise.resolve({ n: 1n });
            case 'nope':
              return Promise.reject(
                new RpcError(RPC_ERRORS.methodNotFound, { code: 'method_not_found' }),
              );
            default: {
              const d = deferred();
              holds.set(ctx.id, d);
              return d.promise;
            }
          }
        },
        onNotification: () => undefined,
        limits: { maxInflight: CAP, maxPendingOutbound: 2, maxConsecutiveErrors: 1_000_000 },
        onFatal: () => undefined,
        clock: new FakeClock(),
      });
      // the reference
      const open = new Set<string | number>(); // ids in flight (a hung request)
      const idPool: (string | number)[] = [1, 2, '1', '2', 'a', 0];
      let expectedDropped = 0;
      for (let step = 0; step < STEPS; step++) {
        const before = sent.length;
        let expected: Obj[] = [];
        const x = rand();
        if (x < 0.5) {
          const id = pick(rand, idPool);
          const method = pick(rand, ['ok', 'fail', 'boom', 'badresult', 'hang', 'hang', 'nope']);
          peer.receive({ kind: 'line', text: JSON.stringify({ jsonrpc: '2.0', id, method }) });
          if (open.has(id))
            expected = [
              {
                jsonrpc: '2.0',
                id: null,
                error: { code: -32600, message: 'Invalid request', data: { code: 'duplicate_id' } },
              },
            ];
          else if (open.size >= CAP)
            expected = [
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32007, message: 'Server busy', data: { code: 'overloaded' } },
              },
            ];
          else if (method === 'nope')
            expected = [
              {
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32601,
                  message: 'Method not found',
                  data: { code: 'method_not_found' },
                },
              },
            ];
          else if (method === 'ok') expected = [{ jsonrpc: '2.0', id, result: { id } }];
          else if (method === 'fail')
            expected = [
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32012, message: 'Session error', data: { code: 'h_fail' } },
              },
            ];
          else if (method === 'boom')
            expected = [
              {
                jsonrpc: '2.0',
                id,
                error: { code: -32603, message: 'Internal error', data: { code: 'internal' } },
              },
            ];
          else if (method === 'badresult')
            expected = [
              {
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32603,
                  message: 'Internal error',
                  data: { code: 'invalid_result' },
                },
              },
            ];
          else open.add(id); // hang
        } else if (x < 0.7 && open.size > 0) {
          const id = pick(rand, [...open]);
          const d = holds.get(id) as ReturnType<typeof deferred>;
          holds.delete(id);
          open.delete(id);
          if (chance(rand, 0.5)) {
            d.resolve({ released: id });
            expected = [{ jsonrpc: '2.0', id, result: { released: id } }];
          } else {
            d.reject(new RpcError(RPC_ERRORS.turnInProgress));
            expected = [
              { jsonrpc: '2.0', id, error: { code: -32004, message: 'A turn is in progress' } },
            ];
          }
        } else if (x < 0.8) {
          // a response to something we never asked, or a repeat: dropped, no frame
          peer.receive({
            kind: 'line',
            text: JSON.stringify({ jsonrpc: '2.0', id: pick(rand, idPool), result: 1 }),
          });
          expectedDropped++;
        } else if (x < 0.9) {
          // a notification, valid or not: never a frame
          peer.receive({
            kind: 'line',
            text: JSON.stringify(
              pick(rand, [
                { jsonrpc: '2.0', method: 'n' },
                { jsonrpc: '2.0', method: 'n', params: [] },
                { method: 'n' },
                { jsonrpc: '2.0', method: '__proto__' },
              ]),
            ),
          });
        } else {
          // an invalid request carrying an id that may be in flight: its error must not carry that id
          const id = pick(rand, idPool);
          peer.receive({
            kind: 'line',
            text: JSON.stringify({ jsonrpc: '1.0', id, method: 'ok' }),
          });
          expected = [
            {
              jsonrpc: '2.0',
              id: open.has(id) ? null : id,
              error: {
                code: -32600,
                message: 'Invalid request',
                data: { code: 'invalid_request' },
              },
            },
          ];
        }
        await flush();
        const got = sent.slice(before);
        const norm = (fs: Obj[]): string[] => fs.map((f) => JSON.stringify(f)).sort();
        expect(norm(got), `run ${run} step ${step}`).toEqual(norm(expected));
        expect(peer.stats.inflight, `run ${run} step ${step}`).toBe(open.size);
      }
      // release everything: each hung request is answered once, and then nothing is left
      for (const [id, d] of holds) {
        const before = sent.length;
        d.resolve(1);
        await flush();
        expect(sent.length - before, `run ${run} final ${String(id)}`).toBe(1);
      }
      expect(peer.stats.inflight).toBe(0);
      expect(peer.stats.droppedResponses).toBe(expectedDropped);
      expect(JSON.stringify(sent)).not.toContain(CANARY);
      // each id has at most one answer per dispatch: the count of non-null-id frames equals the dispatches' answers
      peer.close('end');
    }
  }, 60_000);
});

// ---------- layer 3: the client side against a reference ----------

describe('fuzz: model of the outbound side', () => {
  test('every request settles exactly once and the table is empty after close', async () => {
    const RUNS = 30;
    const STEPS = Math.max(1, Math.floor(ITERATIONS / RUNS / 3));
    for (let run = 0; run < RUNS; run++) {
      const rand = rng(SEED + 2_000_003 * (run + 1));
      const clock = new FakeClock();
      const sent: Obj[] = [];
      const CAP = 5;
      const peer = new RpcPeer({
        role: rand() < 0.5 ? 'client' : 'server',
        write: (m) => {
          sent.push(m as Obj);
          return 'written';
        },
        onRequest: () => Promise.resolve(null),
        onNotification: () => undefined,
        limits: { maxInflight: 4, maxPendingOutbound: CAP, maxConsecutiveErrors: 1_000_000 },
        onFatal: () => undefined,
        clock,
      });
      interface Req {
        id: string | number;
        o: ReturnType<typeof outcome>;
        deadline: number;
        ac?: AbortController;
        want: 'pending' | 'ok' | 'rpc' | 'timeout' | 'abort' | 'closed';
      }
      const reqs: Req[] = [];
      const livePending = (): Req[] => reqs.filter((q) => q.want === 'pending');
      let expectedDropped = 0;
      for (let step = 0; step < STEPS; step++) {
        const x = rand();
        if (x < 0.3) {
          const timeoutMs = pick(rand, [10, 100, 1000]);
          const ac = chance(rand, 0.3) ? new AbortController() : undefined;
          const before = sent.length;
          const o = outcome(
            peer.request(
              'm',
              {},
              { timeoutMs, ...(ac === undefined ? {} : { signal: ac.signal }) },
            ),
          );
          if (livePending().length >= CAP) {
            await flush();
            expect(sent.length).toBe(before);
            expect(o.state).toBe('err');
            expect((o.value as RpcError).code).toBe(RPC_ERRORS.overloaded);
          } else {
            expect(sent.length).toBe(before + 1);
            reqs.push({
              id: sent.at(-1)?.['id'] as string | number,
              o,
              deadline: clock.now + timeoutMs,
              ...(ac === undefined ? {} : { ac }),
              want: 'pending',
            });
          }
        } else if (x < 0.55) {
          const live = livePending();
          const target = live.length > 0 && chance(rand, 0.8) ? pick(rand, live) : undefined;
          if (target !== undefined) {
            const asError = chance(rand, 0.3);
            peer.receive({
              kind: 'line',
              text: JSON.stringify(
                asError
                  ? {
                      jsonrpc: '2.0',
                      id: target.id,
                      error: { code: -32012, message: 'm', data: { code: 'x' } },
                    }
                  : { jsonrpc: '2.0', id: target.id, result: { v: 1 } },
              ),
            });
            target.want = asError ? 'rpc' : 'ok';
          } else {
            // a response for a settled request, or one that never existed: dropped
            const old = reqs.length > 0 ? pick(rand, reqs).id : 'never';
            if (!livePending().some((q) => q.id === old)) {
              peer.receive({
                kind: 'line',
                text: JSON.stringify({ jsonrpc: '2.0', id: old, result: 1 }),
              });
              expectedDropped++;
            }
          }
        } else if (x < 0.8) {
          const ms = pick(rand, [1, 9, 10, 99, 500, 1000]);
          clock.advance(ms);
          for (const q of livePending()) if (q.deadline <= clock.now) q.want = 'timeout';
        } else if (x < 0.9) {
          const q = livePending().find((c) => c.ac !== undefined);
          if (q !== undefined) {
            q.ac?.abort(new Error('stop'));
            q.want = 'abort';
          }
        } else {
          // a message that is not a response: it must not touch the table
          peer.receive({ kind: 'line', text: JSON.stringify({ jsonrpc: '2.0', method: 'x' }) });
        }
        await flush();
        for (const q of reqs) {
          const state =
            q.o.state === 'pending'
              ? 'pending'
              : q.o.state === 'ok'
                ? 'ok'
                : q.o.value instanceof RpcTimeoutError
                  ? 'timeout'
                  : q.o.value instanceof RpcClosedError
                    ? 'closed'
                    : q.o.value instanceof RpcError
                      ? 'rpc'
                      : 'abort';
          expect(state, `run ${run} step ${step} id ${String(q.id)}`).toBe(q.want);
          expect(q.o.count).toBeLessThanOrEqual(1);
        }
        expect(peer.stats.pending).toBe(livePending().length);
        expect(clock.timers).toBe(livePending().length);
      }
      expect(peer.stats.droppedResponses).toBe(expectedDropped);
      peer.close('end');
      await flush();
      for (const q of reqs) {
        if (q.want === 'pending') q.want = 'closed';
        expect(q.o.count, `run ${run}: exactly once`).toBe(1);
      }
      expect(
        reqs.filter((q) => q.want === 'closed').every((q) => q.o.value instanceof RpcClosedError),
      ).toBe(true);
      expect(peer.stats.pending).toBe(0);
      expect(clock.timers).toBe(0);
    }
  }, 60_000);
});
