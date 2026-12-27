// SPDX-License-Identifier: Apache-2.0
//
// Shared by the tests of the app-server core (and Tasks 13-16): a real `RpcPeer` wired to an `AppServer`, a clock that
// moves only when told, and a fake `Runtime` that holds a "lock" like the session store does. Nothing here is imported
// by the shipped program.
import {
  PermissionEngine,
  SessionError,
  createDisplay,
  createRedactor,
  emptyRules,
  type ApprovalMode,
  type HistoryTrace,
  type McpServerStatus,
  type Redactor,
} from '@frapto/agent-core';
import type { AgentDeps, AgentState, SessionWriter, Workspace } from '@frapto/agent-core';
import {
  RpcPeer,
  serverMethodSpecs,
  type PeerClock,
  type PeerFatalReason,
} from '@frapto/app-server-protocol';
import type { ChatMessage } from '@frapto/relay-client';
import type { RelayConnection } from '@frapto/relay-client';
import { makeTempDir } from '@frapto/relay-testkit';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Runtime } from '../compose.ts';
import {
  AppServer,
  SERVER_HANDLER_TIMEOUT_MS,
  SERVER_PEER_LIMITS,
  type AppServerOptions,
  type ComposeRequest,
} from './server.ts';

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

/** Lets every already-resolved promise chain (and the next macrotask of file I/O) run. */
export async function settle(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setImmediate(r));
}

/** Waits (in real turns of the event loop, so file I/O can finish) until `cond` holds; fails when it never does. */
export async function until(cond: () => boolean, what = 'condition'): Promise<void> {
  // the 10 s is only how long a broken test takes to fail; a passing test never waits for it
  const giveUp = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > giveUp) throw new Error(`never became true: ${what}`);
    await new Promise<void>((r) => setTimeout(r, 1));
  }
}

export function deferred<T = unknown>(): {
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

// ------------------------------------------------------------------------------------------- the fake runtime

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** A well-formed session id made from a number (the tests need ids they can predict). */
export function sid(n: number): string {
  let out = '';
  let x = n + 1;
  for (let i = 0; i < 16; i++) {
    out += BASE32[x % 32];
    x = Math.floor(x / 32) + 7;
  }
  return `s_${out}`;
}

/** What the server needs of the MCP manager: its status and a way to hear of a change. Counts the listeners. */
export interface FakeMcp {
  status(): McpServerStatus[];
  onStatus(cb: (s: McpServerStatus[]) => void): () => void;
  /** Sets the status and tells every listener (what the manager does when a server changes state). */
  change(next: McpServerStatus[]): void;
  readonly listeners: number;
}

export function fakeMcp(initial: McpServerStatus[]): FakeMcp {
  let current = initial;
  const listeners = new Set<(s: McpServerStatus[]) => void>();
  return {
    status: () => current,
    onStatus(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    change(next) {
      current = next;
      for (const cb of [...listeners]) cb(next);
    },
    get listeners() {
      return listeners.size;
    },
  };
}

export interface FakeRuntime extends Runtime {
  /** How many times `dispose` ran (the lock is released by the first). */
  disposeCount: number;
  /** What compose does for a late MCP warning: the line joins `warnings` and the listeners are told. */
  tellMcp(line: string): void;
  /** How many listeners of late MCP warnings are registered. */
  mcpWarningListeners(): number;
}

export interface FakeRuntimeOptions {
  id: string;
  root: string;
  mode?: ApprovalMode;
  route?: string;
  warnings?: string[];
  history?: ChatMessage[];
  trace?: HistoryTrace;
  turn?: number;
  redact?: Redactor;
  onDispose?: () => void;
  /** `dispose` throws (after it has been counted). */
  disposeThrows?: boolean;
  /** Replaces parts of the deps (a real loop with a scripted model, tools and gate). */
  deps?: Partial<AgentDeps>;
  checkpointer?: Runtime['checkpointer'];
  reloadHistory?: Runtime['reloadHistory'];
  sessionAppend?: (r: unknown) => void;
  /** What compose gives: the sandbox of the session, the MCP manager and the promise of its start. */
  sandbox?: Runtime['sandbox'];
  mcp?: FakeMcp;
  mcpReady?: Promise<string[]>;
}

export function fakeRuntime(o: FakeRuntimeOptions): FakeRuntime {
  const redact = o.redact ?? createRedactor([]);
  const engine = new PermissionEngine({
    mode: o.mode ?? 'suggest',
    user: emptyRules(),
    project: emptyRules(),
    root: o.root,
    platform: 'linux',
    homes: ['/nonexistent-home'],
  });
  const state: AgentState = {
    history: o.history ?? [],
    turn: o.turn ?? 0,
    totalTokens: 0,
    tainted: false,
    ...(o.trace !== undefined ? { trace: o.trace } : {}),
  };
  const warningListeners = new Set<(line: string) => void>();
  const rt = {
    deps: { model: o.route ?? 'frapto/auto', ...o.deps } as unknown as AgentDeps,
    state,
    session: {
      id: o.id,
      close: () => undefined,
      append: (r: unknown) => o.sessionAppend?.(r),
    } as unknown as SessionWriter,
    checkpointer: o.checkpointer,
    reloadHistory: o.reloadHistory ?? (() => Promise.resolve({ ok: true, warnings: [] })),
    engine,
    redact,
    display: createDisplay(redact),
    workspace: { root: o.root } as unknown as Workspace,
    warnings: o.warnings ?? [],
    project: { trusted: false, ignoredAllowCount: 0 },
    disposeCount: 0,
    ...(o.sandbox !== undefined ? { sandbox: o.sandbox } : {}),
    ...(o.mcp !== undefined ? { mcp: o.mcp } : {}),
    ...(o.mcpReady !== undefined ? { mcpReady: o.mcpReady } : {}),
    onMcpWarning: (cb: (line: string) => void) => {
      warningListeners.add(cb);
      return () => void warningListeners.delete(cb);
    },
    tellMcp: (line: string) => {
      rt.warnings.push(line);
      for (const cb of [...warningListeners]) cb(line);
    },
    mcpWarningListeners: () => warningListeners.size,
    setApproval: (m: ApprovalMode) => engine.setMode(m),
    setRoute: (r: string) => {
      (rt.deps as { model: string }).model = r;
    },
    dispose: () => {
      rt.disposeCount++;
      if (rt.disposeCount === 1) o.onDispose?.();
      if (o.disposeThrows === true) throw new Error('dispose failed /secret/path');
    },
  } as unknown as FakeRuntime;
  return rt;
}

// ------------------------------------------------------------------------------------------------- the rig

export interface Reply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: { code: string; [k: string]: unknown } };
}

