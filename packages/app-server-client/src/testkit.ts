// SPDX-License-Identifier: Apache-2.0
// For the tests of this package only (nothing exported from index.ts reaches it): a scripted server on the other end of a
// transport, and a clock that moves only when told. It answers with whatever the test gives it, VALID OR NOT: the client
// under test is what must tell them apart.
import type { PeerClock } from '@frapto/app-server-protocol';
import type { Transport, TransportCloseInfo } from './transport';

export const SID_A = 's_aaaaaaaaaaaaaaaa';
export const SID_B = 's_bbbbbbbbbbbbbbbb';

export interface Frame {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** A clock that only moves when told: no test depends on the wall clock. */
export class FakeClock implements PeerClock {
  now = 0;
  #next = 1;
  readonly #timers = new Map<number, { at: number; cb: () => void }>();
  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.#next++;
    this.#timers.set(id, { at: this.now + ms, cb });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number);
  }
  get timers(): number {
    return this.#timers.size;
  }
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let best: [number, { at: number; cb: () => void }] | undefined;
      for (const e of this.#timers) {
        if (e[1].at <= target && (best === undefined || e[1].at < best[1].at)) best = e;
      }
      if (best === undefined) break;
      this.#timers.delete(best[0]);
      this.now = best[1].at;
      best[1].cb();
    }
    this.now = target;
  }
}

/** Lets every already-resolved promise chain run (a macrotask turn: the transports deliver in microtasks). */
export async function settle(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setTimeout(r, 0));
}

export async function until(cond: () => boolean, what = 'condition'): Promise<void> {
  // only how long a broken test takes to fail; a passing test never waits for it
  for (let i = 0; i < 2000; i++) {
    if (cond()) return;
    await new Promise<void>((r) => setTimeout(r, 1));
  }
  throw new Error(`never became true: ${what}`);
}

export function deferred<T>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

export const INIT_RESULT = {
  protocolVersion: 1,
  serverInfo: { name: 'frapto', version: '9.9.9' },
  capabilities: {
    compaction: true,
    undo: true,
    approvalModes: ['suggest', 'auto-edit', 'full-auto'],
    toolOutputDelta: false,
    attachments: false,
  },
  limits: {
    maxLineBytes: 1_048_576,
    maxSessions: 8,
    approvalTimeoutMs: 600_000,
    maxSendTextBytes: 524_288,
  },
};

export const startResult = (sessionId: string, over: Record<string, unknown> = {}) => ({
  sessionId,
  cwd: '/work',
  approvalMode: 'suggest',
  route: 'frapto/auto',
  warnings: [],
  trust: { permissions: 'none', instructions: 'none' },
  ...over,
});

export const approvalParams = (sessionId: string, over: Record<string, unknown> = {}) => ({
  sessionId,
  approvalId: 'ap_1',
  toolCallId: 'c1',
  turn: 1,
  tool: 'write_file',
  summary: { summary: 'write a.txt', paths: ['a.txt'] },
  reason: 'asks first',
  canRemember: true,
  hazards: 0,
  nonAscii: 0,
  timeoutMs: 600_000,
  ...over,
});

/** What a handler returns to answer with an error. */
export class Fail {
  constructor(
    readonly code: number,
    readonly message = 'x',
    readonly data?: unknown,
  ) {}
}

type Handler = (params: Record<string, unknown>, frame: Frame) => unknown;

export class FakeServer {
  /** Every frame the client sent, parsed. */
  readonly frames: Frame[] = [];
  /** Lines that were not JSON objects. */
  readonly junk: string[] = [];
  readonly #handlers = new Map<string, Handler>();
  readonly #seq = new Map<string, number>();
  readonly #waiting = new Map<number | string, (f: Frame) => void>();
  #buf = '';
  #nextId = 1000;
  readonly #enc = new TextEncoder();
  readonly #dec = new TextDecoder();
  /** How the connection ended, as this end saw it. */
  readonly closedWith: Promise<TransportCloseInfo>;

