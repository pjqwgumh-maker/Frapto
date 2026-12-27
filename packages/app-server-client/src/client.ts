// SPDX-License-Identifier: Apache-2.0
// The typed client of `frapto app-server`. It sits on a `Transport` (bytes) and speaks the protocol of
// @frapto/app-server-protocol: the LineSplitter / FrameWriter / RpcPeer of that package do the framing and the JSON-RPC,
// the method and notification tables of that package are the ONE definition of every message. The server is an
// untrusted process, so:
//   - every answer is checked against the schema of its method before the caller gets it (a failure is a typed error
//     with a code and a schema path; no value of the answer is handed on);
//   - every notification is checked before it is delivered; one that does not match is dropped and reported once to
//     `onProtocolError`; an unknown name, and unknown keys of a known one, are ignored (that is how v1 grows);
//   - `seq` is tracked per session: a gap is reported (the notification is still delivered), a repeat or a step back is
//     reported and dropped;
//   - an approval is never answered by the client on its own: there is NO default, `onApprovalRequest` is required, and a
//     handler that throws, rejects, answers something that is not one of the three words, is missing, or does not answer
//     in the server's `timeoutMs` means "reject" (a decision is a word, never a boolean that could default to yes);
//   - memory is bounded: the events of a turn wait in a buffer of at most `maxBufferedEvents` / `maxBufferedBytes`; past
//     it the turn FAILS with `client_overflow` and the server is asked to interrupt it; requests, approvals, sessions and
//     the notifications of a session that is not known yet are all capped;
//   - nothing the server sent ever enters an error, and there is no logging in this package at all: an error carries a
//     code (a closed list), a schema path and, for a server's error answer, its numeric code and `data.code`.
// No `node:` module, no Node global, no real timer but through an injectable clock: this file runs in a browser.
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  FrameWriter,
  LineSplitter,
  MAX_CONSECUTIVE_PROTOCOL_ERRORS,
  MAX_INFLIGHT_REQUESTS,
  MAX_JSON_DEPTH,
  MAX_LINE_BYTES_IN,
  MAX_LINE_BYTES_OUT,
  MAX_PENDING_SERVER_REQUESTS,
  MAX_TIMER_MS,
  MAX_QUEUE_BYTES,
  MAX_SESSIONS,
  METHODS,
  NOTIFICATIONS,
  PROTOCOL_VERSION,
  RPC_ERRORS,
  RpcClosedError,
  RpcError,
  RpcPeer,
  RpcTimeoutError,
  SESSION_ID_PATTERN,
  clientMethodSpecs,
  isSendTextWithinLimit,
  utf8ByteLength,
  validate,
  type MethodName,
  type MethodParams,
  type MethodResult,
  type NotificationName,
  type NotificationParams,
  type PeerClock,
} from '@frapto/app-server-protocol';
import { AppServerClientError } from './errors';
import type { Transport } from './transport';

export { AppServerClientError, type ClientErrorCode } from './errors';

// ---------- the public types ----------

export type ApprovalRequest = MethodParams<'approval.request'>;
export type ApprovalDecision = MethodResult<'approval.request'>['decision'];
export type ServerInfo = MethodResult<'initialize'>['serverInfo'];
export type ServerCapabilities = MethodResult<'initialize'>['capabilities'];
export type ServerLimits = MethodResult<'initialize'>['limits'];
export type StartSessionParams = MethodParams<'session.start'>;
export type ResumeSessionParams = MethodParams<'session.resume'>;
export type SessionInfo = MethodResult<'session.start'>;
export type TranscriptItem = MethodResult<'session.resume'>['transcript'][number];
/** What the shell sandbox of a session is, as its own self-test found it (absent: the server is older than this field). */
export type SandboxState = NonNullable<MethodResult<'session.start'>['sandbox']>;
/** One MCP server of a session: name and state only. */
export type McpServerState = NonNullable<MethodResult<'session.start'>['mcp']>[number];
export type TurnCompleted = NotificationParams<'turn.completed'>;
export type UndoParams = Omit<MethodParams<'session.undo'>, 'sessionId'>;
export type CompactParams = Omit<MethodParams<'session.compact'>, 'sessionId'>;
export type ApprovalMode = MethodParams<'session.setApproval'>['mode'];

/** A notification of a session, as the server sent it (checked): its name and its params (which hold `seq` and `turn`). */
export type SessionEvent = {
  [N in NotificationName]: { readonly method: N; readonly params: NotificationParams<N> };
}[NotificationName];
export type CompactionEvent = Extract<
  SessionEvent,
  { method: 'compaction.started' | 'compaction.completed' | 'compaction.failed' }
>;

/** Something the client noticed about the server that is not an answer to a request. Words and numbers only. */
export type ProtocolError =
  | { code: 'invalid_notification'; method: NotificationName; sessionId?: string; path: string }
  | { code: 'seq_gap'; sessionId: string; expected: number; got: number }
  | { code: 'unexpected_notification'; method: NotificationName; sessionId: string }
  | { code: 'invalid_response'; method: MethodName; path: string }
  | { code: 'seq_regress'; sessionId: string; expected: number; got: number }
  /** A server request (an approval) for a session or turn the client does not have open: answered "reject", nobody asked. */
  | { code: 'unexpected_request'; method: 'approval.request'; sessionId: string }
  /** A line of the server that is not a valid frame (not JSON, too long, not UTF-8 ...): the stdout of the server is not clean. */
  | { code: 'invalid_frame' };