/** The fake session store behind `composeFor`: it holds one lock per open session, like `SessionWriter`. */
export interface FakeStore {
  /** Ids of sessions that exist, newest last, with the project root they belong to. */
  stored: { id: string; root: string }[];
  /** Ids whose lock is held by a live runtime. */
  locks: Set<string>;
  calls: ComposeRequest[];
  built: FakeRuntime[];
  /** Replace to change what the next compose does. */
  next: ((req: ComposeRequest, n: number) => Promise<Runtime>) | undefined;
  /** Warnings / history / mode that the default compose gives its runtime. */
  defaults: Partial<FakeRuntimeOptions>;
  /** More options of the runtime, made per compose (it receives the approver the server gave). */
  scenario: ((req: ComposeRequest) => Partial<FakeRuntimeOptions>) | undefined;
  /** Runtimes that were built and not yet disposed. */
  live(): FakeRuntime[];
}

export interface Rig {
  server: AppServer;
  peer: RpcPeer;
  clock: FakeClock;
  store: FakeStore;
  /** A real, empty project directory (real path). */
  workspace: string;
  /** More project directories (real paths). */
  project(name: string): string;
  base: string;
  env: { FRAPTO_HOME: string; LANG: string };
  home: string;
  /** Everything the peer wrote, in order. */
  out: Record<string, unknown>[];
  fatal: PeerFatalReason[];
  /** What the server said on stderr. */
  stderr: string[];
  /** The outbox gave up on a client that stopped reading. */
  overflow: string[];
  /** Every approval answer that was audited. */
  audits: Record<string, unknown>[];
  call(method: string, params?: unknown): Promise<Reply>;
  /** Sends a line as is (a hostile client). */
  line(text: string): void;
  init(): Promise<Reply>;
  /** `initialize` and `session.start` in the workspace; returns the session id. */
  open(extra?: Record<string, unknown>): Promise<string>;
  cleanup(): void;
}

export interface RigOptions {
  maxSessions?: number;
  discover?: AppServerOptions['discover'];
  version?: string;
  redact?: Redactor;
  noHandlerTimeout?: boolean;
  /** More options of the server (the outbox, the exit seam, the audit, stderr). */
  server?: Partial<AppServerOptions>;
}