  constructor(readonly transport: Transport) {
    this.closedWith = new Promise((resolve) => transport.onClose(resolve));
    transport.onData((chunk) => this.#onData(chunk));
  }

  /** Answers a request: a returned value is the result (`undefined` = never answer), a `Fail` is an error. */
  on(method: string, h: Handler): this {
    this.#handlers.set(method, h);
    return this;
  }

  /** Answers every request with `result` (convenience for the handshake). */
  init(result: unknown = INIT_RESULT): this {
    return this.on('initialize', () => result);
  }

  #onData(chunk: Uint8Array): void {
    this.#buf += this.#dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = this.#buf.indexOf('\n')) >= 0) {
      const line = this.#buf.slice(0, nl);
      this.#buf = this.#buf.slice(nl + 1);
      let f: Frame;
      try {
        f = JSON.parse(line) as Frame;
      } catch {
        this.junk.push(line);
        continue;
      }
      this.frames.push(f);
      this.#dispatch(f);
    }
  }

  #dispatch(f: Frame): void {
    if (f.method !== undefined && f.id !== undefined && f.id !== null) {
      const h = this.#handlers.get(f.method);
      if (h === undefined) return;
      const out = h(f.params ?? {}, f);
      Promise.resolve(out).then(
        (r) => {
          if (r === undefined) return;
          if (r instanceof Fail)
            this.send({
              jsonrpc: '2.0',
              id: f.id,
              error: {
                code: r.code,
                message: r.message,
                ...(r.data !== undefined ? { data: r.data } : {}),
              },
            });
          else this.send({ jsonrpc: '2.0', id: f.id, result: r });
        },
        () => undefined,
      );
    } else if (f.method === undefined && f.id !== undefined && f.id !== null) {
      this.#waiting.get(f.id)?.(f);
    }
  }

  /** The requests of one method the client sent. */
  requests(method: string): Frame[] {
    return this.frames.filter((f) => f.method === method && f.id !== undefined);
  }

  line(text: string): void {
    this.transport.write(this.#enc.encode(`${text}\n`));
  }
  send(obj: unknown): void {
    this.line(JSON.stringify(obj));
  }
  /** Several frames in ONE write (they reach the client in one chunk). */
  batch(objs: unknown[]): void {
    this.transport.write(this.#enc.encode(objs.map((o) => `${JSON.stringify(o)}\n`).join('')));
  }
  notify(method: string, params: unknown): void {
    this.send(this.noteFrame(method, params));
  }
  noteFrame(method: string, params: unknown): unknown {
    return { jsonrpc: '2.0', method, params };
  }
  /** A notification of a session with the next `seq` of that session. */
  note(
    sessionId: string,
    method: string,
    params: Record<string, unknown> = {},
    seq?: number,
  ): number {
    const n = seq ?? (this.#seq.get(sessionId) ?? 0) + 1;
    this.#seq.set(sessionId, n);
    this.notify(method, { sessionId, seq: n, ...params });
    return n;
  }
  noteOf(sessionId: string, method: string, params: Record<string, unknown> = {}): unknown {
    const n = (this.#seq.get(sessionId) ?? 0) + 1;
    this.#seq.set(sessionId, n);
    return this.noteFrame(method, { sessionId, seq: n, ...params });
  }

  /** A request of the server; resolves with the client's answer frame. */
  ask(method: string, params: unknown): { id: number; answer: Promise<Frame> } {
    const id = this.#nextId++;
    const answer = new Promise<Frame>((resolve) => this.#waiting.set(id, resolve));
    this.send({ jsonrpc: '2.0', id, method, params });
    return { id, answer };
  }
  answersTo(id: number): Frame[] {
    return this.frames.filter((f) => f.id === id && f.method === undefined);
  }
}

export const completedParams = (turn = 1, over: Record<string, unknown> = {}) => ({
  turn,
  stopReason: 'complete',
  usage: { promptTokens: 10, completionTokens: 5 },
  toolCalls: 0,
  deniedCount: 0,
  ...over,
});