export interface ClientOptions {
  clientInfo: { name: string; version: string };
  /**
   * REQUIRED, and there is no default. Decides one approval; `signal` aborts when the server cancels it (it was
   * interrupted, timed out, the session closed ...), after which the answer no longer matters. A throw, a rejection,
   * anything but one of the three words, or no answer within the request's `timeoutMs` is "reject".
   */
  onApprovalRequest: (req: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalDecision>;
  /** Called (at most 100 times) for what the client dropped or refused; see `ProtocolError`. Must not throw. */
  onProtocolError?: (e: ProtocolError) => void;
  /**
   * How long EVERY request waits for its answer. Without it each method has its own default: 30 s
   * (DEFAULT_REQUEST_TIMEOUT_MS), 60 s for `session.undo`, COMPACT_REQUEST_TIMEOUT_MS for `session.compact`.
   * A timeout here does not stop the work on the server.
   */
  requestTimeoutMs?: number;
  /**
   * A turn in which the server says nothing (no notification, no question) for this long fails with `timeout`, the server
   * is asked to interrupt it and the session can send again. Not counted while an approval waits. Default 15 minutes.
   */
  turnIdleTimeoutMs?: number;
  /** Events of one turn that may wait unread. Default 10,000. */
  maxBufferedEvents?: number;
  /** An estimate (characters of JSON) of what may wait unread in one turn. Default 16 MiB. */
  maxBufferedBytes?: number;
  /** The timers the client uses; tests pass a clock that moves by hand. Default: the real one (unref'd where it can be). */
  clock?: PeerClock;
}

export interface CallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ClientStats {
  pendingRequests: number;
  sessions: number;
  approvals: number;
  bufferedEvents: number;
  bufferedBytes: number;
  /** Everything reported to `onProtocolError`, and what was counted after its cap. */
  protocolErrors: number;
  /** Sessions the client follows or has heard of (bounded). */
  trackers: number;
  /** Notifications waiting for a session the host has not been given yet (bounded). */
  earlyEvents: number;
  /** Closed session ids remembered so that their late notifications are ignored (bounded). */
  retired: number;
}

export interface Turn {
  /** The turn number once the server told it (the answer of `session.send`, or the first event). */
  readonly number: number | undefined;
  /** Every notification of the turn, in order, up to and including `turn.completed`. Iterable once. */
  readonly events: AsyncIterable<SessionEvent>;
  /** `turn.completed`'s params; rejects when the turn could not be run or followed (a typed AppServerClientError). */
  readonly completed: Promise<TurnCompleted>;
  interrupt(): Promise<void>;
}

export interface SessionEventMap {
  warning: NotificationParams<'session.warning'>;
  /** The MCP servers changed state: the whole list (also readable as `session.mcp`). */
  mcp: NotificationParams<'mcp.status'>;
  closed: { reason: NotificationParams<'session.closed'>['reason'] };
  compaction: CompactionEvent;
}

export interface Session {
  readonly id: string;
  readonly info: SessionInfo;
  readonly isClosed: boolean;
  /**
   * The MCP servers as last heard: the answer of `session.start`, then every `mcp.status`. Undefined when the server does
   * not report them (an older server). They start in the background, so the first list is usually all `starting`.
   */
  readonly mcp: readonly McpServerState[] | undefined;
  send(text: string): Turn;
  interrupt(o?: CallOptions): Promise<boolean>;
  undo(p?: UndoParams, o?: CallOptions): Promise<MethodResult<'session.undo'>>;
  compact(p?: CompactParams, o?: CallOptions): Promise<MethodResult<'session.compact'>>;
  setApproval(
    mode: ApprovalMode,
    confirmFullAuto?: boolean,
    o?: CallOptions,
  ): Promise<MethodResult<'session.setApproval'>>;
  setRoute(route: string, o?: CallOptions): Promise<MethodResult<'session.setRoute'>>;
  close(o?: CallOptions): Promise<void>;
  /** Returns the function that removes the listener. A listener that throws is ignored. */
  on<K extends keyof SessionEventMap>(event: K, cb: (v: SessionEventMap[K]) => void): () => void;
}
export interface ResumedSession extends Session {
  readonly transcript: MethodResult<'session.resume'>['transcript'];
}

// ---------- limits of the client itself ----------

/**
 * `session.compact` may run the summariser (120 s by default in agent-core) and the server cuts a handler after
 * SERVER_HANDLER_TIMEOUT_MS (150 s, apps/cli): the client waits a little longer than the server does, so the server's own
 * answer (not a local timeout) is what the host sees.
 */
export const COMPACT_REQUEST_TIMEOUT_MS = 180_000;
export const UNDO_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_TURN_IDLE_TIMEOUT_MS = 900_000;
const DEFAULT_MAX_BUFFERED_EVENTS = 10_000;
const DEFAULT_MAX_BUFFERED_BYTES = 16_777_216;
/** Protocol errors handed to the callback; after it they are only counted. */
const MAX_REPORTED = 100;
/** Notifications of a session the host has not been given yet (the answer and its first notifications share a chunk). */
const MAX_EARLY_EVENTS = 256;
/** Sessions that are known only from notifications (not yet, or never, given to the host). */
const MAX_UNCLAIMED_SESSIONS = MAX_SESSIONS * 2;
/** Closed session ids remembered, so that a late notification of one is ignored. */
const MAX_RETIRED = 256;
/** Warnings kept for a listener that has not come yet. */
const MAX_WARNING_BACKLOG = 16;
/** Server requests being handled at once (approvals wait for a person; MAX_PENDING_SERVER_REQUESTS of them are asked). */
const MAX_INFLIGHT_SERVER_REQUESTS = MAX_PENDING_SERVER_REQUESTS * 2;

function defaultTimeoutOf(name: MethodName): number {
  if (name === 'session.compact') return COMPACT_REQUEST_TIMEOUT_MS;
  if (name === 'session.undo') return UNDO_REQUEST_TIMEOUT_MS;
  return DEFAULT_REQUEST_TIMEOUT_MS;
}
const DECISIONS: ReadonlySet<unknown> = new Set(['approve', 'reject', 'approve_always']);

const REAL_CLOCK: PeerClock = {
  setTimeout(cb, ms) {
    const h: unknown = globalThis.setTimeout(cb, ms);
    // a timer must not keep a host process alive on its own (the pipe to the server does that)
    const unref = (h as { unref?: () => void } | null)?.unref;
    if (typeof unref === 'function') unref.call(h);
    return h;
  },
  clearTimeout(h) {
    globalThis.clearTimeout(h as number);
  },
};

// ---------- small helpers ----------

type Obj = { readonly [k: string]: unknown };
const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function positive(name: string, v: unknown, max: number): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > max)
    throw new AppServerClientError('invalid_argument', { path: `/${name}` });
  return v;
}

