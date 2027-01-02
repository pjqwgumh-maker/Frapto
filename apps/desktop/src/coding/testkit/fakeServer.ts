// SPDX-License-Identifier: Apache-2.0
//
// A fake `frapto app-server` for tests, in the same process as the code under test: the far end of a `Transport` that speaks
// the real wire protocol, scripted (script.ts). It is built from the protocol package's own parts, not beside it: the lines
// are read with the real `LineSplitter`, the JSON-RPC envelope, ids, in-flight limits and error table are the real `RpcPeer`
// (role `server`), the params of every request are checked with the real schemas before a handler runs, and every frame the
// fake writes is checked with the same schemas again (conformance.ts) unless the script said it is wrong on purpose.
//
// What is deterministic here: no timer and no clock reading. Time enters only as the `clock` the test passes (the approval
// timeout) and as gates the test opens. What is NOT the real thing: there is no agent loop, no model, no files; what a
// turn says is the script. The cross-check against the real server (apps/cli fakeServer.crosscheck.test.ts) is where the
// two are compared.
//
// It runs in a WebView's test runner and in Node alike: no `node:` import, no Node global.
import {
  createMemoryTransportPair,
  type ApprovalDecision,
  type Transport,
  type TransportCloseInfo,
} from '@frapto/app-server-client';
import {
  LineSplitter,
  MAX_CONSECUTIVE_PROTOCOL_ERRORS,
  MAX_INFLIGHT_REQUESTS,
  MAX_JSON_DEPTH,
  MAX_LINE_BYTES_IN,
  MAX_LINE_BYTES_OUT,
  MAX_PENDING_SERVER_REQUESTS,
  RPC_ERRORS,
  RpcClosedError,
  RpcError,
  RpcPeer,
  RpcTimeoutError,
  SERVER_REQUESTS,
  isSendTextWithinLimit,
  negotiateVersion,
  serverMethodSpecs,
  validate,
  type LineEvent,
  type MethodSpec,
  type PeerClock,
  type RpcId,
} from '@frapto/app-server-protocol';
import { Conformance } from './conformance';
import { EXAMPLE_APPROVAL, EXAMPLE_RESULTS } from './examples';
import {
  CANCELLED_PREVIEW,
  DEFAULT_TURN,
  Failure,
  Malformed,
  SILENCE,
  sessionIdAt,
  type HandlerContext,
  type ServerScript,
  type Step,
} from './script';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const clone = <T>(v: T): T => structuredClone(v);