export function makeRig(over: RigOptions = {}): Rig {
  const base = realpathSync(makeTempDir('frapto-appserver-test-'));
  const home = join(base, 'user-home');
  const fraptoHome = join(base, 'frapto-home');
  const workspace = join(base, 'project');
  for (const d of [home, fraptoHome, workspace]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const env = { FRAPTO_HOME: fraptoHome, LANG: 'en_US.UTF-8' };
  const clock = new FakeClock();
  const redact = over.redact ?? createRedactor([]);

  const store: FakeStore = {
    stored: [],
    locks: new Set(),
    calls: [],
    built: [],
    next: undefined,
    defaults: {},
    scenario: undefined,
    live: () => store.built.filter((r) => r.disposeCount === 0),
  };
  let serial = 0;
  const defaultCompose = (req: ComposeRequest): Promise<Runtime> => {
    let id: string;
    if (req.resume === undefined) {
      id = sid(++serial);
      store.stored.push({ id, root: req.cwd });
    } else if (req.resume === 'latest') {
      const mine = store.stored.filter((s) => s.root === req.cwd);
      const last = mine[mine.length - 1];
      if (last === undefined) throw new SessionError('not_found', 'there is no session yet');
      id = last.id;
    } else {
      id = req.resume;
      if (!store.stored.some((s) => s.id === id && s.root === req.cwd))
        throw new SessionError('not_found', `no session ${id} at ${req.cwd}`);
    }
    if (store.locks.has(id))
      throw new SessionError('in_use', `another frapto process is using ${id}`);
    store.locks.add(id);
    const rt = fakeRuntime({
      id,
      root: req.cwd,
      mode: req.approvalMode ?? 'suggest',
      ...(req.route !== undefined ? { route: req.route } : {}),
      redact,
      ...store.defaults,
      ...(store.scenario?.(req) ?? {}),
      onDispose: () => store.locks.delete(id),
    });
    store.built.push(rt);
    return Promise.resolve(rt);
  };

  const out: Record<string, unknown>[] = [];
  const fatal: PeerFatalReason[] = [];
  const stderr: string[] = [];
  const overflow: string[] = [];
  const audits: Record<string, unknown>[] = [];
  const waiters = new Map<number, (m: Record<string, unknown>) => void>();
  let nextId = 0;
  const ref: { server?: AppServer } = {};
  const peer = new RpcPeer({
    role: 'server',
    write: (msg) => {
      const m = msg as Record<string, unknown>;
      out.push(m);
      const id = m['id'];
      if (typeof id === 'number') waiters.get(id)?.(m);
      return 'written';
    },
    onRequest: (method, params, ctx) => ref.server!.handle(method, params, ctx),
    onNotification: () => undefined,
    limits: SERVER_PEER_LIMITS,
    onFatal: (r) => fatal.push(r),
    methods: serverMethodSpecs(),
    notifications: new Map(),
    clock,
    ...(over.noHandlerTimeout === true ? {} : { handlerTimeoutMs: SERVER_HANDLER_TIMEOUT_MS }),
  });
  const server = new AppServer({
    peer,
    env,
    home,
    version: over.version ?? '9.8.7',
    composeFor: (req) => {
      store.calls.push(req);
      const n = store.calls.length;
      try {
        return store.next !== undefined ? store.next(req, n) : defaultCompose(req);
      } catch (e) {
        return Promise.reject(e);
      }
    },
    limits: { maxSessions: over.maxSessions ?? 8, approvalTimeoutMs: 600_000 },
    redact,
    clock,
    ...(over.discover !== undefined ? { discover: over.discover } : {}),
    stderr: (l) => void stderr.push(l),
    onFatal: (r) => void overflow.push(r),
    audit: (e) => void audits.push(e as unknown as Record<string, unknown>),
    checkNotifications: true,
    ...over.server,
  });

  ref.server = server;
  const call = (method: string, params: unknown = {}): Promise<Reply> => {
    const id = ++nextId;
    const p = new Promise<Reply>((resolve) => {
      waiters.set(id, (m) => {
        waiters.delete(id);
        if ('error' in m) resolve({ ok: false, error: m['error'] as NonNullable<Reply['error']> });
        else resolve({ ok: true, result: m['result'] as Record<string, unknown> });
      });
    });
    peer.receive({ kind: 'line', text: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
    return p;
  };
  const init = (): Promise<Reply> =>
    call('initialize', { protocolVersion: 1, clientInfo: { name: 'test', version: '1' } });
  const projects: string[] = [];
  const rig: Rig = {
    server,
    peer,
    clock,
    store,
    workspace,
    project(name) {
      const dir = join(base, name);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      projects.push(dir);
      return realpathSync(dir);
    },
    base,
    env,
    home,
    out,
    fatal,
    stderr,
    overflow,
    audits,
    call,
    line: (text) => peer.receive({ kind: 'line', text }),
    init,
    async open(extra = {}) {
      const a = await init();
      if (!a.ok) throw new Error('initialize failed');
      const r = await call('session.start', { cwd: workspace, ...extra });
      if (!r.ok) throw new Error(`session.start failed ${JSON.stringify(r.error)}`);
      return r.result!['sessionId'] as string;
    },
    cleanup() {
      peer.close('test');
      rmSync(base, { recursive: true, force: true });
    },
  };
  return rig;
}

/** A connection like discovery makes one: the token a Secret, an address that may carry more than a host. */
export function fakeConnection(o: {
  baseUrl: string;
  token: string;
  source?: 'env' | 'file';
}): RelayConnection {
  const token = {
    reveal: () => o.token,
    toString: () => '[redacted]',
  } as unknown as RelayConnection['token'];
  return { baseUrl: o.baseUrl, token, source: o.source ?? 'file', warnings: [] };
}