/** A rough size of an event, in characters of its JSON; what the buffer bound counts. */
function sizeOf(params: unknown): number {
  try {
    return JSON.stringify(params).length;
  } catch {
    return 1_024;
  }
}

function safeCall(cb: () => void): void {
  try {
    cb();
  } catch {
    // a callback of the host that throws must not break the client
  }
}

/** The own `sessionId` and `seq` of a notification's params, when they are well-formed (else undefined). */
function idsOf(params: unknown): { sessionId: string; seq: number | undefined } | undefined {
  if (!isObject(params)) return undefined;
  const id = params['sessionId'];
  if (typeof id !== 'string' || !SESSION_ID_PATTERN.test(id)) return undefined;
  const seq = params['seq'];
  return {
    sessionId: id,
    seq: typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 1 ? seq : undefined,
  };
}

interface Host {
  call<N extends MethodName>(
    name: N,
    params: MethodParams<N>,
    o?: CallOptions,
  ): Promise<MethodResult<N>>;
  prepare<N extends MethodName>(name: N, params: unknown): MethodParams<N>;
  report(e: ProtocolError): void;
  cancelApprovals(sessionId: string): void;
  retire(session: SessionImpl): void;
  account(events: number, bytes: number): void;
  hasApprovals(sessionId: string): boolean;
  readonly clock: PeerClock;
  readonly idleMs: number;
  readonly maxEvents: number;
  readonly maxBytes: number;
}

// ---------- a turn ----------

type Waiter = { resolve: (r: IteratorResult<SessionEvent>) => void; reject: (e: unknown) => void };

class TurnImpl implements Turn {
  number: number | undefined;
  /** The server's last word on the turn (`turn.completed`, or the request failed): a new send may start. */
  serverDone = false;
  readonly completed: Promise<TurnCompleted>;
  readonly #host: Host;
  readonly #session: SessionImpl;
  #resolve!: (v: TurnCompleted) => void;
  #reject!: (e: unknown) => void;
  #settled = false;
  #queue: SessionEvent[] = [];
  #sizes: number[] = [];
  #head = 0;
  #bytes = 0;
  #waiter: Waiter | undefined;
  #error: unknown;
  #finished = false;
  #consumerGone = false;
  #iterated = false;
  /** `events` was asked for: from then on the buffer is a promise to the reader and overflowing it fails the turn. */
  #attached = false;
  /** Events that were not kept because nobody had asked for `events` and the buffer was full. */
  #dropped = false;

