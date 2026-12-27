// SPDX-License-Identifier: Apache-2.0
// JSON-RPC 2.0 over the NDJSON framing: one `RpcPeer` per connection, the same class on both ends. It talks to an
// UNTRUSTED process, so every rule below is written to hold whatever the other side sends. No Node module, no timer
// global but through an injectable clock: it runs in the browser (Frapto Desktop) as well, and tests move time by hand.
//
// What the peer guarantees (each is pinned by a test):
//   - Input is only ever a value that `validate` returned (a plain copy); the envelope is then checked member by member,
//     strictly: an unknown member, a wrong version, a request that also has a result ... is -32600. Batches are -32600
//     (`batch_unsupported`): this protocol has none, and the answer to an array would be an array of answers.
//   - A notification is never answered, however broken. A response is never answered either, so two peers cannot start
//     a ping-pong of errors. An error for a line that could not be understood has the id `null` and is `droppable`.
//   - A method name is looked up in a Map, after a syntax check (a dotted identifier of at most MAX_METHOD_NAME_CHARS)
//     and a check that it is not a name every object has (`__proto__`, `constructor`, `toString` ...). With a method
//     table the table is an allow-list and the params are checked by its schema before the handler runs; without one the
//     params are still a plain object, and the caller's `onRequest` is the allow-list.
//   - Ids: a request id is a safe integer >= 0 or a string of 1..MAX_ID_LENGTH of [A-Za-z0-9_.:-]. Ids of requests the
//     other side sent and ids of requests we sent live in two tables, so they cannot collide; 1 and "1" differ. An id
//     that is in flight is refused (`duplicate_id`) with a null id, so that error cannot be taken for an answer to the
//     first request. Ids we generate: `s:<64 random bits in hex>:<n>` (server role: unpredictable), 1, 2, 3 ... (client).
//   - The wire `message` of an error is a fixed text per code (errors.ts). `data` is typed. A handler's exception, its
//     text, its stack and anything it returns that is not plain data never reach the wire: a handler that throws something
//     that is not an RpcError of the table is -32603 `internal`; a result that `validate` refuses is -32603 `invalid_result`.
//   - The work is bounded: at most `maxInflight` handlers run (the next request is -32007 `overloaded`; the slot of a
//     handler stays taken until it really ends, even when its answer was already given), at most `maxPendingOutbound`
//     requests of ours wait (typed `overloaded`/`too_many_pending`), and `maxConsecutiveErrors` protocol errors in a row
//     end the connection (`onFatal`).
//   - Closing is exactly-once: every pending request is rejected with `RpcClosedError(reason)`, every running handler's
//     signal is aborted, every timer and abort listener is released, and from then on frames are ignored and nothing is
//     written. `receive` never throws.
//
//   - Duplicate keys (`{"method":"a","method":"b"}`) resolve to the last value, once, in the one JSON.parse; what is
//     validated is what runs. That holds only while NO other component decides from the raw text (a log line, a pre-filter
//     in another language): everything must read the validated copy, never the line.
//   - A handler that never settles cannot be freed; `handlerTimeoutMs` answers and aborts it, and `maxStuckHandlers` of
//     them end the connection (`onFatal('handlers_stuck')`). Handlers must honour `ctx.signal` and avoid large open params.
//
// What it does NOT do: handshake gating (`initialize` first) is the application's (Task 12); the peer only answers.

import {
  RPC_ERROR_MESSAGES,
  RPC_ERRORS,
  RpcClosedError,
  RpcError,
  RpcTimeoutError,
  sanitiseErrorData,
  type RpcErrorData,
} from './errors';
import { parseFrameText, type LineEvent, type SendResult } from './framing';
import { DEFAULT_REQUEST_TIMEOUT_MS, MAX_ID_LENGTH, MAX_METHOD_NAME_CHARS } from './limits';

/** The longest delay `setTimeout` holds; a larger one would fire after 1 ms. relay-client has the one other copy (this package has no dependencies); apps/cli's timeoutChain.test.ts pins them equal. */
export const MAX_TIMER_MS = 2 ** 31 - 1;
import { s, validate, type Issue, type Schema } from './schema';

// ---------- public types ----------

export type RpcId = string | number;

/** What a request handler is given besides the params. */
export interface RequestContext {
  readonly id: RpcId;
  /** Aborted when the peer closes, or when the handler timed out. */
  readonly signal: AbortSignal;
}