/** A frame a client sent, parsed (what the client's own test kit calls a Frame). */
export interface Frame {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** How one approval ended, for a test to read: what the client said, and what the server made of it. */
export interface ApprovalLog {
  approvalId: string;
  /** The client's word (absent: it never answered). */
  said: ApprovalDecision | undefined;
  /** `cancelled` (interrupt, close, disconnect) or what counts: `approve_always` only when it could be remembered. */
  effective: 'approve' | 'reject' | 'approve_always' | 'cancelled';
}

export interface FakeServerOptions {
  /** The clock of the approval timeout. Default: the real one (an approval waits 10 minutes, so no test meets it). */
  clock?: PeerClock;
}

export interface FakeServer {
  /** The CLIENT's end: hand it to `AppServerClient.connect` (or to anything that takes a Transport). */
  readonly transport: Transport;
  /** Every frame the client sent, parsed, in order. */
  readonly calls: Frame[];
  /** Every line the fake wrote (JSON text without its newline), in order, deliberate ones included. */
  readonly lines: string[];
  /** What the fake did that the protocol forbids and the script did not ask for. Tests require it empty. */
  readonly violations: string[];
  /** How many frames were wrong on purpose (`malformed`, `raw`, a seq given as the third argument of `note`). */
  readonly deliberate: number;
  /** How each approval ended, in the order they were asked. */
  readonly approvals: ApprovalLog[];
  /** A notification of a session with the next `seq`; returns the `seq` used. `seq` in `o` (or `deliberate`) is on purpose. */
  pushNotification(
    sessionId: string,
    method: string,
    params?: Record<string, unknown>,
    o?: { seq?: number; deliberate?: boolean },
  ): number;
  /** Asks the client to approve; resolves with its word (anything but one of the three is `reject`). Defaults are the protocol's example. */
  requestApproval(
    params: Partial<Record<string, unknown>> & { sessionId: string },
  ): Promise<ApprovalDecision>;
  /** Exactly these bytes, and a newline unless `bare`. Wrong on purpose. */
  emitRaw(data: string | Uint8Array, bare?: boolean): void;
  /** Stops delivering bytes to the client (they wait); `release` lets them go, in order. */
  hold(): void;
  release(): void;
  /** Opens a gate of a turn (`gate(name)` in a script); idempotent; may come before the turn gets there. */
  open(name: string): void;
  /** The turn is waiting at this gate now. */
  gateWaiting(name: string): boolean;
  /** The process dies: the client's transport closes with `exit` and `code`. Only the first end counts. */
  crash(o?: { code?: number }): void;
  /** The client closed its end (or the process ended): nothing more is written. */
  readonly ended: boolean;
}

/** Notifications that are not part of a turn (no `turn` member). */
const NO_TURN = new Set(['approval.cancelled', 'mcp.status', 'session.warning', 'session.closed']);

interface Run {
  readonly ac: AbortController;
  readonly turn: number;
  reason: 'interrupt' | 'session_closed' | 'shutdown' | 'disconnected';
  finished: boolean;
  readonly done: Promise<void>;
  resolveDone(): void;
  toolCalls: number;
  denied: number;
  decision: 'approved' | 'rejected' | undefined;
  streamed: string;
  readonly live: Map<string, string>;
}

interface SessionState {
  id: string;
  turns: number;
  sends: number;
  run: Run | undefined;
  closed: boolean;
}

/** The client's end of the pipe: the same Transport, except that a process that dies says `exit` (with its code). */
class ClientEnd implements Transport {
  #override: TransportCloseInfo | undefined;
  readonly #inner: Transport;
  constructor(inner: Transport) {
    this.#inner = inner;
  }
  write(chunk: Uint8Array): boolean {
    // a jsdom TextEncoder makes a Uint8Array of another realm, which the pipe would drop: copy into this realm's
    return this.#inner.write(new Uint8Array(chunk));
  }
  onData(cb: (chunk: Uint8Array) => void): void {
    this.#inner.onData(cb);
  }
  onClose(cb: (info: TransportCloseInfo) => void): void {
    this.#inner.onClose((info) => cb(this.#override ?? info));
  }
  onDrain(cb: () => void): void {
    this.#inner.onDrain(cb);
  }
  close(): void {
    this.#inner.close();
  }
  endWith(info: TransportCloseInfo): void {
    this.#override ??= info;
  }
}

/** A string of the marker the handlers use to say "write this value as it is" (the peer copies plain data only). */
const MALFORMED = '__fake_malformed__';
const RAW_SEPARATORS = /[\u0085\u2028\u2029]/g;

export function createFakeServer(
  script: ServerScript = {},
  options: FakeServerOptions = {},
): FakeServer {
  const conf = new Conformance();
  const [clientInner, serverEnd] = createMemoryTransportPair();
  const clientEnd = new ClientEnd(clientInner);
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const calls: Frame[] = [];
  const lines: string[] = [];
  const approvals: ApprovalLog[] = [];
  const sessions = new Map<string, SessionState>();
  const seqs = new Map<string, number>();
  const malformedValues = new Map<number, unknown>();
  const afterWrite = new Map<RpcId, () => void>();
  const gates = new Map<string, { promise: Promise<void>; open: () => void; waiting: boolean }>();
  const maxSessions = script.maxSessions ?? 8;
  let deliberate = 0;
  let deliberateNow = false;
  let ended = false;
  let initialized = false;
  let down = false;
  let holding = false;
  let approvalCount = 0;
  let sessionCount = 0;
  let malformedCount = 0;
  const held: Uint8Array[] = [];

  // ---------- bytes out ----------

  // the pipe accepts only this realm's Uint8Array (a jsdom TextEncoder makes another one): copy into it
  const put = (piece: Uint8Array): void => {
    const own = new Uint8Array(piece);
    if (holding) held.push(own);
    else serverEnd.write(own);
  };
  const writeBytes = (bytes: Uint8Array): void => {
    if (ended) return;
    const n = script.chunkBytes;
    if (n === undefined || n >= bytes.length) return put(bytes);
    for (let i = 0; i < bytes.length; i += n) put(bytes.slice(i, i + n));
  };
  const writeFrame = (msg: unknown): 'written' | 'too_large' | 'unserializable' | 'closed' => {
    if (ended) return 'closed';
    let json: string | undefined;
    try {
      json = JSON.stringify(msg);
    } catch {
      return 'unserializable';
    }
    if (typeof json !== 'string') return 'unserializable';
    lines.push(json);
    const text = json.replace(
      RAW_SEPARATORS,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    const bytes = enc.encode(`${text}\n`);
    if (bytes.length - 1 > MAX_LINE_BYTES_OUT) {
      if (!deliberateNow) conf.faults.push('frame: a line longer than MAX_LINE_BYTES_OUT');
    }
    writeBytes(bytes);
    return 'written';
  };

  // ---------- the peer ----------

  const specs = new Map<string, MethodSpec>();
  // results are not checked by the peer: the fake's own check (conformance.ts) says whether they fit, and a script may
  // answer with something wrong on purpose
  for (const [name, spec] of serverMethodSpecs()) specs.set(name, { params: spec.params });

  const peer: RpcPeer = new RpcPeer({
    role: 'server',
    write: (msg) => {
      let m: unknown = msg;
      let wrong = deliberateNow;
      if (isObj(m) && isObj(m['result']) && typeof m['result'][MALFORMED] === 'number') {
        m = { ...m, result: malformedValues.get(m['result'][MALFORMED] as number) };
        wrong = true;
      }
      if (wrong) {
        deliberate++;
        conf.observeDeliberate(m);
      } else conf.check(m);
      const was = deliberateNow;
      deliberateNow = wrong;
      const r = writeFrame(m);
      deliberateNow = was;
      if (isObj(m) && m['id'] !== undefined && m['method'] === undefined) {
        const id = m['id'] as RpcId;
        const next = afterWrite.get(id);
        if (next !== undefined) {
          afterWrite.delete(id);
          queueMicrotask(next);
        }
      }
      return r === 'written' ? 'written' : r === 'closed' ? 'closed' : r;
    },
    onRequest: (method, params, ctx) => onRequest(method, params as Obj, ctx),
    onNotification: () => undefined,
    limits: {
      maxInflight: MAX_INFLIGHT_REQUESTS,
      maxPendingOutbound: MAX_PENDING_SERVER_REQUESTS,
      maxConsecutiveErrors: MAX_CONSECUTIVE_PROTOCOL_ERRORS,
    },
    // a broken connection ends the process with 5, as the real one does
    onFatal: () => endProcess({ code: 5 }),
    newId: (() => {
      let n = 0;
      return () => `s:fake:${++n}`;
    })(),
    methods: specs,
    notifications: new Map(),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  });

  // ---------- bytes in ----------

  const splitter = new LineSplitter({ maxLineBytes: MAX_LINE_BYTES_IN, maxDepth: MAX_JSON_DEPTH });
  serverEnd.onData((chunk) => {
    try {
      if (ended) return;
      for (const ev of splitter.push(chunk) as LineEvent[]) {
        if (ev.kind === 'line') {
          try {
            calls.push(JSON.parse(ev.text) as Frame);
          } catch {
            // not JSON: the peer answers it (-32700); a test reads that answer, not this list
          }
        }
        peer.receive(ev);
      }
    } catch {
      // a fault of the fake itself must not break the pipe; the conformance list is where it shows
    }
  });
  serverEnd.onClose(() => {
    // the client ended its side (or we did): end of input is the end of the process
    endProcess(undefined);
  });

  // ---------- the end ----------

  function endProcess(info: { code?: number } | undefined): void {
    if (ended) return;
    ended = true;
    if (info !== undefined)
      clientEnd.endWith(
        info.code === undefined ? { reason: 'exit' } : { reason: 'exit', code: info.code },
      );
    for (const s of sessions.values()) {
      if (s.run !== undefined) {
        s.run.reason = info === undefined ? 'disconnected' : 'shutdown';
        s.run.ac.abort();
      }
    }
    peer.close(info === undefined ? 'eof' : 'exit');
    for (const g of gates.values()) g.open();
    serverEnd.close();
  }

  // ---------- notifications ----------

  function notify(sid: string, method: string, params: Obj, explicitSeq?: number): number {
    const last = seqs.get(sid) ?? 0;
    const n = method === 'mcp.status' ? Math.max(last, 1) : (explicitSeq ?? last + 1);
    if (method !== 'mcp.status') seqs.set(sid, n);
    const wrong = explicitSeq !== undefined;
    deliberateNow = wrong;
    try {
      peer.notify(method, { sessionId: sid, seq: n, ...params });
    } finally {
      deliberateNow = false;
    }
    return n;
  }

  function emitRaw(data: string | Uint8Array, bare = false): void {
    if (ended) return;
    const body = typeof data === 'string' ? enc.encode(data) : data;
    const bytes = bare ? body : new Uint8Array([...body, 0x0a]);
    deliberate++;
    lines.push(typeof data === 'string' ? data : dec.decode(body));
    writeBytes(bytes);
  }

  // ---------- answering ----------

  const bad = (dataCode: string): RpcError =>
    new RpcError(RPC_ERRORS.invalidParams, { code: dataCode });

  async function answer<T>(
    entry: unknown,
    fallback: () => T,
    params: Obj,
    ctx: HandlerContext,
  ): Promise<unknown> {
    let v: unknown = entry === undefined ? fallback() : entry;
    if (typeof v === 'function')
      v = await (v as (p: Obj, c: HandlerContext) => unknown)(params, ctx);
    if (v instanceof Failure)
      throw new RpcError(v.code, v.dataCode === undefined ? undefined : { code: v.dataCode });
    if (v === SILENCE) return new Promise<never>(() => undefined);
    if (v instanceof Malformed) {
      const k = ++malformedCount;
      malformedValues.set(k, v.value);
      return { [MALFORMED]: k };
    }
    return v;
  }

  const lookup = (id: unknown): SessionState => {
    const s = typeof id === 'string' ? sessions.get(id) : undefined;
    if (s === undefined) throw new RpcError(RPC_ERRORS.unknownSession, { code: 'unknown_session' });
    if (s.closed) throw new RpcError(RPC_ERRORS.sessionClosed, { code: 'session_closed' });
    return s;
  };

  function register(result: unknown): void {
    if (!isObj(result) || typeof result['sessionId'] !== 'string') return;
    const id = result['sessionId'];
    if (!sessions.has(id))
      sessions.set(id, { id, turns: 0, sends: 0, run: undefined, closed: false });
    conf.openSession(id);
    if (!seqs.has(id)) seqs.set(id, 0);
  }

  const openCount = (): number => [...sessions.values()].filter((s) => !s.closed).length;

  function checkStart(p: Obj): void {
    if (p['approvalMode'] === 'full-auto' && p['confirmFullAuto'] !== true)
      throw bad('confirm_full_auto');
    if (p['cwd'] === '/') throw bad('bad_cwd');
    if (openCount() >= maxSessions)
      throw new RpcError(RPC_ERRORS.tooManySessions, { code: 'too_many_sessions' });
  }

  async function onRequest(method: string, p: Obj, ctx: HandlerContext): Promise<unknown> {
    conf.expectAnswer(ctx.id, method);
    if (down) throw new RpcError(RPC_ERRORS.shuttingDown, { code: 'shutting_down' });
    if (!initialized && method !== 'initialize') throw new RpcError(RPC_ERRORS.notInitialized);
    switch (method) {
      case 'initialize': {
        const verdict = negotiateVersion(p['protocolVersion'] as number);
        if (!verdict.ok) throw new RpcError(verdict.code, verdict.data);
        if (initialized)
          throw new RpcError(RPC_ERRORS.invalidRequest, { code: 'already_initialized' });
        initialized = true;
        return answer(
          script.initialize,
          () => {
            const r = clone(EXAMPLE_RESULTS.initialize) as unknown as {
              limits: { maxSessions: number };
            };
            r.limits.maxSessions = maxSessions;
            return r;
          },
          p,
          ctx,
        );
      }
      case 'shutdown': {
        const r = await answer(script.shutdown, () => ({}), p, ctx);
        down = true;
        afterWrite.set(ctx.id, () => {
          for (const s of sessions.values()) {
            if (s.run !== undefined) {
              s.run.reason = 'shutdown';
              s.run.ac.abort();
            }
          }
          endProcess({ code: 0 });
        });
        return r;
      }
      case 'session.start': {
        checkStart(p);
        const r = await answer(
          script['session.start'],
          () => ({
            ...clone(EXAMPLE_RESULTS['session.start']),
            sessionId: (script.sessionIds ?? [])[sessionCount] ?? sessionIdAt(sessionCount),
            cwd: p['cwd'],
            approvalMode: p['approvalMode'] ?? 'suggest',
            route: p['route'] ?? 'frapto/auto',
          }),
          p,
          ctx,
        );
        sessionCount++;
        register(r);
        return r;
      }
      case 'session.resume': {
        checkStart(p);
        const r = await answer(
          script['session.resume'],
          () => ({
            ...clone(EXAMPLE_RESULTS['session.resume']),
            sessionId:
              p['sessionId'] === 'latest'
                ? ((script.sessionIds ?? [])[0] ?? sessionIdAt(0))
                : p['sessionId'],
            cwd: p['cwd'],
            approvalMode: p['approvalMode'] ?? 'suggest',
            route: p['route'] ?? 'frapto/auto',
          }),
          p,
          ctx,
        );
        register(r);
        return r;
      }
      case 'session.list':
        return answer(script['session.list'], () => clone(EXAMPLE_RESULTS['session.list']), p, ctx);
      case 'config.get':
        return answer(script['config.get'], () => clone(EXAMPLE_RESULTS['config.get']), p, ctx);
      case 'trust.get':
        return answer(script['trust.get'], () => clone(EXAMPLE_RESULTS['trust.get']), p, ctx);
      case 'trust.grant':
        // off unless the person's own configuration turns it on: never in a test of the page
        return answer(
          script['trust.grant'],
          () => {
            throw new RpcError(RPC_ERRORS.methodNotFound, { code: 'disabled' });
          },
          p,
          ctx,
        );
      case 'session.send': {
        const s = lookup(p['sessionId']);
        const text = p['text'] as string;
        if (!isSendTextWithinLimit(text)) throw bad('text_too_long');
        if (text.includes('\0')) throw bad('bad_text');
        if (text.trim() === '') throw bad('empty_text');
        if (s.run !== undefined)
          throw new RpcError(RPC_ERRORS.turnInProgress, { code: 'turn_in_progress' });
        const turn = s.turns + 1;
        const run = newRun(turn);
        s.run = run;
        let r: unknown;
        try {
          r = await answer(script['session.send'], () => ({ turn }), p, ctx);
        } catch (e) {
          s.run = undefined;
          throw e;
        }
        if (isObj(r) && typeof r[MALFORMED] === 'number') {
          s.run = undefined;
          return r;
        }
        s.turns = turn;
        const steps =
          (script.turns ?? [])[Math.min(s.sends, (script.turns?.length ?? 1) - 1)] ?? DEFAULT_TURN;
        s.sends++;
        // the answer is written before the first notification of its turn (as the real server does)
        afterWrite.set(ctx.id, () => void runTurn(s, run, steps));
        return r;
      }
      case 'session.interrupt': {
        const s = lookup(p['sessionId']);
        return answer(
          script['session.interrupt'],
          () => {
            const active = s.run !== undefined && !s.run.finished;
            if (active && s.run !== undefined) {
              s.run.reason = 'interrupt';
              s.run.ac.abort();
            }
            return { interrupted: active };
          },
          p,
          ctx,
        );
      }
      case 'session.undo': {
        const s = lookup(p['sessionId']);
        return answer(
          script['session.undo'],
          () => {
            const base = clone(EXAMPLE_RESULTS['session.undo']) as unknown as Obj;
            if (s.run !== undefined)
              return {
                ...base,
                status: 'turn_in_progress',
                restored: [],
                removed: [],
                conflicts: [],
                outside: [],
                needsConfirmation: [],
                fullyUndone: false,
              };
            if (s.turns === 0)
              return {
                ...base,
                status: 'nothing',
                restored: [],
                removed: [],
                conflicts: [],
                outside: [],
                needsConfirmation: [],
                fullyUndone: true,
              };
            return base;
          },
          p,
          ctx,
        );
      }
      case 'session.compact': {
        const s = lookup(p['sessionId']);
        if (s.run !== undefined)
          throw new RpcError(RPC_ERRORS.turnInProgress, { code: 'turn_in_progress' });
        return answer(
          script['session.compact'],
          () => clone(EXAMPLE_RESULTS['session.compact']),
          p,
          ctx,
        );
      }
      case 'session.setApproval': {
        lookup(p['sessionId']);
        if (p['mode'] === 'full-auto' && p['confirmFullAuto'] !== true)
          throw bad('confirm_full_auto');
        return answer(script['session.setApproval'], () => ({ mode: p['mode'] }), p, ctx);
      }
      case 'session.setRoute': {
        lookup(p['sessionId']);
        return answer(script['session.setRoute'], () => ({ route: p['route'] }), p, ctx);
      }
      case 'session.close': {
        const s = lookup(p['sessionId']);
        const run = s.run;
        if (run !== undefined) {
          run.reason = 'session_closed';
          run.ac.abort();
        }
        s.closed = true;
        const r = await answer(script['session.close'], () => ({}), p, ctx);
        afterWrite.set(ctx.id, () => {
          void (async () => {
            if (run !== undefined) await run.done;
            if (!ended) notify(s.id, 'session.closed', { reason: 'closed' });
          })();
        });
        return r;
      }
      default:
        throw new RpcError(RPC_ERRORS.methodNotFound);
    }
  }

  // ---------- a turn ----------

  function newRun(turn: number): Run {
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    return {
      ac: new AbortController(),
      turn,
      reason: 'interrupt',
      finished: false,
      done,
      resolveDone,
      toolCalls: 0,
      denied: 0,
      decision: undefined,
      streamed: '',
      live: new Map(),
    };
  }

  function emitNote(s: SessionState, run: Run, step: Extract<Step, { do: 'note' }>): void {
    if (ended) return;
    const known = !NO_TURN.has(step.method);
    const params: Obj = { ...(known ? { turn: run.turn } : {}), ...clone(step.params) };
    const call = params['toolCallId'];
    switch (step.method) {
      case 'tool.proposed':
        run.toolCalls++;
        if (typeof call === 'string') run.live.set(call, String(params['tool']));
        break;
      case 'tool.completed':
        if (typeof call === 'string') run.live.delete(call);
        break;
      case 'message.delta':
        if (typeof params['text'] === 'string') run.streamed += params['text'];
        break;
      case 'message.completed':
        run.streamed = '';
        break;
      case 'turn.completed':
        Object.assign(params, {
          usage: { promptTokens: 10, completionTokens: 5 },
          toolCalls: run.toolCalls,
          deniedCount: run.denied,
          ...clone(step.params),
          turn: run.turn,
        });
        break;
    }
    notify(s.id, step.method, params, step.seq);
  }

  /** `approval.request` and what follows it. Returns `aborted` when the turn was stopped while the person was asked. */
  async function ask(
    s: SessionState,
    run: Run,
    step: Extract<Step, { do: 'ask' }>,
  ): Promise<'ok' | 'aborted' | 'dead'> {
    const params: Obj = {
      ...clone(EXAMPLE_APPROVAL.params),
      sessionId: s.id,
      approvalId: nextApprovalId(),
      turn: run.turn,
      ...clone(step.params),
    };
    const approvalId = params['approvalId'] as string;
    const log: ApprovalLog = { approvalId, said: undefined, effective: 'cancelled' };
    approvals.push(log);
    let said: ApprovalDecision | undefined;
    let timedOut = false;
    let invalid = false;
    try {
      const raw: unknown = await peer.request('approval.request', params, {
        timeoutMs: params['timeoutMs'] as number,
        signal: run.ac.signal,
      });
      const v = validate(SERVER_REQUESTS['approval.request'].result, raw);
      if (v.ok) said = v.value.decision;
      else invalid = true;
    } catch (e) {
      conf.approvalEnded(approvalId);
      if (run.ac.signal.aborted || e instanceof RpcClosedError) {
        if (ended || e instanceof RpcClosedError) return 'dead';
        notify(s.id, 'approval.cancelled', { approvalId, reason: run.reason });
        // as the real server: a question that ended without an answer counts as rejected, and says so
        run.denied++;
        emitNote(s, run, {
          do: 'note',
          method: 'approval.resolved',
          params: { toolCallId: params['toolCallId'], approvalId, decision: 'reject' },
        });
        return 'aborted';
      }
      if (e instanceof RpcTimeoutError) timedOut = true;
      else invalid = true; // the client answered with an error: nobody approved
    }
    conf.approvalEnded(approvalId);
    if (timedOut) notify(s.id, 'approval.cancelled', { approvalId, reason: 'timeout' });
    const effective = settleDecision(said, params['canRemember'] === true && !invalid);
    log.said = said;
    log.effective = effective;
    if (effective === 'reject') run.denied++;
    run.decision = effective === 'reject' ? 'rejected' : 'approved';
    emitNote(s, run, {
      do: 'note',
      method: 'approval.resolved',
      params: { toolCallId: params['toolCallId'], approvalId, decision: effective },
    });
    return 'ok';
  }

  function settleDecision(
    said: ApprovalDecision | undefined,
    canRemember: boolean,
  ): 'approve' | 'reject' | 'approve_always' {
    if (said === 'approve_always') return canRemember ? 'approve_always' : 'approve';
    return said === 'approve' ? 'approve' : 'reject';
  }

  function nextApprovalId(): string {
    approvalCount++;
    return `a:0123456789abcdef:${approvalCount}`;
  }

  async function steps(
    s: SessionState,
    run: Run,
    list: Step[],
  ): Promise<'ok' | 'aborted' | 'dead'> {
    for (const step of list) {
      if (ended) return 'dead';
      if (run.ac.signal.aborted) return 'aborted';
      let r: 'ok' | 'aborted' | 'dead' = 'ok';
      switch (step.do) {
        case 'note':
          emitNote(s, run, step);
          break;
        case 'ask':
          r = await ask(s, run, step);
          break;
        case 'when':
          r = await steps(s, run, run.decision === step.decision ? step.steps : step.otherwise);
          break;
        case 'hang':
          await aborted(run);
          r = ended ? 'dead' : 'aborted';
          break;
        case 'gate': {
          const g = gateOf(step.name);
          g.waiting = true;
          await Promise.race([g.promise, aborted(run)]);
          g.waiting = false;
          if (ended) r = 'dead';
          else if (run.ac.signal.aborted) r = 'aborted';
          break;
        }
        case 'raw':
          emitRaw(step.data, step.bare === true);
          break;
        case 'crash':
          endProcess(step.code === undefined ? {} : { code: step.code });
          r = 'dead';
          break;
      }
      if (r !== 'ok') return r;
    }
    return 'ok';
  }

  const aborted = (run: Run): Promise<void> =>
    new Promise<void>((resolve) => {
      if (run.ac.signal.aborted) resolve();
      else run.ac.signal.addEventListener('abort', () => resolve(), { once: true });
    });

  async function runTurn(s: SessionState, run: Run, list: Step[]): Promise<void> {
    try {
      const r = await steps(s, run, list);
      if (r === 'aborted' && !ended) {
        // what the loop does when a turn is stopped: the text so far, every open call closed, one turn.completed
        if (run.streamed !== '')
          emitNote(s, run, {
            do: 'note',
            method: 'message.completed',
            params: { text: run.streamed, partial: true },
          });
        for (const [id, name] of [...run.live])
          emitNote(s, run, {
            do: 'note',
            method: 'tool.completed',
            params: { toolCallId: id, tool: name, isError: true, preview: CANCELLED_PREVIEW },
          });
        emitNote(s, run, {
          do: 'note',
          method: 'turn.completed',
          params: { stopReason: 'aborted' },
        });
      }
    } finally {
      run.finished = true;
      if (s.run === run) s.run = undefined;
      run.resolveDone();
    }
  }

  function gateOf(name: string): { promise: Promise<void>; open: () => void; waiting: boolean } {
    let g = gates.get(name);
    if (g === undefined) {
      let open!: () => void;
      const promise = new Promise<void>((r) => {
        open = r;
      });
      g = { promise, open, waiting: false };
      gates.set(name, g);
    }
    return g;
  }

  // ---------- the handle ----------

  return {
    transport: clientEnd,
    calls,
    lines,
    violations: conf.faults,
    get deliberate(): number {
      return deliberate;
    },
    approvals,
    get ended(): boolean {
      return ended;
    },
    pushNotification(sessionId, method, params = {}, o) {
      return notify(
        sessionId,
        method,
        params,
        o?.seq ?? (o?.deliberate === true ? (seqs.get(sessionId) ?? 0) + 1 : undefined),
      );
    },
    async requestApproval(params) {
      const full: Obj = {
        ...clone(EXAMPLE_APPROVAL.params),
        approvalId: nextApprovalId(),
        ...params,
      };
      const approvalId = full['approvalId'] as string;
      const log: ApprovalLog = { approvalId, said: undefined, effective: 'cancelled' };
      approvals.push(log);
      let said: ApprovalDecision | undefined;
      try {
        const raw: unknown = await peer.request('approval.request', full, {
          timeoutMs: full['timeoutMs'] as number,
        });
        const v = validate(SERVER_REQUESTS['approval.request'].result, raw);
        if (v.ok) said = v.value.decision;
      } catch {
        // an error, a close or a timeout: nobody approved
      }
      conf.approvalEnded(approvalId);
      log.said = said;
      log.effective = settleDecision(said, full['canRemember'] === true);
      return said ?? 'reject';
    },
    emitRaw,
    hold() {
      holding = true;
    },
    release() {
      holding = false;
      for (const piece of held.splice(0)) if (!ended) serverEnd.write(piece);
    },
    open(name) {
      gateOf(name).open();
    },
    gateWaiting(name) {
      return gates.get(name)?.waiting === true;
    },
    crash(o) {
      endProcess(o?.code === undefined ? {} : { code: o.code });
    },
  };
}