  constructor(host: Host, session: SessionImpl) {
    this.#host = host;
    this.#session = session;
    this.completed = new Promise<TurnCompleted>((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    // a turn nobody awaits must not become an unhandled rejection
    this.completed.catch(() => undefined);
  }

  interrupt(): Promise<void> {
    return this.#session.interrupt().then(() => undefined);
  }

  get events(): AsyncIterable<SessionEvent> {
    this.#attached = true;
    return { [Symbol.asyncIterator]: () => this.#iterator() };
  }

  #iterator(): AsyncIterator<SessionEvent> {
    if (this.#iterated) throw new AppServerClientError('invalid_argument', { path: '/events' });
    this.#iterated = true;
    if (this.#dropped && !this.#finished) {
      // what was lost is told, after what was kept
      this.#finished = true;
      this.#error = new AppServerClientError('client_overflow');
    }
    return {
      next: () => this.#next(),
      return: () => {
        this.#consumerGone = true;
        this.#discard();
        this.#waiter?.resolve({ value: undefined, done: true });
        this.#waiter = undefined;
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }

  #next(): Promise<IteratorResult<SessionEvent>> {
    if (this.#head < this.#queue.length) {
      const ev = this.#queue[this.#head] as SessionEvent;
      this.#host.account(-1, -(this.#sizes[this.#head] as number));
      this.#bytes -= this.#sizes[this.#head] as number;
      this.#head++;
      if (this.#head === this.#queue.length) {
        this.#queue = [];
        this.#sizes = [];
        this.#head = 0;
      }
      return Promise.resolve({ value: ev, done: false });
    }
    if (this.#error !== undefined) {
      const e = this.#error;
      this.#error = undefined;
      return Promise.reject(e);
    }
    if (this.#finished) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => {
      this.#waiter = { resolve, reject };
    });
  }

  #discard(): void {
    this.#host.account(-(this.#queue.length - this.#head), -this.#bytes);
    this.#queue = [];
    this.#sizes = [];
    this.#head = 0;
    this.#bytes = 0;
  }

  /** The turn's own notifications. `terminal` (turn.completed) is let in whatever the buffer holds. */
  push(ev: SessionEvent, terminal = false): void {
    if (this.#finished || this.#consumerGone) return;
    if (this.#waiter !== undefined) {
      const w = this.#waiter;
      this.#waiter = undefined;
      w.resolve({ value: ev, done: false });
      return;
    }
    const size = sizeOf(ev.params);
    const queued = this.#queue.length - this.#head;
    if (
      !terminal &&
      (queued + 1 > this.#host.maxEvents || this.#bytes + size > this.#host.maxBytes)
    ) {
      if (!this.#attached) {
        // nobody reads the events (the host waits for `completed`): they are not worth stopping the turn for
        this.#dropped = true;
        return;
      }
      this.fail(new AppServerClientError('client_overflow'));
      this.#session.askInterrupt();
      return;
    }
    this.#queue.push(ev);
    this.#sizes.push(size);
    this.#bytes += size;
    this.#host.account(1, size);
  }

  /** `turn.completed` arrived: the end of the turn, successful or not as the server says. */
  complete(params: TurnCompleted): void {
    this.serverDone = true;
    if (!this.#settled) {
      this.#settled = true;
      this.#resolve(params);
    }
    this.#end();
  }

  /** The turn cannot go on (an error answer, a closed session or connection, an overflow). Buffered events stay readable. */
  fail(e: AppServerClientError): void {
    if (!this.#settled) {
      this.#settled = true;
      this.#reject(e);
    }
    if (this.#finished) return;
    this.#finished = true;
    if (this.#waiter !== undefined) {
      const w = this.#waiter;
      this.#waiter = undefined;
      w.reject(e);
    } else this.#error = e;
  }

  /** The server will say nothing more about this turn. */
  abandon(e: AppServerClientError): void {
    this.serverDone = true;
    this.fail(e);
  }

  #end(): void {
    if (this.#finished) return;
    this.#finished = true;
    if (this.#waiter !== undefined) {
      const w = this.#waiter;
      this.#waiter = undefined;
      w.resolve({ value: undefined, done: true });
    }
  }

  /** The number the server gave: the same as the events' (or the turn fails). */
  setNumber(n: number): boolean {
    if (this.number !== undefined && this.number !== n) return false;
    this.number = n;
    return true;
  }
}

// ---------- a session ----------

class SessionImpl implements Session {
  readonly id: string;
  readonly info: SessionInfo;
  isClosed = false;
  active: TurnImpl | undefined;
  readonly #host: Host;
  readonly #listeners: { [K in keyof SessionEventMap]: Set<(v: SessionEventMap[K]) => void> } = {
    warning: new Set(),
    mcp: new Set(),
    closed: new Set(),
    compaction: new Set(),
  };
  mcp: readonly McpServerState[] | undefined;
  #closedFired = false;
  #idle: unknown;
  #closedReason: SessionEventMap['closed']['reason'] | undefined;
  /** Warnings that came before anybody listened (the first ones can arrive with the answer that made the session). */
  #warningBacklog: SessionEventMap['warning'][] = [];

  constructor(host: Host, info: SessionInfo) {
    this.#host = host;
    this.id = info.sessionId;
    this.info = info;
    this.mcp = info.mcp;
  }

  send(text: string): Turn {
    const turn = new TurnImpl(this.#host, this);
    if (this.isClosed) {
      turn.abandon(new AppServerClientError('session_closed'));
      return turn;
    }
    if (this.active !== undefined && !this.active.serverDone) {
      turn.abandon(new AppServerClientError('turn_in_progress'));
      return turn;
    }
    let params: MethodParams<'session.send'>;
    try {
      params = this.#host.prepare('session.send', { sessionId: this.id, text });
      // the schema counts characters; the server counts UTF-8 bytes
      if (!isSendTextWithinLimit(params.text))
        throw new AppServerClientError('invalid_argument', { path: '/text' });
    } catch (e) {
      turn.abandon(e as AppServerClientError);
      return turn;
    }
    this.active = turn;
    this.touchIdle();
    this.#host.call('session.send', params).then(
      (r) => {
        if (!turn.setNumber(r.turn)) {
          this.#host.report({ code: 'invalid_response', method: 'session.send', path: '/turn' });
          turn.fail(new AppServerClientError('invalid_response', { path: '/turn' }));
        }
      },
      (e: unknown) => {
        turn.abandon(e as AppServerClientError);
        if (this.active === turn) this.endTurn();
      },
    );
    return turn;
  }

  async interrupt(o?: CallOptions): Promise<boolean> {
    this.#assertOpen();
    // whoever is being asked is told "no" at once: the turn is being stopped
    this.#host.cancelApprovals(this.id);
    return (await this.#host.call('session.interrupt', { sessionId: this.id }, o)).interrupted;
  }

  /** The turn is over (completed, failed or abandoned): no turn runs, no watchdog waits. */
  endTurn(): void {
    this.active = undefined;
    if (this.#idle !== undefined) this.#host.clock.clearTimeout(this.#idle);
    this.#idle = undefined;
  }

  /** The server did something for the running turn (or was asked a question of it): the idle deadline moves. */
  touchIdle(): void {
    if (this.#idle !== undefined) this.#host.clock.clearTimeout(this.#idle);
    this.#idle = undefined;
    if (this.active === undefined || this.active.serverDone || this.isClosed) return;
    this.#idle = this.#host.clock.setTimeout(() => {
      this.#idle = undefined;
      // someone is being asked: the silence is the person's, not the server's
      if (this.#host.hasApprovals(this.id)) return this.touchIdle();
      const turn = this.active;
      if (turn === undefined) return;
      turn.abandon(new AppServerClientError('timeout'));
      this.endTurn();
      this.askInterrupt();
    }, this.#host.idleMs);
  }

  /** Overflow: tell the server to stop the turn. The answer does not matter. */
  askInterrupt(): void {
    this.#host.cancelApprovals(this.id);
    this.#host.call('session.interrupt', { sessionId: this.id }).then(
      () => undefined,
      () => undefined,
    );
  }

  undo(p: UndoParams = {}, o?: CallOptions): Promise<MethodResult<'session.undo'>> {
    return this.#guarded(() => this.#host.call('session.undo', { ...p, sessionId: this.id }, o));
  }
  compact(p: CompactParams = {}, o?: CallOptions): Promise<MethodResult<'session.compact'>> {
    return this.#guarded(() => this.#host.call('session.compact', { ...p, sessionId: this.id }, o));
  }
  setApproval(
    mode: ApprovalMode,
    confirmFullAuto?: boolean,
    o?: CallOptions,
  ): Promise<MethodResult<'session.setApproval'>> {
    return this.#guarded(() =>
      this.#host.call(
        'session.setApproval',
        { sessionId: this.id, mode, ...(confirmFullAuto !== undefined ? { confirmFullAuto } : {}) },
        o,
      ),
    );
  }
  setRoute(route: string, o?: CallOptions): Promise<MethodResult<'session.setRoute'>> {
    return this.#guarded(() =>
      this.#host.call('session.setRoute', { sessionId: this.id, route }, o),
    );
  }

  async close(o?: CallOptions): Promise<void> {
    if (this.isClosed) return;
    try {
      await this.#host.call('session.close', { sessionId: this.id }, o);
    } catch (e) {
      const rpc = e instanceof AppServerClientError && e.code === 'rpc' ? e.rpcCode : undefined;
      if (rpc !== RPC_ERRORS.unknownSession && rpc !== RPC_ERRORS.sessionClosed) throw e;
    }
    this.terminate('closed', new AppServerClientError('session_closed'));
    this.#host.retire(this);
  }

  on<K extends keyof SessionEventMap>(event: K, cb: (v: SessionEventMap[K]) => void): () => void {
    const set = this.#listeners[event] as Set<(v: SessionEventMap[K]) => void>;
    set.add(cb);
    // a warning and the end of a session are states, not moments: a listener that comes late is told what it missed
    if (event === 'warning' && set.size === 1) {
      const missed = this.#warningBacklog;
      this.#warningBacklog = [];
      for (const w of missed) safeCall(() => cb(w as SessionEventMap[K]));
    } else if (event === 'closed' && this.#closedReason !== undefined) {
      const reason = this.#closedReason;
      safeCall(() => cb({ reason } as SessionEventMap[K]));
    }
    return () => void set.delete(cb);
  }

  emit<K extends keyof SessionEventMap>(event: K, v: SessionEventMap[K]): void {
    if (event === 'warning' && this.#listeners.warning.size === 0) {
      if (this.#warningBacklog.length < MAX_WARNING_BACKLOG)
        this.#warningBacklog.push(v as SessionEventMap['warning']);
      return;
    }
    for (const cb of [...(this.#listeners[event] as Set<(v: SessionEventMap[K]) => void>)])
      safeCall(() => cb(v));
  }

  /** The session is over: the running turn fails with `why`, the host hears `closed` once, approvals are told "no". */
  terminate(reason: SessionEventMap['closed']['reason'], why: AppServerClientError): void {
    if (this.#closedFired) return;
    this.#closedFired = true;
    this.#closedReason = reason;
    this.isClosed = true;
    this.#host.cancelApprovals(this.id);
    this.active?.abandon(why);
    this.endTurn();
    this.emit('closed', { reason });
  }

  #assertOpen(): void {
    if (this.isClosed) throw new AppServerClientError('session_closed');
  }

  #guarded<T>(f: () => Promise<T>): Promise<T> {
    if (this.isClosed) return Promise.reject(new AppServerClientError('session_closed'));
    return f();
  }
}

class ResumedSessionImpl extends SessionImpl implements ResumedSession {
  readonly transcript: MethodResult<'session.resume'>['transcript'];
  constructor(host: Host, info: MethodResult<'session.resume'>) {
    super(host, info);
    this.transcript = info.transcript;
  }
}

// ---------- the client ----------

interface Tracker {
  /** The `seq` the next notification of the session must carry. */
  expected: number;
  session: SessionImpl | undefined;
  early: SessionEvent[];
}

interface ApprovalEntry {
  readonly sessionId: string;
  cancel(): void;
}

export class AppServerClient {
  readonly closed: Promise<{ reason: string; code?: number }>;
  #serverInfo!: ServerInfo;
  #capabilities!: ServerCapabilities;
  #serverLimits!: ServerLimits;

  readonly #transport: Transport;
  readonly #opts: ClientOptions;
  readonly #clock: PeerClock;
  readonly #requestTimeoutMs: number | undefined;
  readonly #peer: RpcPeer;
  readonly #writer: FrameWriter;
  readonly #splitter: LineSplitter;
  readonly #host: Host;
  readonly #sessions = new Map<string, SessionImpl>();
  readonly #trackers = new Map<string, Tracker>();
  readonly #retired = new Set<string>();
  readonly #approvals = new Map<string, ApprovalEntry>();
  #bufferedEvents = 0;
  #bufferedBytes = 0;
  #protocolErrors = 0;
  #ended = false;
  #ready = false;
  #resolveClosed!: (v: { reason: string; code?: number }) => void;

  private constructor(transport: Transport, o: ClientOptions) {
    this.#transport = transport;
    this.#opts = o;
    this.#clock = o.clock ?? REAL_CLOCK;
    this.#requestTimeoutMs =
      o.requestTimeoutMs === undefined
        ? undefined
        : positive('requestTimeoutMs', o.requestTimeoutMs, MAX_TIMER_MS);
    const maxEvents = positive(
      'maxBufferedEvents',
      o.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS,
      10_000_000,
    );
    const maxBytes = positive(
      'maxBufferedBytes',
      o.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES,
      2 ** 31 - 1,
    );
    this.closed = new Promise((resolve) => {
      this.#resolveClosed = resolve;
    });

    this.#host = {
      call: (name, params, co) => this.#call(name, params, co),
      prepare: (name, params) => this.#prepare(name, params),
      report: (e) => this.#report(e),
      cancelApprovals: (sessionId) => this.#cancelApprovalsOf(sessionId),
      retire: (s) => this.#retire(s),
      account: (events, bytes) => {
        this.#bufferedEvents += events;
        this.#bufferedBytes += bytes;
      },
      hasApprovals: (id) => [...this.#approvals.values()].some((a) => a.sessionId === id),
      clock: this.#clock,
      idleMs: positive(
        'turnIdleTimeoutMs',
        o.turnIdleTimeoutMs ?? DEFAULT_TURN_IDLE_TIMEOUT_MS,
        MAX_TIMER_MS,
      ),
      maxEvents,
      maxBytes,
    };

    this.#splitter = new LineSplitter({
      maxLineBytes: MAX_LINE_BYTES_OUT,
      maxDepth: MAX_JSON_DEPTH,
    });
    this.#writer = new FrameWriter({
      sink: transport,
      maxLineBytes: MAX_LINE_BYTES_IN,
      maxQueueBytes: MAX_QUEUE_BYTES,
      onOverflow: () => this.#end('write_overflow'),
      onError: () => this.#end('write_error'),
    });
    this.#peer = new RpcPeer({
      role: 'client',
      write: (msg, wo) => this.#writer.send(msg, wo),
      onRequest: (method, params) => this.#onServerRequest(method, params),
      // the notifications are checked here (not by the peer) so that a bad one can be reported
      onNotification: (method, params) => this.#onNotification(method, params),
      limits: {
        maxInflight: MAX_INFLIGHT_SERVER_REQUESTS,
        maxPendingOutbound: MAX_INFLIGHT_REQUESTS,
        maxConsecutiveErrors: MAX_CONSECUTIVE_PROTOCOL_ERRORS,
      },
      onFatal: (reason) => this.#end(reason),
      methods: clientMethodSpecs(),
      // an approval has its own timer (the request's timeoutMs); this one only bounds a handler that was lost
      handlerTimeoutMs: MAX_TIMER_MS,
      clock: this.#clock,
    });
    transport.onData((chunk) => this.#onData(chunk));
    transport.onClose((info) => {
      // what was read last is handled before the end
      if (!this.#ended) this.#feed(() => this.#splitter.end());
      this.#end(info.reason, info.code);
    });
  }

  /** Connects over `transport` and performs `initialize`. Any failure closes the transport. */
  static async connect(transport: Transport, o: ClientOptions): Promise<AppServerClient> {
    const client = new AppServerClient(transport, o);
    try {
      await client.#handshake(o.clientInfo);
    } catch (e) {
      client.#end('connect_failed');
      throw e;
    }
    return client;
  }

  get serverInfo(): ServerInfo {
    return this.#serverInfo;
  }
  get capabilities(): ServerCapabilities {
    return this.#capabilities;
  }
  get serverLimits(): ServerLimits {
    return this.#serverLimits;
  }

  /** Counts of what the client holds; they all return to 0 when the work is done (the leak tests read them). */
  get stats(): ClientStats {
    return {
      pendingRequests: this.#peer.stats.pending,
      sessions: this.#sessions.size,
      approvals: this.#approvals.size,
      bufferedEvents: this.#bufferedEvents,
      bufferedBytes: this.#bufferedBytes,
      protocolErrors: this.#protocolErrors,
      trackers: this.#trackers.size,
      earlyEvents: [...this.#trackers.values()].reduce((n, t) => n + t.early.length, 0),
      retired: this.#retired.size,
    };
  }

  // ---------- the operations ----------

  async startSession(p: StartSessionParams, o?: CallOptions): Promise<Session> {
    const r = await this.#call('session.start', p, o);
    return this.#adopt(new SessionImpl(this.#host, r), 'session.start');
  }

  async resumeSession(p: ResumeSessionParams, o?: CallOptions): Promise<ResumedSession> {
    const r = await this.#call('session.resume', p, o);
    return this.#adopt(new ResumedSessionImpl(this.#host, r), 'session.resume');
  }

  listSessions(
    p: MethodParams<'session.list'>,
    o?: CallOptions,
  ): Promise<MethodResult<'session.list'>> {
    return this.#call('session.list', p, o);
  }
  configGet(
    p: MethodParams<'config.get'> = {},
    o?: CallOptions,
  ): Promise<MethodResult<'config.get'>> {
    return this.#call('config.get', p, o);
  }
  trustGet(p: MethodParams<'trust.get'>, o?: CallOptions): Promise<MethodResult<'trust.get'>> {
    return this.#call('trust.get', p, o);
  }
  trustGrant(
    p: MethodParams<'trust.grant'>,
    o?: CallOptions,
  ): Promise<MethodResult<'trust.grant'>> {
    return this.#call('trust.grant', p, o);
  }

  /** Asks the server to end every session and exit, then closes the transport. Idempotent. */
  async shutdown(o?: CallOptions): Promise<void> {
    if (this.#ended) return;
    try {
      await this.#call('shutdown', {}, o);
    } catch (e) {
      // the server going away before it answered is what was asked for
      if (!(e instanceof AppServerClientError && e.code === 'closed')) {
        this.#end('shutdown');
        throw e;
      }
    }
    this.#end('shutdown');
  }

  /** Closes the transport now (the server sees end of input and shuts down). Idempotent. */
  close(): void {
    this.#end('client_close');
  }

  // ---------- requests ----------

  #prepare<N extends MethodName>(name: N, params: unknown): MethodParams<N> {
    const v = validate(METHODS[name].params, params);
    if (!v.ok)
      throw new AppServerClientError('invalid_argument', { path: v.issues[0]?.path ?? '' });
    return v.value as MethodParams<N>;
  }

  /** Writes the checked request and waits; every failure is an AppServerClientError. The answer is NOT checked here. */
  async #request(name: MethodName, params: unknown, o?: CallOptions): Promise<unknown> {
    try {
      return await this.#peer.request(name, params, {
        timeoutMs: o?.timeoutMs ?? this.#requestTimeoutMs ?? defaultTimeoutOf(name),
        ...(o?.signal !== undefined ? { signal: o.signal } : {}),
      });
    } catch (e) {
      throw this.#mapError(e, o?.signal);
    }
  }