/** One entry of a method table: the schema of the params (and of the result, when it is to be checked). */
export interface MethodSpec {
  readonly params: Schema;
  readonly result?: Schema;
}

export interface NotificationSpec {
  readonly params: Schema;
}

/** The timers the peer uses. The default is the real one; tests pass a clock that moves only when told. */
export interface PeerClock {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type PeerFatalReason = 'too_many_protocol_errors' | 'write_overflow' | 'handlers_stuck';

export interface RpcPeerOptions {
  /** Decides the ids this peer makes: unpredictable ones (`server`) or a counter (`client`). */
  role: 'server' | 'client';
  /** The framing writer's `send`. A throw, or a value that is not a SendResult, is taken as `closed`. */
  write: (msg: unknown, o?: { droppable?: boolean }) => SendResult;
  /** Runs one request (method allow-listed, params validated). Its rejection is mapped to an error reply. */
  onRequest: (method: string, params: unknown, ctx: RequestContext) => Promise<unknown>;
  /** Runs one notification (params validated). Its errors are swallowed and counted. */
  onNotification: (method: string, params: unknown) => void;
  limits: {
    maxInflight: number;
    maxPendingOutbound: number;
    maxConsecutiveErrors: number;
    /** Handlers that timed out and still have not settled before the connection is ended. Default min(8, maxInflight). */
    maxStuckHandlers?: number;
  };
  /** Called once, after the peer closed itself, when the connection is to be ended. */
  onFatal: (reason: PeerFatalReason) => void;
  /** Makes the id of an outgoing request; must give a valid id that is not pending (else the request is refused). */
  newId?: () => string | number;
  /** An allow-list of request methods with their schemas. Copied at construction. */
  methods?: ReadonlyMap<string, MethodSpec>;
  /** An allow-list of notifications with their schemas; an unknown name is ignored. Copied at construction. */
  notifications?: ReadonlyMap<string, NotificationSpec>;
  clock?: PeerClock;
  /** When set, a handler that has not settled after this long is answered -32603 `handler_timeout` and aborted. */
  handlerTimeoutMs?: number;
}

export interface PeerStats {
  /** Responses that matched no pending request (late, repeated, unknown, or an error with a null id). */
  droppedResponses: number;
  /** Messages and lines that were protocol errors, whether or not they were answered. */
  protocolErrors: number;
  /** Handlers still running (until they really end: an answered or aborted one counts too). */
  inflight: number;
  /** Requests of ours waiting for a response. */
  pending: number;
  /** Notifications of a name that is not known (forward compatibility) or is a name every object has. */
  ignoredNotifications: number;
  /** Exceptions of a notification handler, and of the peer's own bookkeeping. */
  internalErrors: number;
}

// ---------- ids and names ----------

const ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const METHOD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/** A request id this protocol accepts: a safe integer >= 0, or a short string of plain characters. */
export function isValidRequestId(v: unknown): v is RpcId {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0;
  return typeof v === 'string' && v.length >= 1 && v.length <= MAX_ID_LENGTH && ID_PATTERN.test(v);
}

/** A method name that may be dispatched: dotted identifiers, not too long, and not a name every object has. */
function isDispatchableName(m: string): boolean {
  return (
    m.length <= MAX_METHOD_NAME_CHARS &&
    METHOD_PATTERN.test(m) &&
    !(m in Object.prototype) &&
    m !== 'prototype'
  );
}

// ---------- small helpers ----------

type Obj = { readonly [k: string]: unknown };

function own(o: object, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, k);
}

function isObject(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function onlyKeys(o: Obj, allowed: readonly string[]): boolean {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) return false;
  return true;
}

function positiveInt(name: string, v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1)
    throw new RangeError(`${name} must be a positive integer`);
  return v;
}

function timerMs(name: string, v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_TIMER_MS)
    throw new RangeError(`${name} must be an integer from 1 to ${MAX_TIMER_MS}`);
  return v;
}

const REAL_CLOCK: PeerClock = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as number),
};

const REQUEST_KEYS = ['jsonrpc', 'id', 'method', 'params'] as const;
const NOTIFICATION_KEYS = ['jsonrpc', 'method', 'params'] as const;
const RESPONSE_KEYS = ['jsonrpc', 'id', 'result', 'error'] as const;
const ERROR_KEYS = ['code', 'message', 'data'] as const;

