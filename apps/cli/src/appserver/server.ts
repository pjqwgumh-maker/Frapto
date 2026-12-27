// SPDX-License-Identifier: Apache-2.0
//
// The core of the app-server: the handshake gate, the table of open sessions and the requests that do not run a turn.
// Whoever is on the other end of the peer is NOT trusted: nothing a client sends reaches the file system, a
// compose or a lock before it is validated, and no answer or error carries a path, a token or the text of an
// exception. Turns, approvals, undo, compaction and the outbox are here too (Task 13); process wiring is Task 14.
import {
  ApprovalUnavailableError,
  SESSION_ID_RE,
  SessionError,
  createDisplay,
  createRedactor,
  isTurnInProgress,
  listSessions,
  runCompaction,
  runTurn,
  openTrustStore,
  type ApprovalMode,
  type AgentEvent,
  type Approver,
  type Redactor,
  type TrustStore,
} from '@frapto/agent-core';
import {
  MAX_CWD_CHARS,
  MAX_DELTA_CHUNK_BYTES,
  MAX_INFLIGHT_REQUESTS,
  MAX_LINE_BYTES_IN,
  MAX_LISTED_SESSIONS,
  MAX_PENDING_SERVER_REQUESTS,
  MAX_QUEUE_BYTES,
  MAX_CONSECUTIVE_PROTOCOL_ERRORS,
  MAX_SEND_TEXT_BYTES,
  MAX_SESSIONS,
  MAX_SESSION_PREVIEW_CHARS,
  MAX_UNDO_PATHS,
  MAX_UNDO_PATH_CHARS,
  NOTIFICATIONS,
  isSendTextWithinLimit,
  MAX_WARNING_CHARS,
  MAX_WARNINGS,
  METHODS,
  RPC_ERRORS,
  RpcError,
  negotiateVersion,
  validate,
  type PeerClock,
  type RequestContext,
  type RpcPeer,
  type RpcPeerOptions,
} from '@frapto/app-server-protocol';
import { discoverRelay, RelayUnavailableError, type RelayConnection } from '@frapto/relay-client';
import { realpath, stat } from 'node:fs/promises';
import { dirname, basename, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { UsageError } from '../args.ts';
import { resolveLocations, type Runtime } from '../compose.ts';
import { ConfigError, configPath, contextSettings, loadCliConfig } from '../config.ts';
import { cleanInput } from '../tui/editor.ts';
import { ApprovalBridge, makeApprovalIdGenerator, type ApprovalAudit } from './approvals.ts';
import { agentEventToNotification } from './events.ts';
import { Outbox } from './outbox.ts';
import { mcpReport, sandboxReport, watchMcp } from './status.ts';
import { SessionHandle, buildTranscript, cut } from './session.ts';
import { TrustService, type TrustState } from './trust.ts';

/** What the server asks of the composition root for one session. Nothing else comes from the client. */
export interface ComposeRequest {
  /** A real path of an existing directory. */
  cwd: string;
  approvalMode?: ApprovalMode;
  route?: string;
  /** A session id, or `latest`: resume instead of making a new session. */
  resume?: string;
  approver: Approver;
}
export type ComposeFor = (req: ComposeRequest) => Promise<Runtime>;

export interface AppServerOptions {
  peer: Pick<RpcPeer, 'close'> | RpcPeer;
  env: Record<string, string | undefined>;
  home?: string;
  version: string;
  composeFor: ComposeFor;
  limits: { maxSessions: number; approvalTimeoutMs: number };
  redact: Redactor;
  clock?: PeerClock;
  discover?: (o: { env: Record<string, string | undefined> }) => Promise<RelayConnection>;
  /**
   * The client stopped reading: the outbox is full and the connection must end (the process exits with code 5, Task
   * 14). Every session has been ended (its turn aborted, its approvals rejected) when this is called, once.
   */
  onFatal?: (reason: FatalReason) => void;
  /** Can the peer take one more notification now? Task 14: "the frame writer holds little". Default: always. */
  writable?: () => boolean;
  /** What may wait for a slow reader (bytes), and the most text one `message.delta` carries. */
  outbox?: { maxQueueBytes?: number; maxDeltaBytes?: number };
  /** One short line for the operator (stderr): fixed words, never a message, a path or text of a tool or a model. */
  stderr?: (line: string) => void;
  /** Every answer to an approval (and every reason there was none), for the audit log. */
  audit?: (e: ApprovalAudit & { mode: string; tainted: boolean }) => void;
  /**
   * Every notification except `message.delta` (the hot path) is checked against the schema before it is sent, always:
   * one that fails is not sent, is said on stderr (its method only) and counts towards `INVALID_NOTIFICATION_CAP`.
   * Development and tests: this also checks every `message.delta`.
   */
  checkNotifications?: boolean;
  /** Tests: replaces the schema check of the notifications (what it refuses is handled as above). */
  notificationCheck?: (method: string, params: Record<string, unknown>) => string | undefined;
  /** Tests: the approval ids (default: unguessable, see `makeApprovalIdGenerator`). */
  newApprovalId?: () => string;
}

/** Why the server asks the process to end the connection (Task 14: the exit code). */
export type FatalReason = 'outbox_overflow' | 'invalid_notifications';

/** More notifications than this that fail the schema check end the connection: something is wrong in the server. */
export const INVALID_NOTIFICATION_CAP = 8;

function schemaCheck(method: string, params: Record<string, unknown>): string | undefined {
  const table = NOTIFICATIONS as unknown as Record<
    string,
    { params: Parameters<typeof validate>[0] }
  >;
  const def = Object.hasOwn(table, method) ? table[method] : undefined;
  if (def === undefined) return 'unknown';
  return validate(def.params, params).ok ? undefined : 'invalid';
}

/** The limits Task 14 gives the peer of the server. */
export const SERVER_PEER_LIMITS: NonNullable<RpcPeerOptions['limits']> = {
  maxInflight: MAX_INFLIGHT_REQUESTS,
  maxPendingOutbound: MAX_PENDING_SERVER_REQUESTS,
  maxConsecutiveErrors: MAX_CONSECUTIVE_PROTOCOL_ERRORS,
  maxStuckHandlers: 8,
};
/**
 * A handler that has not answered in this time is cut (and its `signal` aborted). It must outlast the slowest handler,
 * `session.compact`, which may wait for the summariser (120 s by default in agent-core); the client waits a little
 * longer still (COMPACT_REQUEST_TIMEOUT_MS, 180 s), so a slow compaction is answered by the server, not by a local timeout.
 */
export const SERVER_HANDLER_TIMEOUT_MS = 150_000;

const CLOSED_MEMORY = 256;
/** The requests whose answer waits until the notifications queued before it have been handed to the peer. */
const ORDERED = new Set([
  'session.close',
  'session.interrupt',
  'session.compact',
  'session.undo',
  'shutdown',
]);
/** The most `mcp.status` notifications one session sends (a server that keeps changing state cannot flood the client). */
const MAX_MCP_STATUSES = 100;
/** After the burst, the latest state of the servers is told at most this often. */
const MCP_STATUS_COALESCE_MS = 1000;

/** How long shutdown waits for a compose that has not finished before it goes on without it. */
const SHUTDOWN_GRACE_MS = 10_000;
/** How long closing a session waits for its turn to end by itself after the abort. */
const CLOSE_GRACE_MS = 10_000;
const SAFE_KEY = /^[A-Za-z0-9_.[\]-]{1,64}$/;
const SAFE_WORD = /^[a-z][a-z0-9_]{0,31}$/;
const HOST = /^[A-Za-z0-9.:[\]-]{1,255}$/;
const CREATED_AT = /^[0-9TZ:.-]{20,30}$/;

const realClock: PeerClock = {
  setTimeout: (cb, ms) => {
    const t = setTimeout(cb, ms);
    t.unref();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

/** A path that may not exist yet, as its real self: the real path of the deepest existing ancestor plus the rest. */
async function realish(p: string): Promise<string> {
  const rest: string[] = [];
  let cur = resolve(p);
  for (;;) {
    try {
      return join(await realpath(cur), ...rest);
    } catch {
      const up = dirname(cur);
      if (up === cur) return resolve(p);
      rest.unshift(basename(cur));
      cur = up;
    }
  }
}

const err = (code: number, data?: { code: string; [k: string]: unknown }): RpcError =>
  new RpcError(code, data);
const badParams = (code: string): RpcError => err(RPC_ERRORS.invalidParams, { code });

interface StartParams {
  cwd: string;
  approvalMode?: ApprovalMode;
  confirmFullAuto?: boolean;
  route?: string;
  sessionId?: string;
}

export class AppServer {
  readonly peer: AppServerOptions['peer'];
  readonly #o: AppServerOptions;
  readonly #clock: PeerClock;
  readonly #display: ReturnType<typeof createDisplay>;
  /** The patterns of token-shaped strings, without any registered secret (what a config file's route is held to). */
  readonly #patterns = createRedactor([]);
  readonly #handles = new Map<string, SessionHandle>();
  readonly #closed = new Set<string>();
  readonly #composing = new Set<Promise<unknown>>();
  readonly #lifetime = new AbortController();
  readonly #outbox: Outbox;
  readonly #approvalId: () => string;
  #invalidNotifications = 0;
  #fataled = false;
  #starting = 0;
  #initialized = false;
  #down: Promise<void> | undefined;
  #isDown = false;
  #trust: TrustService | undefined;
  #loc: ReturnType<typeof resolveLocations> | undefined;
  #store: TrustStore | undefined;

  constructor(o: AppServerOptions) {
    const m = o.limits.maxSessions;
    if (!Number.isInteger(m) || m < 1 || m > MAX_SESSIONS) throw new RangeError('maxSessions');
    const t = o.limits.approvalTimeoutMs;
    if (!Number.isInteger(t) || t < 1 || t > 2 ** 31 - 1) throw new RangeError('approvalTimeoutMs');
    this.#o = o;
    this.#display = createDisplay(o.redact);
    this.peer = o.peer;
    this.#clock = o.clock ?? realClock;
    this.#approvalId = o.newApprovalId ?? makeApprovalIdGenerator();
    const peer = o.peer as Partial<RpcPeer>;
    this.#outbox = new Outbox({
      peer: {
        notify: (method, params) => {
          if (typeof peer.notify === 'function') peer.notify(method, params);
        },
      },
      maxQueueBytes: o.outbox?.maxQueueBytes ?? MAX_QUEUE_BYTES,
      maxDeltaBytes: o.outbox?.maxDeltaBytes ?? MAX_DELTA_CHUNK_BYTES,
      onOverflow: () => this.#overflow(),
      ...(o.writable !== undefined ? { writable: o.writable } : {}),
      check: o.notificationCheck ?? schemaCheck,
      checkDeltas: o.checkNotifications === true,
      onInvalid: (method) => this.#invalid(method),
    });
  }

  /** Hands the notifications that wait to the peer (call when the sink drains). */
  flush(): void {
    this.#outbox.flush();
  }

  get outboxStats(): Outbox['stats'] {
    return this.#outbox.stats;
  }

  #say(line: string): void {
    try {
      this.#o.stderr?.(line);
    } catch {
      // the operator's pipe is not ours to repair
    }
  }

  #overflow(): void {
    this.#fatal('outbox_overflow', 'frapto: the client stopped reading; ending the connection');
  }

  /** A notification failed the check and was not sent: said in fixed words; too many of them end the connection. */
  #invalid(method: string): void {
    const word = /^[a-z][a-z.]{0,40}$/.test(method) ? method : 'unknown';
    this.#say(`frapto: a notification (${word}) was not valid and was not sent`);
    if (++this.#invalidNotifications >= INVALID_NOTIFICATION_CAP) {
      this.#fatal(
        'invalid_notifications',
        'frapto: too many invalid notifications; ending the connection',
      );
    }
  }

  /** The connection must end: every session is ended first, then the process is told, once. */
  #fatal(reason: FatalReason, line: string): void {
    if (this.#fataled) return;
    this.#fataled = true;
    this.#say(line);
    void this.shutdown('overflow').then(() => {
      try {
        this.#o.onFatal?.(reason);
      } catch {
        // nothing to do
      }
    });
  }

  get stats(): {
    sessions: number;
    starting: number;
    initialized: boolean;
    shuttingDown: boolean;
    closedRemembered: number;
  } {
    return {
      sessions: this.#handles.size,
      starting: this.#starting,
      initialized: this.#initialized,
      shuttingDown: this.#isDown,
      closedRemembered: this.#closed.size,
    };
  }

  // ------------------------------------------------------------------------------------------ the entry point

  async handle(method: string, params: unknown, ctx: RequestContext): Promise<unknown> {
    if (!Object.hasOwn(METHODS, method)) throw err(RPC_ERRORS.methodNotFound);
    const def = METHODS[method as keyof typeof METHODS];
    if (this.#isDown) throw err(RPC_ERRORS.shuttingDown);
    if (!this.#initialized && method !== 'initialize') throw err(RPC_ERRORS.notInitialized);
    const checked = validate(def.params, params);
    if (!checked.ok)
      throw err(RPC_ERRORS.invalidParams, { code: 'invalid_params', issues: checked.issues });
    let result: unknown;
    try {
      result = await this.#route(method as keyof typeof METHODS, checked.value as never, ctx);
      // the answer is written after every notification queued before it (the answer to `session.send` is the one
      // exception: it is written before the first notification of ITS turn, see `#send`)
      if (ORDERED.has(method)) await this.#ordered(ctx.signal);
    } catch (e) {
      throw this.#mapError(e);
    }
    const out = validate(def.result, result);
    if (!out.ok) throw err(RPC_ERRORS.internal, { code: 'invalid_result' });
    return out.value;
  }

  async #route(
    method: keyof typeof METHODS,
    p: Record<string, unknown>,
    ctx: RequestContext,
  ): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.#initialize(p as { protocolVersion: number });
      case 'shutdown':
        await this.shutdown('client');
        return {};
      case 'session.start':
        return this.#start(p as unknown as StartParams, undefined, ctx);
      case 'session.resume':
        return this.#start(
          p as unknown as StartParams,
          (p as unknown as StartParams).sessionId,
          ctx,
        );
      case 'session.list':
        return this.#list(p['cwd'] as string);
      case 'session.close':
        return this.#close(p['sessionId'] as string);
      case 'config.get':
        return this.#configGet(p['cwd'] as string | undefined);
      case 'trust.get': {
        const root = await this.#realCwd(p['cwd']);
        return this.#trustService().get(root, this.#locations().dirs.config);
      }
      case 'trust.grant': {
        // off unless the person's own configuration says so (see CliConfig.appServer)
        const root = await this.#realCwd(p['cwd']);
        const { config } = await loadCliConfig(configPath(this.#locations().dirs), undefined, root);
        if (!config.appServer.allowTrustGrant)
          throw err(RPC_ERRORS.methodNotFound, { code: 'disabled' });
        await this.#trustService().grant(
          root,
          this.#locations().dirs.config,
          p['kind'] as 'permissions' | 'instructions',
          p['sha256'] as string,
        );
        return { granted: true, appliesTo: 'new_sessions' };
      }
      case 'session.send':
        return this.#send(p['sessionId'] as string, p['text'] as string, ctx);
      case 'session.interrupt':
        return this.#interrupt(p['sessionId'] as string);
      case 'session.undo':
        return this.#undo(p['sessionId'] as string, p);
      case 'session.compact':
        return this.#compact(p['sessionId'] as string, p['focus'] as string | undefined);
      case 'session.setApproval':
        return this.#setApproval(p['sessionId'] as string, p);
      case 'session.setRoute':
        return this.#setRoute(p['sessionId'] as string, p['route'] as string);
      default:
        throw err(RPC_ERRORS.methodNotFound);
    }
  }

  // ------------------------------------------------------------------------------------------------ initialize

  #initialize(p: { protocolVersion: number }): unknown {
    const verdict = negotiateVersion(p.protocolVersion);
    if (!verdict.ok) throw err(verdict.code, verdict.data);
    if (this.#initialized) throw err(RPC_ERRORS.invalidRequest, { code: 'already_initialized' });
    this.#initialized = true;
    const v = this.#o.version;
    const version = /^[\x21-\x7e]{1,32}$/.test(v) ? v : 'unknown';
    return {
      protocolVersion: verdict.version,
      serverInfo: { name: 'frapto', version },
      capabilities: {
        compaction: true,
        undo: true,
        approvalModes: ['suggest', 'auto-edit', 'full-auto'],
        toolOutputDelta: false,
        attachments: false,
      },
      limits: {
        maxLineBytes: MAX_LINE_BYTES_IN,
        maxSessions: this.#o.limits.maxSessions,
        approvalTimeoutMs: this.#o.limits.approvalTimeoutMs,
        maxSendTextBytes: MAX_SEND_TEXT_BYTES,
      },
    };
  }

  // ---------------------------------------------------------------------------------------------- the table

  #lookup(id: string): SessionHandle {
    const h = this.#handles.get(id);
    if (h !== undefined) return h;
    if (this.#closed.has(id)) throw err(RPC_ERRORS.sessionClosed, { code: 'session_closed' });
    throw err(RPC_ERRORS.unknownSession, { code: 'unknown_session' });
  }

  #remember(id: string): void {
    this.#closed.delete(id);
    this.#closed.add(id);
    while (this.#closed.size > CLOSED_MEMORY) {
      const oldest = this.#closed.values().next().value as string;
      this.#closed.delete(oldest);
    }
  }

  /**
   * Resolves when everything queued so far has been handed to the peer, or the outbox was cut off (the client stopped
   * reading: the cut-off ends every wait), or the request itself was ended (the peer's handler timeout).
   */
  async #ordered(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const onAbort: { f?: () => void } = {};
    const ended = new Promise<void>((resolve) => {
      onAbort.f = () => resolve();
      signal.addEventListener('abort', onAbort.f, { once: true });
    });
    try {
      await Promise.race([this.#outbox.drained(), ended]);
    } finally {
      if (onAbort.f !== undefined) signal.removeEventListener('abort', onAbort.f);
    }
  }

  async #close(id: string): Promise<unknown> {
    const h = this.#lookup(id);
    await this.#endSession(h, 'closed');
    return {};
  }

  /**
   * Ends one session, whoever asks first (the same promise for everyone): the turn is aborted and its approvals
   * rejected, the turn ends (its one `turn.completed` is sent), the runtime is disposed (which releases the lock),
   * and the client is told. Nothing of the session is sent after `session.closed`.
   */
  #endSession(
    h: SessionHandle,
    reason: 'closed' | 'shutdown' | 'disconnected' | 'log_broken' | 'internal_error',
  ): Promise<void> {
    if (this.#handles.get(h.id) === h) this.#handles.delete(h.id);
    this.#remember(h.id);
    h.ending ??= (async () => {
      h.doomed = true;
      const why =
        reason === 'shutdown'
          ? 'shutdown'
          : reason === 'disconnected'
            ? 'disconnected'
            : 'session_closed';
      h.bridge?.rejectAll(why);
      h.abort?.abort();
      // an undo (or a compaction that does not stop) is never left behind a disposed runtime: its journal and
      // workspace are in use, so the lock stays until it is over
      let unstoppable = false;
      if (h.running !== undefined) {
        let timer: unknown;
        const grace = new Promise<void>((r) => {
          timer = this.#clock.setTimeout(r, CLOSE_GRACE_MS);
        });
        await Promise.race([h.running, grace]);
        this.#clock.clearTimeout(timer);
        if (h.state === 'undoing' || h.state === 'compacting') unstoppable = true;
        else h.forceComplete?.();
      }
      // told first, so that nothing of this id can reach the client after it, even when the lock is released later
      this.#outbox.push(h.id, 'session.closed', { reason });
      this.#outbox.closeSession(h.id);
      if (unstoppable && h.running !== undefined) void h.running.then(() => h.close());
      else h.close();
    })();
    return h.ending;
  }

  // ----------------------------------------------------------------------------------------------- turns etc.

  /** The session, ready for new work: not closing, and nothing else going on. */
  #idle(id: string): SessionHandle {
    const h = this.#lookup(id);
    if (h.closed || h.doomed) throw err(RPC_ERRORS.sessionClosed, { code: 'session_closed' });
    if (h.state !== 'idle' || isTurnInProgress(h.rt.state))
      throw err(RPC_ERRORS.turnInProgress, { code: 'turn_in_progress' });
    return h;
  }

  async #send(id: string, raw: string, ctx: RequestContext): Promise<unknown> {
    // the size first, in bytes, before anything is looked at (a huge text is not even scanned for controls)
    if (!isSendTextWithinLimit(raw)) throw badParams('text_too_long');
    if (raw.includes('\0')) throw badParams('bad_text');
    const text = cleanInput(raw);
    if (text.trim() === '') throw badParams('empty_text');
    const h = this.#idle(id);
    h.begin('turn');
    const turn = h.rt.state.turn + 1;
    h.turnNo = turn;
    const ac = new AbortController();
    h.abort = ac;
    // the turn starts only after its answer is on its way: after everything queued before it, which the answer
    // follows, and before the first notification of the turn
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const running = this.#turnBody(h, text, ac, gate);
    h.running = running.then(() => undefined);
    void running.then((doom) => {
      if (doom !== undefined) void this.#endSession(h, doom);
    });
    try {
      await this.#ordered(ctx.signal);
    } finally {
      open();
    }
    return { turn };
  }

  /** Runs one turn and ends it: exactly one `turn.completed`, queued before the session is idle again. */
  async #turnBody(
    h: SessionHandle,
    text: string,
    ac: AbortController,
    gate: Promise<void>,
  ): Promise<'log_broken' | 'internal_error' | undefined> {
    const rt = h.rt;
    let completed = false;
    let doom: 'log_broken' | 'internal_error' | undefined;
    const wire = (e: AgentEvent, full: boolean): void => {
      try {
        const n = agentEventToNotification(e, {
          sessionId: h.id,
          turn: h.turnNo,
          ...(full
            ? {
                approvalIdFor: (call: string) => h.bridge?.approvalIdFor(call),
                redact: this.#o.redact,
                sanitise: (t: string) => rt.display.render(t),
              }
            : {}),
        });
        if (n !== null) this.#outbox.push(h.id, n.method, n.params);
      } catch {
        this.#say('frapto: an event could not be mapped');
      }
    };
    const emit = (e: AgentEvent): void => {
      if (completed) return;
      if (e.type === 'turn_started') h.turnNo = e.turn;
      wire(e, true);
      if (e.type === 'turn_completed') {
        completed = true;
        if (e.detailCode === 'log_broken') doom = 'log_broken';
      }
    };
    const finish = (stop: 'aborted' | 'error'): void => {
      if (completed) return;
      completed = true;
      if (stop === 'error') wire({ type: 'error', message: '', code: 'internal' }, false);
      wire(
        {
          type: 'turn_completed',
          turn: h.turnNo,
          stopReason: stop,
          usage: { promptTokens: 0, completionTokens: 0 },
          toolCalls: 0,
          deniedCount: 0,
        },
        false,
      );
    };
    h.forceComplete = () => finish('aborted');
    try {
      // the answer to `session.send` is written before the first notification of the turn
      await gate;
      await new Promise<void>((r) => setImmediate(r));
      const deps = {
        ...rt.deps,
        onConsumerError: (_e: unknown, ev: AgentEvent): void =>
          this.#say(
            `frapto: an event consumer failed on ${String(ev.type).replace(/[^a-z_]/g, '')}`,
          ),
      };
      await runTurn(deps, rt.state, text, ac.signal, emit);
    } catch {
      doom = 'internal_error';
    }
    finish(doom === undefined && ac.signal.aborted ? 'aborted' : 'error');
    if (doom !== undefined) h.doomed = true;
    h.abort = undefined;
    h.forceComplete = undefined;
    h.end();
    return doom;
  }

  #interrupt(id: string): unknown {
    const h = this.#lookup(id);
    const active = !h.closed && (h.state === 'turn' || h.state === 'compacting');
    if (!active) return { interrupted: false };
    h.abort?.abort();
    h.bridge?.rejectAll('interrupt');
    return { interrupted: true };
  }

  #compact(id: string, focus: string | undefined): Promise<unknown> {
    const h = this.#idle(id);
    h.begin('compacting');
    const ac = new AbortController();
    h.abort = ac;
    const run = this.#compactBody(h, focus, ac);
    // closing the session waits for it (see `#endSession`)
    h.running = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #compactBody(
    h: SessionHandle,
    focus: string | undefined,
    ac: AbortController,
  ): Promise<unknown> {
    const rt = h.rt;
    let before: number | undefined;
    let after: number | undefined;
    const emit = (e: AgentEvent): void => {
      if (e.type === 'compaction_completed') {
        before = e.beforeTokens;
        after = e.afterTokens;
      }
      try {
        const n = agentEventToNotification(e, {
          sessionId: h.id,
          turn: rt.state.turn,
          redact: this.#o.redact,
          sanitise: (t) => rt.display.render(t),
        });
        if (n !== null && n.method.startsWith('compaction.')) {
          this.#outbox.push(h.id, n.method, n.params);
        }
      } catch {
        this.#say('frapto: an event could not be mapped');
      }
    };
    try {
      const r = await runCompaction(rt.deps, rt.state, {
        signal: ac.signal,
        emit,
        ...(focus !== undefined ? { focus: cleanInput(focus) } : {}),
      });
      if (r.status === 'busy') throw err(RPC_ERRORS.turnInProgress, { code: 'turn_in_progress' });
      if (r.status === 'compacted') {
        return {
          status: 'compacted',
          ...(before !== undefined ? { beforeTokens: Math.max(0, Math.floor(before)) } : {}),
          ...(after !== undefined ? { afterTokens: Math.max(0, Math.floor(after)) } : {}),
        };
      }
      return { status: r.code === 'nothing_to_compact' ? 'nothing' : 'failed' };
    } finally {
      h.abort = undefined;
      h.end();
    }
  }

  #undo(id: string, p: Record<string, unknown>): Promise<unknown> {
    const h = this.#idle(id);
    h.begin('undoing');
    const run = this.#undoBody(h, p);
    // an undo cannot be aborted: closing the session waits for it (see `#endSession`)
    h.running = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #undoBody(h: SessionHandle, p: Record<string, unknown>): Promise<unknown> {
    const rt = h.rt;
    const shown = (x: string): string =>
      cut(this.#o.redact(rt.display.render(x)), MAX_UNDO_PATH_CHARS);
    let truncated = false;
    const list = (xs: string[]): string[] => {
      if (xs.length > MAX_UNDO_PATHS) truncated = true;
      return xs.slice(0, MAX_UNDO_PATHS).map((x) => {
        if ([...x].length > MAX_UNDO_PATH_CHARS) truncated = true;
        return shown(x);
      });
    };
    const sayYes = new Set((p['confirmPaths'] as string[] | undefined) ?? []);
    const sayYesOutside = new Set((p['restoreOutsidePaths'] as string[] | undefined) ?? []);
    const needs = new Map<string, string[]>();
    const base = {
      restored: [] as string[],
      removed: [] as string[],
      conflicts: [] as unknown[],
      outside: [] as unknown[],
      needsConfirmation: [] as unknown[],
      shellRan: false,
      fullyUndone: false,
      truncated: false,
    };
    try {
      const r = await rt.checkpointer.undoLastTurn({
        ...(p['force'] === true ? { force: true } : {}),
        // only a path the client names, exactly as it was shown, is touched; anything else is reported
        confirm: ({ path, flags }) => {
          if (sayYes.has(shown(path))) return true;
          needs.set(shown(path), [...flags]);
          return false;
        },
        restoreOutside: ({ path }) => sayYesOutside.has(shown(path)),
      });
      if (r.status !== 'report') {
        return {
          ...base,
          status: r.status,
          ...(r.status === 'turn_in_progress' ? { turn: r.turn } : {}),
        };
      }
      if (r.complete && rt.session !== undefined && r.fullyUndone) {
        let recorded = false;
        try {
          rt.session.append({ type: 'undo', turn: r.turn, ts: new Date().toISOString() });
          recorded = true;
        } catch {
          this.#say('frapto: the undo could not be recorded in the session log');
        }
        if (recorded) {
          const re = await rt.reloadHistory();
          if (!re.ok) this.#say('frapto: the history could not be reloaded after an undo');
        }
      }
      const restored = list(r.restored);
      const removed = list(r.removed);
      if (
        r.conflicts.length > MAX_UNDO_PATHS ||
        r.outside.length > MAX_UNDO_PATHS ||
        needs.size > MAX_UNDO_PATHS
      ) {
        truncated = true;
      }
      return {
        status: 'report',
        turn: r.turn,
        restored,
        removed,
        conflicts: r.conflicts.slice(0, MAX_UNDO_PATHS).map((c) => ({
          path: shown(c.path),
          reason: c.reason,
        })),
        outside: r.outside.slice(0, MAX_UNDO_PATHS).map((o) => ({
          path: shown(o.path),
          status: o.status,
          copyKept: o.copyKept === true,
        })),
        needsConfirmation: [...needs]
          .slice(0, MAX_UNDO_PATHS)
          .map(([path, flags]) => ({ path, flags: flags.slice(0, 6) })),
        shellRan: r.shellRan,
        fullyUndone: r.fullyUndone,
        truncated,
      };
    } finally {
      h.end();
    }
  }

  #setApproval(id: string, p: Record<string, unknown>): unknown {
    const h = this.#idle(id);
    const mode = p['mode'] as ApprovalMode;
    if (mode === 'full-auto' && p['confirmFullAuto'] !== true) throw badParams('confirm_full_auto');
    h.rt.setApproval(mode);
    return { mode: h.rt.engine.getMode() };
  }

  #setRoute(id: string, route: string): unknown {
    const h = this.#idle(id);
    if (!this.#isPlainRoute(route)) throw badParams('bad_route');
    h.rt.setRoute(route);
    return { route: this.#o.redact(String(h.rt.deps.model)) };
  }

  // --------------------------------------------------------------------------------------- real paths and trust

  async #realCwd(raw: unknown): Promise<string> {
    if (
      typeof raw !== 'string' ||
      raw === '' ||
      raw.length > MAX_CWD_CHARS ||
      raw.includes('\0') ||
      raw.startsWith('\\\\') ||
      !isAbsolute(raw)
    ) {
      throw badParams('bad_cwd');
    }
    try {
      const real = await realpath(raw);
      if (!(await stat(real)).isDirectory()) throw new Error('not a directory');
      if ([...real].length > MAX_CWD_CHARS || real.includes('\0')) throw new Error('too long');
      if (real === parse(real).root) throw new Error('the root of a file system');
      if (await this.#isFraptoOwn(real)) throw new Error("Frapto's own folders");
      return real;
    } catch {
      throw badParams('bad_cwd');
    }
  }

  /**
   * Frapto's own folders (FRAPTO_HOME and the configuration, data and run folders, wherever they are) and
   * everything below them are not a workspace: a session there could read the relay's token file or rewrite
   * the trust store with its own tools. A folder that CONTAINS them is refused by `compose` (dir_in_workspace).
   * The home directory itself is allowed, as in the TUI (compose warns about it).
   */
  async #isFraptoOwn(real: string): Promise<boolean> {
    const { dirs } = this.#locations();
    const own = [dirs.config, dirs.data, dirs.run];
    const fh = this.#o.env['FRAPTO_HOME'];
    if (fh !== undefined && fh !== '') own.push(fh);
    for (const d of own) {
      const r = await realish(d);
      if (real === r || real.startsWith(r.endsWith(sep) ? r : r + sep)) return true;
    }
    return false;
  }

  #locations(): ReturnType<typeof resolveLocations> {
    this.#loc ??= resolveLocations(this.#o.env, this.#o.home);
    return this.#loc;
  }

  #trustService(): TrustService {
    if (this.#trust === undefined) {
      this.#store = openTrustStore(this.#locations().dirs.data);
      this.#trust = new TrustService(this.#store, this.#o.redact);
    }
    return this.#trust;
  }

  async #trustStates(root: string): Promise<{ permissions: TrustState; instructions: TrustState }> {
    try {
      const v = await this.#trustService().get(root, this.#locations().dirs.config);
      return { permissions: v.permissions.state, instructions: v.instructions.state };
    } catch {
      return { permissions: 'untrusted', instructions: 'untrusted' };
    }
  }

  // --------------------------------------------------------------------------------------------- start/resume

  async #start(p: StartParams, resume: string | undefined, ctx: RequestContext): Promise<unknown> {
    if (resume !== undefined && resume !== 'latest' && !SESSION_ID_RE.test(resume)) {
      throw badParams('bad_session_id');
    }
    if (p.approvalMode === 'full-auto' && p.confirmFullAuto !== true) {
      throw badParams('confirm_full_auto');
    }
    // a route that is, or contains, a secret is refused the way a config file's is, and is never repeated
    if (p.route !== undefined && !this.#isPlainRoute(p.route)) throw badParams('bad_route');
    const root = await this.#realCwd(p.cwd);
    // the slot is taken now, before anything slow: concurrent starts cannot, together, pass the limit
    if (this.#handles.size + this.#starting >= this.#o.limits.maxSessions) {
      throw err(RPC_ERRORS.tooManySessions, { code: 'too_many_sessions' });
    }
    this.#starting++;
    let reserved = true;
    const release = (): void => {
      if (reserved) {
        reserved = false;
        this.#starting--;
      }
    };
    let abandoned = false;
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        abandoned = true;
        release();
        reject(
          this.#isDown
            ? err(RPC_ERRORS.shuttingDown)
            : err(RPC_ERRORS.internal, { code: 'cancelled' }),
        );
      };
    });
    aborted.catch(() => undefined);
    const signals = [ctx.signal, this.#lifetime.signal];
    for (const s of signals) {
      if (s.aborted) onAbort();
      else s.addEventListener('abort', onAbort, { once: true });
    }
    // the session has no id until compose is done: until the bridge is made every question is a "no"
    const holder: Approver & { bridge?: ApprovalBridge } = {
      request: (r, signal) =>
        holder.bridge !== undefined
          ? holder.bridge.request(r, signal)
          : Promise.reject(new ApprovalUnavailableError()),
    };
    const req: ComposeRequest = {
      cwd: root,
      ...(p.approvalMode !== undefined ? { approvalMode: p.approvalMode } : {}),
      ...(p.route !== undefined ? { route: p.route } : {}),
      ...(resume !== undefined ? { resume } : {}),
      approver: holder,
    };
    const composing = (async (): Promise<Runtime | undefined> => {
      let rt: Runtime;
      try {
        rt = await this.#o.composeFor(req);
      } catch (e) {
        release();
        if (abandoned) return undefined;
        throw e;
      }
      if (abandoned) {
        this.#disposeQuietly(rt);
        return undefined;
      }
      return rt;
    })();
    const tracked = composing.then(
      () => undefined,
      () => undefined,
    );
    this.#composing.add(tracked);
    void tracked.then(() => this.#composing.delete(tracked));
    try {
      const rt = await Promise.race([composing, aborted]);
      if (rt === undefined) throw err(RPC_ERRORS.internal, { code: 'cancelled' });
      return await this.#adopt(rt, p, resume !== undefined, root, () => abandoned, release, holder);
    } finally {
      for (const s of signals) s.removeEventListener('abort', onAbort);
      release();
    }
  }

  #isPlainRoute(route: string): boolean {
    return (
      /^[\x21-\x7e]{1,100}$/.test(route) &&
      this.#o.redact(route) === route &&
      this.#patterns(route) === route
    );
  }

  #disposeQuietly(rt: Runtime): void {
    try {
      rt.dispose();
    } catch {
      // nothing to say about it
    }
  }

  async #adopt(
    rt: Runtime,
    p: StartParams,
    resuming: boolean,
    root: string,
    gone: () => boolean,
    release: () => void,
    holder: { bridge?: ApprovalBridge },
  ): Promise<unknown> {
    const fail = (e: RpcError): never => {
      throw e;
    };
    let registered = false;
    try {
      const id = rt.session?.id;
      if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) {
        return fail(err(RPC_ERRORS.sessionError, { code: 'session_unusable' }));
      }
      if (this.#isDown) return fail(err(RPC_ERRORS.shuttingDown));
      if (gone()) return fail(err(RPC_ERRORS.internal, { code: 'cancelled' }));
      if (this.#handles.has(id))
        return fail(err(RPC_ERRORS.sessionError, { code: 'session_locked' }));

      // the client cannot have more than it confirmed: not even what the local configuration would give
      const confirmed =
        p.confirmFullAuto === true &&
        (p.approvalMode === undefined || p.approvalMode === 'full-auto');
      const extra: string[] = [];
      if (rt.engine.getMode() === 'full-auto' && !confirmed) {
        rt.setApproval('suggest');
        extra.push(
          'The local configuration asks for full-auto; the session runs in suggest mode unless full-auto is confirmed.',
        );
        if (rt.engine.getMode() === 'full-auto') {
          return fail(err(RPC_ERRORS.sessionError, { code: 'mode_not_applied' }));
        }
      }

      const trust = await this.#trustStates(root);
      if (this.#isDown) return fail(err(RPC_ERRORS.shuttingDown));
      if (gone()) return fail(err(RPC_ERRORS.internal, { code: 'cancelled' }));

      // the whole answer is made and checked BEFORE the session is entered in the table: whatever fails here
      // disposes the runtime (and so frees its lock), and the client was never told of a session
      const warnings = [...rt.warnings, ...extra]
        .slice(0, MAX_WARNINGS)
        .map((w) => cut(this.#o.redact(rt.display.render(String(w))), MAX_WARNING_CHARS));
      const result: Record<string, unknown> = {
        sessionId: id,
        cwd: cut(rt.workspace.root, MAX_CWD_CHARS),
        approvalMode: rt.engine.getMode(),
        route: this.#o.redact(String(rt.deps.model)),
        warnings,
        trust,
      };
      // what the sandbox and the MCP servers are NOW (the servers start in the background: `mcp.status` follows)
      const sandbox = sandboxReport(rt.sandbox);
      if (sandbox !== undefined) result['sandbox'] = sandbox;
      const mcp = rt.mcp !== undefined ? mcpReport(rt.mcp.status()) : undefined;
      if (mcp !== undefined) result['mcp'] = mcp;
      const seenWarnings = Math.min(rt.warnings.length, MAX_WARNINGS);
      if (resuming) result['transcript'] = buildTranscript(rt);
      const checked = validate(
        METHODS[resuming ? 'session.resume' : 'session.start'].result,
        result,
      );
      if (!checked.ok) return fail(err(RPC_ERRORS.internal, { code: 'invalid_result' }));

      // from here to the return nothing can throw and nothing waits
      const handle = new SessionHandle(id, rt);
      handle.bridge = new ApprovalBridge({
        peer: this.#o.peer as Pick<RpcPeer, 'request'>,
        outbox: this.#outbox,
        sessionId: id,
        timeoutMs: this.#o.limits.approvalTimeoutMs,
        clock: this.#clock,
        newApprovalId: this.#approvalId,
        audit: (e) =>
          this.#o.audit?.({ ...e, mode: rt.engine.getMode(), tainted: rt.state.tainted === true }),
        currentTurn: () => handle.turnNo,
        onDisconnected: () => handle.abort?.abort(),
      });
      holder.bridge = handle.bridge;
      this.#handles.set(id, handle);
      this.#closed.delete(id);
      // an id that was closed is heard again (seq from 1)
      this.#outbox.openSession(id);
      registered = true;
      // what the servers say from now on is told after the answer has been written (as the answer to `session.send` is)
      setImmediate(() => {
        if (handle.closed || this.#isDown) return;
        const stop = watchMcp({
          rt,
          baseline: mcp,
          seenWarnings,
          push: (method, params) => this.#outbox.push(id, method, params),
          redact: (t) => this.#o.redact(t),
          cut,
          maxWarningChars: MAX_WARNING_CHARS,
          maxWarnings: MAX_WARNINGS,
          maxStatuses: MAX_MCP_STATUSES,
          coalesceMs: MCP_STATUS_COALESCE_MS,
        });
        handle.onClose(stop);
      });
      release();
      return checked.value;
    } catch (e) {
      if (!registered) this.#disposeQuietly(rt);
      throw e;
    }
  }

  // -------------------------------------------------------------------------------------------------- queries

  async #list(cwd: string): Promise<unknown> {
    const root = await this.#realCwd(cwd);
    const { dirs } = this.#locations();
    const all = await listSessions({ dataDir: dirs.data, root });
    const sessions = [];
    for (const s of all) {
      if (!SESSION_ID_RE.test(s.id) || !CREATED_AT.test(s.createdAt)) continue;
      sessions.push({
        id: s.id,
        createdAt: s.createdAt,
        preview: cut(this.#o.redact(this.#display.render(s.preview)), MAX_SESSION_PREVIEW_CHARS),
      });
      if (sessions.length >= MAX_LISTED_SESSIONS) break;
    }
    return { sessions };
  }

  async #configGet(cwd: string | undefined): Promise<unknown> {
    const root = cwd !== undefined ? await this.#realCwd(cwd) : undefined;
    const { dirs } = this.#locations();
    const { config } = await loadCliConfig(configPath(dirs), undefined, root ?? null);
    let cs;
    try {
      cs = contextSettings(config.context);
    } catch {
      throw new ConfigError('context_combination');
    }
    const l = config.limits;
    let relay: Record<string, unknown> = { connected: false };
    try {
      const discover =
        this.#o.discover ??
        ((o) =>
          discoverRelay({
            env: o.env,
            ...(this.#o.home !== undefined ? { home: this.#o.home } : {}),
          }));
      const c = await discover({ env: this.#o.env });
      relay = { connected: true, source: c.source };
      try {
        const host = new URL(c.baseUrl).host;
        if (HOST.test(host)) relay['host'] = host;
      } catch {
        // an address that is not a URL: no host is reported
      }
    } catch {
      relay = { connected: false };
    }
    return {
      route: config.route,
      approvalMode: config.approval,
      language: config.language,
      limits: {
        maxToolCallsPerTurn: l.maxToolCallsPerTurn,
        sessionTokenBudget: l.sessionTokenBudget,
        turnWallClockMs: l.turnWallClockMs,
        toolAbortGraceMs: l.toolAbortGraceMs,
        maxReadBytes: l.maxReadBytes,
        readDefaultLines: l.readDefaultLines,
        readMaxLineChars: l.readMaxLineChars,
        grepMaxMatches: l.grepMaxMatches,
        grepMaxFilesScanned: l.grepMaxFilesScanned,
        grepDeadlineMs: l.grepDeadlineMs,
        globMaxResults: l.globMaxResults,
        maxToolResultChars: l.maxToolResultChars,
        shellDefaultTimeoutMs: l.shellDefaultTimeoutMs,
        shellMaxTimeoutMs: l.shellMaxTimeoutMs,
        shellMaxCaptureBytes: l.shellMaxCaptureBytes,
        streamRetryMax: l.streamRetryMax,
      },
      context: {
        windowTokens: cs.windowTokens,
        triggerRatio: cs.triggerRatio,
        hardRatio: cs.hardRatio,
        keepRecentTokens: cs.keepRecentTokens,
        summaryMaxTokens: cs.summaryMaxTokens,
        summarizerInputTokens: cs.summarizerInputTokens,
        summarizerRoute: cs.summarizerRoute ?? null,
        summarizerTimeoutMs: cs.summarizerTimeoutMs,
        minGrowthTokens: cs.minGrowthTokens,
        maxAutoPerTurn: cs.maxAutoPerTurn,
        autoCompact: cs.autoCompact,
      },
      relay,
    };
  }

  // ------------------------------------------------------------------------------------------------- errors

  /** Only fixed words and whitelisted fields reach the wire: never a message, a path or a stack. */
  #mapError(e: unknown): RpcError {
    if (e instanceof RpcError) return e;
    if (e instanceof ConfigError) {
      const key = e.params['key'];
      return err(RPC_ERRORS.configError, {
        code: 'config_error',
        reason: e.code,
        ...(typeof key === 'string' && SAFE_KEY.test(key) ? { key } : {}),
      });
    }
    if (e instanceof UsageError) return badParams('bad_cwd');
    if (e instanceof RelayUnavailableError) {
      return err(RPC_ERRORS.relayUnavailable, {
        code: 'relay_unavailable',
        reason: SAFE_WORD.test(String(e.reason)) ? String(e.reason) : 'unknown',
        ...(e.detail !== undefined && SAFE_WORD.test(e.detail) ? { detail: e.detail } : {}),
      });
    }
    if (e instanceof SessionError) {
      const code =
        e.code === 'in_use'
          ? 'session_locked'
          : e.code === 'not_found'
            ? 'session_not_found'
            : `session_${e.code}`;
      return err(RPC_ERRORS.sessionError, { code });
    }
    return err(RPC_ERRORS.internal);
  }

  // ----------------------------------------------------------------------------------------------- shutdown

  /** Ends every session once, whoever asks first; the same promise for every caller. */
  shutdown(reason: string): Promise<void> {
    this.#isDown = true;
    const why = reason === 'eof' || reason === 'disconnected' ? 'disconnected' : 'shutdown';
    this.#down ??= this.#shutdown(why);
    return this.#down;
  }

  async #shutdown(why: 'shutdown' | 'disconnected'): Promise<void> {
    this.#lifetime.abort();
    await Promise.all([...this.#handles.values()].map((h) => this.#endSession(h, why)));
    if (this.#composing.size > 0) {
      let timer: unknown;
      const grace = new Promise<void>((r) => {
        timer = this.#clock.setTimeout(r, SHUTDOWN_GRACE_MS);
      });
      await Promise.race([Promise.allSettled([...this.#composing]), grace]);
      this.#clock.clearTimeout(timer);
    }
    // a compose that finished while we waited is disposed by its own continuation; anything adopted since is closed
    await Promise.all([...this.#handles.values()].map((h) => this.#endSession(h, why)));
  }
}