  async #call<N extends MethodName>(
    name: N,
    params: MethodParams<N>,
    o?: CallOptions,
  ): Promise<MethodResult<N>> {
    const clean = this.#prepare(name, params);
    // the schema counts characters, the line limit counts bytes of the escaped JSON: refused here, nothing is written
    if (utf8ByteLength(JSON.stringify(clean)) + 256 > MAX_LINE_BYTES_IN)
      throw new AppServerClientError('invalid_argument', { path: '/text' });
    const raw = await this.#request(name, clean, o);
    const v = validate(METHODS[name].result, raw);
    if (!v.ok) {
      const path = v.issues[0]?.path ?? '';
      this.#report({ code: 'invalid_response', method: name, path });
      throw new AppServerClientError('invalid_response', { path });
    }
    return v.value as MethodResult<N>;
  }

  #mapError(e: unknown, signal: AbortSignal | undefined): AppServerClientError {
    if (e instanceof AppServerClientError) return e;
    if (e instanceof RpcError) {
      const detail = e.data?.code;
      return new AppServerClientError('rpc', {
        rpcCode: e.code,
        ...(typeof detail === 'string' ? { detail } : {}),
      });
    }
    if (e instanceof RpcTimeoutError) return new AppServerClientError('timeout');
    if (e instanceof RpcClosedError)
      return new AppServerClientError('closed', { reason: e.reason });
    if (signal?.aborted === true) return new AppServerClientError('aborted');
    if (e instanceof RangeError)
      return new AppServerClientError('invalid_argument', { path: '/timeoutMs' });
    return new AppServerClientError('closed', { reason: 'error' });
  }

  async #handshake(clientInfo: ClientOptions['clientInfo']): Promise<void> {
    const params = this.#prepare('initialize', { protocolVersion: PROTOCOL_VERSION, clientInfo });
    let raw: unknown;
    try {
      raw = await this.#request('initialize', params);
    } catch (e) {
      if (e instanceof AppServerClientError && e.rpcCode === RPC_ERRORS.unsupportedVersion)
        throw new AppServerClientError('version_mismatch');
      throw e;
    }
    if (
      isObject(raw) &&
      typeof raw['protocolVersion'] === 'number' &&
      raw['protocolVersion'] !== PROTOCOL_VERSION
    )
      throw new AppServerClientError('version_mismatch');
    const v = validate(METHODS['initialize'].result, raw);
    if (!v.ok) {
      const path = v.issues[0]?.path ?? '';
      this.#report({ code: 'invalid_response', method: 'initialize', path });
      throw new AppServerClientError('invalid_response', { path });
    }
    this.#serverInfo = v.value.serverInfo;
    this.#capabilities = v.value.capabilities;
    this.#serverLimits = v.value.limits;
    this.#ready = true;
  }

  // ---------- bytes in ----------

  #onData(chunk: unknown): void {
    if (this.#ended) return;
    this.#feed(() => this.#splitter.push(chunk as Uint8Array));
  }

  #feed(read: () => ReturnType<LineSplitter['push']>): void {
    let events: ReturnType<LineSplitter['push']>;
    try {
      events = read();
    } catch {
      // not bytes: the transport is broken
      this.#end('invalid_chunk');
      return;
    }
    for (const ev of events) {
      const before = this.#peer.stats.protocolErrors;
      this.#peer.receive(ev);
      // the stdout of the server is the protocol and nothing else: a line that is not a frame is reported (the peer counts it)
      if (this.#peer.stats.protocolErrors > before) this.#report({ code: 'invalid_frame' });
    }
  }

  // ---------- sessions and their notifications ----------

  #adopt<S extends SessionImpl>(session: S, method: 'session.start' | 'session.resume'): S {
    if (this.#sessions.has(session.id) || this.#ended) {
      const path = '/sessionId';
      if (!this.#ended) this.#report({ code: 'invalid_response', method, path });
      throw this.#ended
        ? new AppServerClientError('closed')
        : new AppServerClientError('invalid_response', { path });
    }
    this.#retired.delete(session.id);
    this.#sessions.set(session.id, session);
    let t = this.#trackers.get(session.id);
    if (t === undefined) {
      t = { expected: 1, session: undefined, early: [] };
      this.#trackers.set(session.id, t);
    }
    t.session = session;
    const early = t.early;
    t.early = [];
    for (const ev of early) this.#route(session, ev);
    return session;
  }

  #retire(session: SessionImpl): void {
    this.#sessions.delete(session.id);
    this.#trackers.delete(session.id);
    this.#retired.add(session.id);
    if (this.#retired.size > MAX_RETIRED) {
      const oldest = this.#retired.values().next().value as string;
      this.#retired.delete(oldest);
    }
  }

  #tracker(sessionId: string): Tracker | undefined {
    if (this.#retired.has(sessionId)) return undefined;
    let t = this.#trackers.get(sessionId);
    if (t === undefined) {
      if (this.#trackers.size - this.#sessions.size >= MAX_UNCLAIMED_SESSIONS) return undefined;
      t = { expected: 1, session: undefined, early: [] };
      this.#trackers.set(sessionId, t);
    }
    return t;
  }

  #report(e: ProtocolError): void {
    this.#protocolErrors++;
    const cb = this.#opts.onProtocolError;
    if (this.#protocolErrors <= MAX_REPORTED && typeof cb === 'function') safeCall(() => cb(e));
  }

  #onNotification(method: string, params: unknown): void {
    if (this.#ended) return;
    // a name this client does not know is not an error: that is how v1 grows
    if (!Object.hasOwn(NOTIFICATIONS, method)) return;
    const name = method as NotificationName;
    const ids = idsOf(params);
    const v = validate(NOTIFICATIONS[name].params, params);
    if (!v.ok) {
      this.#report({
        code: 'invalid_notification',
        method: name,
        ...(ids !== undefined ? { sessionId: ids.sessionId } : {}),
        path: v.issues[0]?.path ?? '',
      });
      // the broken one still used its number: the next is not a gap
      if (ids?.seq !== undefined && name !== 'mcp.status') {
        const t = this.#tracker(ids.sessionId);
        if (t !== undefined && ids.seq === t.expected) t.expected++;
      }
      return;
    }
    const p = v.value as { sessionId: string; seq: number };
    const t = this.#tracker(p.sessionId);
    if (t === undefined) return;
    if (name === 'mcp.status') {
      // takes no number of the stream (an old client would see a gap): it is not checked and nothing advances
      this.#routeUnnumbered(t, { method: name, params: p } as unknown as SessionEvent);
      return;
    }
    if (p.seq > t.expected)
      this.#report({ code: 'seq_gap', sessionId: p.sessionId, expected: t.expected, got: p.seq });
    if (p.seq !== t.expected) {
      // a repeat or a step back: the stream cannot be followed (it may have lost the end of a turn); the session ends
      if (p.seq < t.expected) {
        this.#report({
          code: 'seq_regress',
          sessionId: p.sessionId,
          expected: t.expected,
          got: p.seq,
        });
        const session = t.session;
        if (session !== undefined) {
          session.terminate('disconnected', new AppServerClientError('protocol_violation'));
          this.#retire(session);
          // the server's side of the session is not kept either
          this.#call('session.close', { sessionId: session.id }).then(
            () => undefined,
            () => undefined,
          );
        }
        return;
      }
    }
    t.expected = p.seq + 1;
    const ev = { method: name, params: p } as unknown as SessionEvent;
    // an approval is cancelled at once, whether or not the host has the session yet: nobody should be left looking at it
    if (ev.method === 'approval.cancelled') {
      this.#cancelApproval(ev.params.approvalId, ev.params.sessionId);
      return;
    }
    this.#routeUnnumbered(t, ev);
  }

  #routeUnnumbered(t: Tracker, ev: SessionEvent): void {
    if (t.session === undefined) {
      if (t.early.length < MAX_EARLY_EVENTS) t.early.push(ev);
      return;
    }
    this.#route(t.session, ev);
  }

  #route(session: SessionImpl, ev: SessionEvent): void {
    session.touchIdle();
    switch (ev.method) {
      case 'session.warning':
        session.emit('warning', ev.params);
        return;
      case 'mcp.status':
        // a state, not an event of a turn: it may come at any time
        session.mcp = ev.params.servers;
        session.emit('mcp', ev.params);
        return;
      case 'session.closed':
        session.terminate(ev.params.reason, new AppServerClientError('session_closed'));
        this.#retire(session);
        return;
      case 'approval.cancelled':
        return; // handled before routing
      case 'compaction.started':
      case 'compaction.completed':
      case 'compaction.failed': {
        session.emit('compaction', ev);
        const turn = session.active;
        if (turn !== undefined && (turn.number === undefined || turn.number === ev.params.turn))
          turn.push(ev);
        return;
      }
      default: {
        const turn = session.active;
        const n = ev.params.turn;
        if (turn === undefined || (turn.number !== undefined && turn.number !== n)) {
          this.#report({
            code: 'unexpected_notification',
            method: ev.method,
            sessionId: session.id,
          });
          return;
        }
        turn.number ??= n;
        if (ev.method === 'turn.completed') {
          turn.push(ev, true);
          session.endTurn();
          turn.complete(ev.params);
        } else turn.push(ev);
      }
    }
  }

  // ---------- approvals ----------

  #onServerRequest(method: string, params: unknown): Promise<unknown> {
    if (method !== 'approval.request')
      return Promise.reject(new RpcError(RPC_ERRORS.methodNotFound));
    return this.#approval(params as ApprovalRequest);
  }

  #approval(req: ApprovalRequest): Promise<{ decision: ApprovalDecision }> {
    const handler = this.#opts.onApprovalRequest;
    const reject = { decision: 'reject' as const };
    // too many at once, or an id that is waiting already: nobody is asked, the answer is "no"
    if (this.#approvals.size >= MAX_PENDING_SERVER_REQUESTS || this.#approvals.has(req.approvalId))
      return Promise.resolve(reject);
    if (typeof handler !== 'function') return Promise.resolve(reject);
    // only what this client has open: a session that is not (or no longer) there, another turn than the running one,
    // a question before the handshake: nobody is asked to consent to something they did not start
    const session = this.#sessions.get(req.sessionId);
    const turn = session?.active;
    if (
      !this.#ready ||
      session === undefined ||
      session.isClosed ||
      turn === undefined ||
      turn.serverDone ||
      (turn.number !== undefined && turn.number !== req.turn)
    ) {
      this.#report({
        code: 'unexpected_request',
        method: 'approval.request',
        sessionId: req.sessionId,
      });
      return Promise.resolve(reject);
    }
    return new Promise((resolve) => {
      const controller = new AbortController();
      let done = false;
      let timer: unknown;
      const finish = (d: ApprovalDecision): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) this.#clock.clearTimeout(timer);
        this.#approvals.delete(req.approvalId);
        if (!controller.signal.aborted) controller.abort();
        resolve({ decision: d });
        this.#sessions.get(req.sessionId)?.touchIdle();
      };
      this.#approvals.set(req.approvalId, {
        sessionId: req.sessionId,
        cancel: () => finish('reject'),
      });
      session.touchIdle();
      timer = this.#clock.setTimeout(() => {
        timer = undefined;
        finish('reject');
      }, req.timeoutMs);
      let answer: unknown;
      try {
        answer = handler(req, controller.signal);
      } catch {
        finish('reject');
        return;
      }
      Promise.resolve(answer).then(
        (d) =>
          // what is not to be remembered cannot be approved "always" (the server downgrades it too)
          finish(
            !DECISIONS.has(d)
              ? 'reject'
              : d === 'approve_always' && !req.canRemember
                ? 'approve'
                : (d as ApprovalDecision),
          ),
        () => finish('reject'),
      );
    });
  }

  #cancelApproval(approvalId: string, sessionId: string): void {
    const a = this.#approvals.get(approvalId);
    // an approval of another session is not this session's to cancel
    if (a !== undefined && a.sessionId === sessionId) a.cancel();
  }

  #cancelApprovalsOf(sessionId: string): void {
    for (const a of [...this.#approvals.values()]) if (a.sessionId === sessionId) a.cancel();
  }

  // ---------- the end ----------

  /** Exactly once: closes the peer (pending requests reject), the writer and the transport; everything waiting ends. */
  #end(reason: string, code?: number): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#peer.close(reason);
    this.#writer.close();
    safeCall(() => this.#transport.close());
    for (const a of [...this.#approvals.values()]) a.cancel();
    const err = (): AppServerClientError => new AppServerClientError('closed', { reason });
    for (const s of [...this.#sessions.values()]) s.terminate('disconnected', err());
    this.#sessions.clear();
    this.#trackers.clear();
    this.#resolveClosed({ reason, ...(code !== undefined ? { code } : {}) });
  }
}