const KNOWN_CODES: ReadonlySet<number> = new Set<number>(Object.values(RPC_ERRORS));
/** Codes that say the other side broke the protocol, whoever finds it out (the peer or the application). */
const PROTOCOL_CODES: ReadonlySet<number> = new Set<number>([
  RPC_ERRORS.parse,
  RPC_ERRORS.invalidRequest,
  RPC_ERRORS.methodNotFound,
  RPC_ERRORS.invalidParams,
]);

/** Why a line was rejected, as the code and the `data.code` of the error that answers it. */
const LINE_REJECTIONS: ReadonlyMap<string, number> = new Map<string, number>([
  ['too_long', RPC_ERRORS.invalidRequest],
  ['too_deep', RPC_ERRORS.invalidRequest],
  ['invalid_utf8', RPC_ERRORS.parse],
  ['nul', RPC_ERRORS.parse],
  ['bom', RPC_ERRORS.parse],
  ['truncated', RPC_ERRORS.parse],
]);

/** The result is validated inside this wrapper, so its depth counts as it will on the wire (the envelope is level 1). */
const ANY_RESULT = s.object({ result: s.unknown() });

interface CompiledMethod {
  readonly params: Schema;
  readonly wrapped: Schema;
}

interface Running {
  readonly controller: AbortController;
  timer: unknown;
  /** An answer was given (or the peer closed): whatever the handler does now writes nothing. */
  done: boolean;
  /** Timed out before it settled: counted in #abandoned until it does. */
  abandoned?: boolean;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  timer: unknown;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
}

type Completion = { ok: true; value: unknown } | { ok: false; error: unknown };

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (
    (typeof v === 'object' || typeof v === 'function') &&
    v !== null &&
    typeof (v as { then?: unknown }).then === 'function'
  );
}

// ---------- the peer ----------

export class RpcPeer {
  readonly #write: RpcPeerOptions['write'];
  readonly #onRequest: RpcPeerOptions['onRequest'];
  readonly #onNotification: RpcPeerOptions['onNotification'];
  readonly #onFatal: RpcPeerOptions['onFatal'];
  readonly #maxInflight: number;
  readonly #maxPending: number;
  readonly #maxErrors: number;
  readonly #maxStuck: number;
  readonly #clock: PeerClock;
  readonly #handlerTimeoutMs: number | undefined;
  readonly #makeId: () => string | number;
  readonly #methods: ReadonlyMap<string, CompiledMethod> | undefined;
  readonly #notifications: ReadonlyMap<string, Schema> | undefined;

  /** Requests the other side sent that have no answer yet. */
  readonly #inflight = new Map<RpcId, Running>();
  /** Requests we sent that have no response yet. */
  readonly #pending = new Map<RpcId, Pending>();
  /** Handlers that have not ended (an answered or aborted one counts until it settles). */
  #running = 0;
  /** Handlers that timed out and have not settled: they hold their slot and their params. */
  #abandoned = 0;
  #closed = false;
  #closeReason = '';
  #fatalDone = false;
  #consecutive = 0;
  #droppedResponses = 0;
  #protocolErrors = 0;
  #ignoredNotifications = 0;
  #internalErrors = 0;

  constructor(o: RpcPeerOptions) {
    this.#maxInflight = positiveInt('maxInflight', o.limits.maxInflight);
    this.#maxPending = positiveInt('maxPendingOutbound', o.limits.maxPendingOutbound);
    this.#maxErrors = positiveInt('maxConsecutiveErrors', o.limits.maxConsecutiveErrors);
    this.#maxStuck =
      o.limits.maxStuckHandlers === undefined
        ? Math.min(8, this.#maxInflight)
        : positiveInt('maxStuckHandlers', o.limits.maxStuckHandlers);
    if (o.role !== 'server' && o.role !== 'client')
      throw new TypeError('role must be "server" or "client"');
    this.#handlerTimeoutMs =
      o.handlerTimeoutMs === undefined
        ? undefined
        : timerMs('handlerTimeoutMs', o.handlerTimeoutMs);
    this.#write = o.write;
    this.#onRequest = o.onRequest;
    this.#onNotification = o.onNotification;
    this.#onFatal = o.onFatal;
    this.#clock = o.clock ?? REAL_CLOCK;
    this.#makeId = o.newId ?? RpcPeer.#defaultIds(o.role);
    if (o.methods !== undefined) {
      const m = new Map<string, CompiledMethod>();
      for (const [name, spec] of o.methods)
        m.set(name, {
          params: spec.params,
          wrapped: s.object({ result: spec.result ?? s.unknown() }),
        });
      this.#methods = m;
    }
    if (o.notifications !== undefined) {
      const n = new Map<string, Schema>();
      for (const [name, spec] of o.notifications) n.set(name, spec.params);
      this.#notifications = n;
    }
  }

  static #defaultIds(role: 'server' | 'client'): () => string | number {
    let seq = 0;
    if (role === 'client') return () => ++seq;
    const c = (globalThis as { crypto?: { getRandomValues?: unknown } }).crypto;
    if (typeof c?.getRandomValues !== 'function')
      throw new TypeError('a server peer needs crypto.getRandomValues, or a newId');
    return () => {
      const bytes = new Uint8Array(8);
      globalThis.crypto.getRandomValues(bytes);
      let hex = '';
      for (const b of bytes) hex += b.toString(16).padStart(2, '0');
      return `s:${hex}:${++seq}`;
    };
  }

  get stats(): PeerStats {
    return {
      droppedResponses: this.#droppedResponses,
      protocolErrors: this.#protocolErrors,
      inflight: this.#running,
      pending: this.#pending.size,
      ignoredNotifications: this.#ignoredNotifications,
      internalErrors: this.#internalErrors,
    };
  }

  // ---------- writing ----------

  /** One write. What the writer answers decides what else happens; a closed peer writes nothing. */
  #send(msg: object, droppable: boolean): SendResult | 'closed' {
    if (this.#closed) return 'closed';
    let r: unknown;
    try {
      r = this.#write(msg, droppable ? { droppable: true } : undefined);
    } catch {
      r = 'closed';
    }
    switch (r) {
      case 'written':
      case 'queued':
      case 'dropped':
      case 'too_large':
      case 'unserializable':
        return r;
      case 'overflow':
        this.#fatal('write_overflow');
        return 'overflow';
      default:
        // 'closed', or a value the writer never returns: either way nothing can be sent any more
        this.close('write_closed');
        return 'closed';
    }
  }

  static #errorBody(
    code: number,
    data?: unknown,
  ): { code: number; message: string; data?: RpcErrorData } {
    const message = RPC_ERROR_MESSAGES[code] ?? 'Unknown error';
    const clean = sanitiseErrorData(data);
    return clean === undefined ? { code, message } : { code, message, data: clean };
  }

  /** An error reply. An id that is null makes it droppable: it does not answer any request. */
  #replyError(id: RpcId | null, code: number, data?: unknown): SendResult | 'closed' {
    return this.#send({ jsonrpc: '2.0', id, error: RpcPeer.#errorBody(code, data) }, id === null);
  }

  // ---------- counting ----------

  /** A protocol error happened (and was answered, if it could be): count it, and end the connection at the limit. */
  #protocolError(): void {
    this.#protocolErrors++;
    if (this.#closed) return;
    this.#consecutive++;
    if (this.#consecutive >= this.#maxErrors) this.#fatal('too_many_protocol_errors');
  }

  #healthy(): void {
    this.#consecutive = 0;
  }

  #fatal(reason: PeerFatalReason): void {
    if (this.#fatalDone) return;
    this.#fatalDone = true;
    this.close(reason);
    try {
      this.#onFatal(reason);
    } catch {
      // the connection is closed whatever the callback does
    }
  }

  /** Answers (when `id` says there is something to answer) and counts. */
  #refuse(id: RpcId | null, code: number, dataCode: string, issues?: Issue[]): void {
    this.#replyError(
      id,
      code,
      issues === undefined ? { code: dataCode } : { code: dataCode, issues },
    );
    this.#protocolError();
  }

  /** The id an error may carry: the request's own, unless that id belongs to a request in flight. */
  #replyId(id: unknown): RpcId | null {
    return isValidRequestId(id) && !this.#inflight.has(id) ? id : null;
  }

  // ---------- receiving ----------

  /** One event from the line splitter. Never throws; a closed peer ignores it. */
  receive(event: LineEvent): void {
    if (this.#closed) return;
    try {
      this.#receive(event);
    } catch {
      this.#internalErrors++;
    }
  }

  #receive(event: LineEvent): void {
    if (typeof event !== 'object' || event === null) return;
    if (event.kind === 'rejected') {
      const code = LINE_REJECTIONS.get(event.reason);
      if (code !== undefined) this.#refuse(null, code, event.reason);
      return;
    }
    if (event.kind !== 'line' || typeof event.text !== 'string') return;

    const parsed = parseFrameText(event.text);
    if (!parsed.ok) return this.#refuse(null, RPC_ERRORS.parse, 'parse_error');
    // from here on only `copy` is used: plain data, read once, whatever JSON.parse returned
    const checked = validate(s.unknown(), parsed.value);
    if (!checked.ok) return this.#refuse(null, RPC_ERRORS.invalidRequest, 'invalid_request');
    const msg: unknown = checked.value;
    if (Array.isArray(msg))
      return this.#refuse(null, RPC_ERRORS.invalidRequest, 'batch_unsupported');
    if (!isObject(msg)) return this.#refuse(null, RPC_ERRORS.invalidRequest, 'invalid_request');

    if (own(msg, 'method')) {
      if (own(msg, 'id')) this.#onIncomingRequest(msg);
      else this.#onIncomingNotification(msg);
    } else if (own(msg, 'result') || own(msg, 'error') || own(msg, 'id')) {
      this.#onIncomingResponse(msg);
    } else {
      this.#refuse(null, RPC_ERRORS.invalidRequest, 'invalid_request');
    }
  }

  // ---------- incoming requests ----------

  #onIncomingRequest(msg: Obj): void {
    const rawId = msg['id'];
    if (!isValidRequestId(rawId))
      return this.#refuse(null, RPC_ERRORS.invalidRequest, 'invalid_id');
    const id = rawId;
    const method = msg['method'];
    if (msg['jsonrpc'] !== '2.0' || typeof method !== 'string' || !onlyKeys(msg, REQUEST_KEYS))
      return this.#refuse(this.#replyId(id), RPC_ERRORS.invalidRequest, 'invalid_request');
    if (this.#inflight.has(id))
      return this.#refuse(null, RPC_ERRORS.invalidRequest, 'duplicate_id');
    if (this.#running >= this.#maxInflight)
      return this.#refuse(id, RPC_ERRORS.overloaded, 'overloaded');

    let spec: CompiledMethod | undefined;
    if (
      !isDispatchableName(method) ||
      (this.#methods !== undefined && (spec = this.#methods.get(method)) === undefined)
    )
      return this.#refuse(id, RPC_ERRORS.methodNotFound, 'method_not_found');

    let params: unknown = own(msg, 'params') ? msg['params'] : {};
    if (!isObject(params))
      return this.#refuse(id, RPC_ERRORS.invalidParams, 'invalid_params', [
        { path: '', code: 'type' },
      ]);
    if (spec !== undefined) {
      const v = validate(spec.params, params);
      if (!v.ok) return this.#refuse(id, RPC_ERRORS.invalidParams, 'invalid_params', v.issues);
      params = v.value;
    }

    const run: Running = { controller: new AbortController(), timer: undefined, done: false };
    this.#inflight.set(id, run);
    this.#running++;
    if (this.#handlerTimeoutMs !== undefined)
      run.timer = this.#clock.setTimeout(
        () => this.#handlerTimedOut(id, run),
        this.#handlerTimeoutMs,
      );
    let p: Promise<unknown>;
    try {
      p = Promise.resolve(this.#onRequest(method, params, { id, signal: run.controller.signal }));
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then(
      (value) => this.#completed(id, run, spec, { ok: true, value }),
      (error: unknown) => this.#completed(id, run, spec, { ok: false, error }),
    );
  }

  #handlerTimedOut(id: RpcId, run: Running): void {
    run.timer = undefined;
    if (run.done || this.#closed) return;
    run.done = true;
    if (this.#inflight.get(id) === run) this.#inflight.delete(id);
    run.controller.abort(new RpcTimeoutError(this.#handlerTimeoutMs ?? 0));
    this.#replyError(id, RPC_ERRORS.internal, { code: 'handler_timeout' });
    // a handler that never settles keeps its slot and its params for good: past the cap the connection is ended
    run.abandoned = true;
    if (++this.#abandoned >= this.#maxStuck) this.#fatal('handlers_stuck');
  }

  /** The handler ended: free its slot, and answer unless it was answered (timed out) or the peer closed. */
  #completed(id: RpcId, run: Running, spec: CompiledMethod | undefined, c: Completion): void {
    this.#running--;
    if (run.abandoned === true) this.#abandoned--;
    if (run.timer !== undefined) {
      this.#clock.clearTimeout(run.timer);
      run.timer = undefined;
    }
    if (run.done) return;
    run.done = true;
    if (this.#inflight.get(id) === run) this.#inflight.delete(id);
    if (this.#closed) return;
    try {
      this.#answer(id, spec, c);
    } catch {
      this.#internalErrors++;
    }
  }

  #answer(id: RpcId, spec: CompiledMethod | undefined, c: Completion): void {
    let code: number | undefined;
    let sent: SendResult | 'closed';
    if (c.ok) {
      const v = validate(spec?.wrapped ?? ANY_RESULT, { result: c.value });
      if (v.ok) {
        const result = (v.value as { result: unknown }).result;
        sent = this.#send({ jsonrpc: '2.0', id, result }, false);
        if (sent === 'too_large' || sent === 'unserializable') {
          this.#replyError(id, RPC_ERRORS.internal, {
            code: sent === 'too_large' ? 'response_too_large' : 'response_unserializable',
          });
        }
        this.#healthy();
        return;
      }
      this.#replyError(id, RPC_ERRORS.internal, { code: 'invalid_result' });
      this.#healthy();
      return;
    }
    let data: unknown;
    const e = c.error;
    if (e instanceof RpcError && KNOWN_CODES.has(e.code)) {
      code = e.code;
      data = e.data;
    } else {
      code = RPC_ERRORS.internal;
      data = { code: 'internal' };
    }
    this.#replyError(id, code, data);
    if (PROTOCOL_CODES.has(code)) this.#protocolError();
    else this.#healthy();
  }

  // ---------- incoming notifications ----------

  #onIncomingNotification(msg: Obj): void {
    const method = msg['method'];
    // not a notification at all: nothing says what it is, and a null id is all an error could carry
    if (typeof method !== 'string')
      return this.#refuse(null, RPC_ERRORS.invalidRequest, 'invalid_request');
    // a notification is never answered; a bad one is only counted
    if (
      msg['jsonrpc'] !== '2.0' ||
      !onlyKeys(msg, NOTIFICATION_KEYS) ||
      !isDispatchableSyntax(method)
    )
      return this.#protocolError();
    if (!isDispatchableName(method)) {
      this.#ignoredNotifications++;
      return;
    }
    let params: unknown = own(msg, 'params') ? msg['params'] : {};
    if (!isObject(params)) return this.#protocolError();
    if (this.#notifications !== undefined) {
      const schema = this.#notifications.get(method);
      if (schema === undefined) {
        this.#ignoredNotifications++;
        return;
      }
      const v = validate(schema, params);
      if (!v.ok) return this.#protocolError();
      params = v.value;
    }
    this.#healthy();
    try {
      const r: unknown = this.#onNotification(method, params);
      if (isThenable(r)) r.then(undefined, () => void this.#internalErrors++);
    } catch {
      this.#internalErrors++;
    }
  }

  // ---------- incoming responses ----------

  #onIncomingResponse(msg: Obj): void {
    const hasResult = own(msg, 'result');
    const hasError = own(msg, 'error');
    const id = own(msg, 'id') ? msg['id'] : undefined;
    const errorShape = hasError ? msg['error'] : undefined;
    const errorOk =
      !hasError ||
      (isObject(errorShape) &&
        onlyKeys(errorShape, ERROR_KEYS) &&
        typeof errorShape['code'] === 'number' &&
        Number.isSafeInteger(errorShape['code']) &&
        typeof errorShape['message'] === 'string');
    const idOk = isValidRequestId(id) || (id === null && hasError);
    // a response is never answered, so a bad one is only counted: the request it may belong to keeps waiting
    if (
      msg['jsonrpc'] !== '2.0' ||
      !onlyKeys(msg, RESPONSE_KEYS) ||
      hasResult === hasError ||
      !errorOk ||
      !idOk
    )
      return this.#protocolError();
    if (id === null || !isValidRequestId(id)) {
      this.#droppedResponses++;
      return;
    }
    const p = this.#pending.get(id);
    if (p === undefined) {
      this.#droppedResponses++;
      return;
    }
    this.#release(id, p);
    this.#healthy();
    if (hasResult) p.resolve(msg['result']);
    else {
      const e = errorShape as Obj;
      // the peer's text is not ours to keep: of its `data` only a well-formed `code` survives
      const d = e['data'];
      const dataCode = isObject(d) && typeof d['code'] === 'string' ? d['code'] : undefined;
      p.reject(
        new RpcError(e['code'] as number, dataCode === undefined ? undefined : { code: dataCode }),
      );
    }
  }

  // ---------- outgoing ----------

  /** Takes the request out of the table and releases its timer and abort listener. */
  #release(id: RpcId, p: Pending): void {
    this.#pending.delete(id);
    if (p.timer !== undefined) this.#clock.clearTimeout(p.timer);
    p.timer = undefined;
    if (p.signal !== undefined && p.onAbort !== undefined)
      p.signal.removeEventListener('abort', p.onAbort);
    p.onAbort = undefined;
  }

  /**
   * Sends a request and waits for its response. Rejects with RpcError (the peer's error, or `overloaded` when too many
   * requests wait), RpcTimeoutError, the abort reason, RpcClosedError (the peer closed first), or RangeError (bad timeout).
   */
  request<T = unknown>(
    method: string,
    params: unknown,
    o?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (this.#closed) return Promise.reject(new RpcClosedError(this.#closeReason));
    let timeoutMs: number;
    try {
      timeoutMs =
        o?.timeoutMs === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : timerMs('timeoutMs', o.timeoutMs);
    } catch (e) {
      return Promise.reject(e);
    }
    const signal = o?.signal;
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    if (this.#pending.size >= this.#maxPending)
      return Promise.reject(new RpcError(RPC_ERRORS.overloaded, { code: 'too_many_pending' }));
    let id: unknown;
    try {
      id = this.#makeId();
    } catch {
      id = undefined;
    }
    if (!isValidRequestId(id) || this.#pending.has(id))
      return Promise.reject(new RpcError(RPC_ERRORS.internal, { code: 'bad_request_id' }));
    const rid: RpcId = id;

    return new Promise<T>((resolve, reject) => {
      const p: Pending = {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer: undefined,
        signal,
        onAbort: undefined,
      };
      // registered before anything is written: a response that arrives while `write` still runs finds it
      this.#pending.set(rid, p);
      p.timer = this.#clock.setTimeout(() => {
        if (this.#pending.get(rid) !== p) return;
        this.#release(rid, p);
        reject(new RpcTimeoutError(timeoutMs));
      }, timeoutMs);
      if (signal !== undefined) {
        const onAbort = (): void => {
          if (this.#pending.get(rid) !== p) return;
          this.#release(rid, p);
          reject(signal.reason);
        };
        p.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const frame: Record<string, unknown> = { jsonrpc: '2.0', id: rid, method };
      if (params !== undefined) frame['params'] = params;
      const sent = this.#send(frame, false);
      if (sent === 'too_large' || sent === 'unserializable') {
        if (this.#pending.get(rid) === p) {
          this.#release(rid, p);
          reject(
            new RpcError(RPC_ERRORS.internal, {
              code: sent === 'too_large' ? 'request_too_large' : 'request_unserializable',
            }),
          );
        }
      }
    });
  }

  /** Sends a notification. A closed peer writes nothing; whatever the writer says, this never throws. */
  notify(method: string, params: unknown, o?: { droppable?: boolean }): void {
    if (this.#closed) return;
    const frame: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) frame['params'] = params;
    this.#send(frame, o?.droppable === true);
  }

  // ---------- closing ----------

  /**
   * Ends the peer: pending requests reject with RpcClosedError(reason), running handlers are aborted, timers and
   * listeners are released. Idempotent; the first reason is kept; nothing is read or written afterwards.
   */
  close(reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#closeReason = reason;
    const waiting = [...this.#pending];
    this.#pending.clear();
    for (const [, p] of waiting) {
      if (p.timer !== undefined) this.#clock.clearTimeout(p.timer);
      p.timer = undefined;
      if (p.signal !== undefined && p.onAbort !== undefined)
        p.signal.removeEventListener('abort', p.onAbort);
      p.onAbort = undefined;
    }
    const running = [...this.#inflight.values()];
    this.#inflight.clear();
    for (const [, p] of waiting) p.reject(new RpcClosedError(reason));
    for (const run of running) {
      if (run.timer !== undefined) this.#clock.clearTimeout(run.timer);
      run.timer = undefined;
      run.done = true;
      run.controller.abort(new RpcClosedError(reason));
    }
  }
}

/** The name is well formed (its length and characters), whether or not it is one every object has. */
function isDispatchableSyntax(m: string): boolean {
  return m.length <= MAX_METHOD_NAME_CHARS && METHOD_PATTERN.test(m);
}
