// SPDX-License-Identifier: Apache-2.0
//
// McpManager: the MCP servers of one session. It starts the servers of `cli.toml` (`[mcp.servers.*]`, the person's
// own file only), keeps one server's trouble from reaching another, hands the model their tools, and ends them.
//
// ISOLATION. Every server starts at once, with its own abort signal, its own startup deadline (start, handshake and
// listing together: `startup_timeout_ms`), its own flood limits and its own status. A server that cannot start, does
// not answer, speaks another protocol, sends garbage or floods is `failed` with ONE of a few codes and is ended;
// the others, the built-in tools and the agent go on. Nothing a server said is put in a status or a warning: they
// hold names the person wrote, tool names that passed the name check, counts and codes.
//
// WHAT A SERVER IS GIVEN.
//  - an environment of `buildChildEnv` (the allow list) + `env_passthrough` (copied by exact name) + the literal
//    `env` of its table, minus every `FRAPTO_*` (spawnServer adds the mark itself). Nothing is read from anywhere else.
//  - a working directory: `cwd = "private"` (default) is `<dataDir>/mcp/<name>/`, made 0700, refused when it or its
//    parent is a symlink or not ours; `cwd = "project"` is the project root, only when the table says so. That
//    directory is also the sandbox's writable root. The project root is passed to spawnServer as a directory a
//    program found by a bare name must not be in.
//  - the sandbox: with an ACTIVE sandbox (the self-test's word, the caller's `status`) and no `sandbox = "off"` the
//    server is started inside `sandbox.resolve(server, {root})`. `[mcp] require_sandbox` (or `[sandbox] mode =
//    "required"`) with no active sandbox starts NO server at all (nothing is created, no process, every server
//    `failed: sandbox_required`); a single server that cannot be sandboxed (`sandbox = "off"`, a refused profile, a
//    launcher that did not wrap it) is refused alone, never started plain. Not required and not sandboxed: it runs
//    with the person's full rights and the status and a `not_sandboxed` warning say so.
//
// WHAT IT TAKES FROM A SERVER. Tool definitions pass `sanitizeDefinition`; names are resolved ONCE over all servers
// together (`resolveNames`: a built-in's name, or a name two tools collapse to, drops the tool(s), never overrides);
// then the totals are applied in the ORDER OF THE CONFIGURATION (not of who answered first): at most 128 tools and
// 256 KiB of definitions in all. Every tool that is kept is PINNED: `pinnedHash(server, tool)` is the SHA-256 of
// its cleaned definition, taken once, at the start. `notifications/tools/list_changed` is counted and never acted
// on. What a server sends is limited per window (lines, characters, lines too long to read, list_changed): one over
// the limit and the server is stopped (`failed: protocol`).
//
// STOP. `stop()` closes every server (input closed, SIGTERM, SIGKILL: spawnServer's escalation), also when the
// start is still going on (it is aborted first and answers when its servers are gone), and is the same promise on
// every call. After `stop()` nothing starts.
//
// RECONNECT AND THE PINS (Task 11b). A server that was ready and ends by itself is `reconnecting`: its process
// group is stopped at once, and NOTHING restarts until a call needs it (lazy: no caller, no restart; a server that
// dies in a loop is bounded by its callers). A call that finds it `reconnecting` starts ONE attempt (calls that come
// meanwhile share it): it waits out the backoff (1 s, 2 s, 4 s: from the failure that made the attempt necessary,
// so a call long after the crash does not wait again), starts the server again through the same `#bring` as the
// first start (the same environment, sandbox, mark and directory), lists its tools and compares each definition's
// SHA-256 with the pin taken at the start. At most three attempts per ten minutes, successful or not (a server that
// dies after every reconnect is a storm too): the next need after that, or the third failure, makes the server
// `failed` for the session. A server that cannot be started in its sandbox again is `failed` at once: it is never
// started without the sandbox it had. A call waits for the attempt at most its own timeout and then answers a short
// error; the attempt goes on (it is the server's, not the call's) and `stop()` ends it.
//
// THE PINS are the definitions the person's session started with (the model was given exactly those tools) and are
// kept in memory only: they are never replaced. After a reconnect a tool whose definition (description or schema)
// differs, that no longer passes the definition check, or that is gone is BLOCKED ("definition changed"; counted in
// `status.blocked`) until a later reconnect lists it again with the pinned definition; a tool that is new is not
// added. Nothing re-approves a changed definition inside a session: the person starts a new one. `list_changed` is
// counted and never acted on (nothing is listed again), so a server cannot swap a definition while it keeps
// running either. A call on a connection that dies fails (`closed`: the outcome is unknown, the server may have
// done it) and is NEVER sent again by the manager.
//
import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { Clock, TimerHandle } from '../clock.js';
import { systemClock } from '../clock.js';
import { createRedactor } from '../redact.js';
import { buildChildEnv } from '../shell/env.js';
import type { ResolvedSandbox } from '../shell/sandbox.js';
import {
  killServerGroupsOf,
  ServerSpawnError,
  spawnServer,
  type ServerSpawnOptions,
} from '../shell/serverProcess.js';
import { sanitizeForTerminal } from '../terminal.js';
import type { SandboxStatus, Tool } from '../types.js';
import { McpClient, McpError, type McpTransport } from './client.js';
import { sanitizeDefinition, type McpToolDefinition } from './definition.js';
import {
  MAX_CONCURRENT_CALLS_PER_SERVER,
  MAX_DEFINITIONS_BYTES,
  MAX_SERVERS,
  MAX_TOOLS_PER_SERVER,
  MAX_TOOLS_TOTAL,
  MCP_FLOOD_MAX_BYTES,
  MCP_FLOOD_MAX_LINES,
  MCP_FLOOD_MAX_LIST_CHANGED,
  MCP_FLOOD_MAX_OVERSIZE,
  MCP_FLOOD_WINDOW_MS,
  MCP_LIST_CHANGED_DEBOUNCE_MS,
  MCP_RECONNECT_BACKOFF_MS,
  MCP_RECONNECT_MAX_ATTEMPTS,
  MCP_RECONNECT_WINDOW_MS,
  MCP_STARTUP_STOP_GRACE_MS,
  MCP_STARTUP_STOP_TERM_MS,
  MCP_STOP_GRACE_MS,
  MCP_STOP_TERM_MS,
  STDERR_KEEP_BYTES,
} from './limits.js';
import { resolveNames, SERVER_NAME } from './naming.js';
import type { McpCallResult } from './output.js';
import { stdioTransport } from './stdio.js';
import { makeMcpTool, type McpToolHost } from './tool.js';

/** One `[mcp.servers.<name>]` table. The CLI's `McpServerConfig` has this shape (agent-core cannot import it). */
export interface McpServerSpec {
  name: string;
  command: string;
  args: readonly string[];
  /** Literal values the person wrote. */
  env: Readonly<Record<string, string>>;
  envPassthrough: readonly string[];
  cwd: 'private' | 'project';
  enabled: boolean;
  timeoutMs: number;
  startupTimeoutMs: number;
  maxResultBytes: number;
  toolsAllow?: readonly string[];
  sandbox: 'inherit' | 'off';
  network: boolean;
  writable: readonly string[];
}

export type McpFailure =
  'start_failed' | 'startup_timeout' | 'protocol' | 'crashed' | 'sandbox_required' | 'aborted';

/** Tools that a reconnect blocked: their definition is not the one the session started with (`changed`) or they are gone. */
export interface McpBlocked {
  server: string;
  changed: string[];
  gone: string[];
}

export interface McpServerStatus {
  name: string;
  /**
   * `idle`: the server's process is gone (it ended by itself) and nothing happens until a call needs it. `reconnecting`:
   * an attempt to bring it back is running (a call is waiting for it).
   */
  state: 'starting' | 'ready' | 'idle' | 'reconnecting' | 'failed' | 'disabled';
  tools: number;
  dropped: number;
  sandbox: 'active' | 'none' | 'off';
  cwd: 'private' | 'project';
  listChanged: number;
  /** Tools that cannot be called since a reconnect (their definition changed or they are gone). Omitted when none. */
  blocked?: number;
  failure?: McpFailure;
}

export interface McpStartResult {
  tools: Tool[];
  status: McpServerStatus[];
  /** `<code>: <short English>`; the code is for programs, the text is not shown to the model. */
  warnings: string[];
}

/** What the manager needs of a started server (`ServerProcess` + `stdioTransport` have this shape). */
export interface McpLaunched {
  transport: McpTransport;
  /** Settles when the process is gone. */
  exited: Promise<unknown>;
  /** The last bytes of its diagnostics, printable. Not redacted. */
  stderrTail(): string;
  /** Started inside the sandbox it was given. */
  sandboxed: boolean;
}

/**
 * Starts a server. `stop` is read by the transport when the server is ended, so the manager can change it (quick
 * while a start is failing, patient once the server has run).
 */
export type McpLauncher = (
  o: ServerSpawnOptions,
  stop: { graceMs: number; termMs: number },
) => McpLaunched;

export interface McpManagerOptions {
  servers: readonly McpServerSpec[];
  /** `[mcp] require_sandbox`. */
  requireSandbox: boolean;
  /** The host's environment: the source of `buildChildEnv`. */
  env: NodeJS.ProcessEnv;
  /** Frapto's data directory: the private directories are `<dataDir>/mcp/<name>`. */
  dataDir: string;
  projectRoot: string;
  sandbox: {
    /** The self-test's word, once, at start-up. */
    status: SandboxStatus;
    config: { mode: 'off' | 'auto' | 'required' };
    /**
     * The sandbox for one server, with `root` (the server's working directory) as its writable root; `undefined`
     * when no profile can be made (it was refused).
     */
    resolve(server: McpServerSpec, o: { root: string }): ResolvedSandbox | undefined;
  };
  /** The host's mark (shell/marker.ts); every server gets it. */
  mark: string;
  owner: object;
  redact: (s: string) => string;
  /** Names that exist already (the built-in tools). */
  reservedNames: ReadonlySet<string>;
  clock?: Clock;
  clientName?: string;
  clientVersion?: string;
  /** Test seam: how a server is started. Default: `spawnServer` + `stdioTransport`. */
  launch?: McpLauncher;
  /** Test seam: both phases of the stop use these (default: MCP_STOP_* once a server has run, MCP_STARTUP_STOP_* before). */
  stopTimings?: { graceMs: number; termMs: number };
}

interface Window {
  start: number;
  lines: number;
  chars: number;
  oversize: number;
  listChanged: number;
}

interface Entry {
  spec: McpServerSpec;
  state: McpServerStatus['state'];
  failure?: McpFailure;
  sandbox: McpServerStatus['sandbox'];
  tools: number;
  dropped: number;
  listChanged: number;
  /** Aborted by `stop()` and by the signal of `start()`. */
  ctl: AbortController;
  client?: McpClient;
  launched?: McpLaunched;
  stopTimings: { graceMs: number; termMs: number };
  inflight: number;
  /** Tool name (the server's) to the SHA-256 of its cleaned definition. Kept when the server fails. */
  pins: Map<string, string>;
  /** Definitions that passed the check, in the order the server listed them. */
  defs: McpToolDefinition[];
  listed: boolean;
  truncated: boolean;
  exited: boolean;
  window: Window;
  tripped: boolean;
  warnings: string[];
  /** Tools (the server's names) that cannot be called since the last reconnect. Recomputed at every reconnect. */
  blocked: Set<string>;
  /** Reconnect attempts that were started, newest last (pruned to the window). */
  attempts: number[];
  /** Failed attempts in a row (the backoff step). */
  fails: number;
  /** When the failure that makes the next attempt necessary happened. */
  lastFailAt: number;
  lastAttemptFailure?: McpFailure;
  /** The attempt that is going on (or has just ended). */
  attempt?: { done: boolean; p: Promise<void> };
  /** True while `#bring` runs for a reconnect: its failures are recorded, not final. */
  attempting: boolean;
  attemptFailure?: McpFailure;
  /** What the new connection listed: the server's tool name to the SHA-256 of its cleaned definition. */
  fresh?: Map<string, string>;
}

const w = (code: string, text: string): string => `${code}: ${text}`;

const busy = (): McpCallResult => ({
  content: [
    { type: 'text', text: 'the MCP server is busy: too many calls at once, try again later' },
  ],
  isError: true,
});

function defaultLaunch(
  o: ServerSpawnOptions,
  stop: { graceMs: number; termMs: number },
): McpLaunched {
  const proc = spawnServer(o);
  return {
    transport: stdioTransport(proc, { stop }),
    exited: proc.exited,
    stderrTail: proc.stderrTail,
    sandboxed: proc.sandboxed,
  };
}

/** The last `max` bytes of `s`, from a character boundary. */
function tailUtf8(s: string, max: number): string {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= max) return s;
  let from = buf.length - max;
  while (from < buf.length && ((buf[from] ?? 0) & 0xc0) === 0x80) from++;
  return buf.subarray(from).toString('utf8');
}

function defBytes(def: McpToolDefinition): number {
  return Buffer.byteLength(
    JSON.stringify({ n: def.toolName, d: def.description, p: def.parameters }),
    'utf8',
  );
}

const positive = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n) && n > 0;

export class McpManager implements McpToolHost {
  readonly #o: McpManagerOptions;
  readonly #clock: Clock;
  /** Time for measuring spans (backoff, windows): the monotonic reading when the clock has one. */
  readonly #tick = (): number => this.#clock.monotonic?.() ?? this.#clock.now();
  readonly #blockedListeners = new Set<(b: McpBlocked) => void>();
  readonly #launch: McpLauncher;
  readonly #entries = new Map<string, Entry>();
  readonly #order: Entry[] = [];
  readonly #listeners = new Set<(s: McpServerStatus[]) => void>();
  readonly #required: boolean;
  #startPromise: Promise<McpStartResult> | undefined;
  #stopPromise: Promise<void> | undefined;
  #stopped = false;
  #announce: TimerHandle | undefined;
  #globalWarnings: string[] = [];
  #tools: Tool[] = [];
  /** The caller's redactor, plus the values of every environment variable this manager hands to a server. */
  readonly #redact: (s: string) => string;

  constructor(o: McpManagerOptions) {
    // The environment AS IT IS NOW: a reconnect long after the start must not read what the process (or a server) did
    // to the live one since (a PATH put in front, a rotated secret that this manager's redactor does not know).
    this.#o = { ...o, env: { ...o.env } };
    this.#clock = o.clock ?? systemClock;
    this.#launch = o.launch ?? defaultLaunch;
    // The manager is the only party that holds the env_passthrough values (taken from the host environment) and
    // the literal env values: it registers them itself, so a server that prints its own secret to stderr or into
    // a tool result gets it redacted whatever the caller's redactor knows. Values under four characters are not
    // redacted (the redactor ignores them: they would mangle ordinary text).
    const own = createRedactor([]);
    for (const spec of o.servers) {
      if (spec === undefined || spec === null || !spec.enabled) continue;
      for (const k of spec.envPassthrough ?? []) {
        const v = o.env[k];
        if (typeof v === 'string') own.add(v);
      }
      for (const v of Object.values(spec.env ?? {})) if (typeof v === 'string') own.add(v);
    }
    this.#redact = (text) => own(o.redact(text));
    this.#required = o.requireSandbox || o.sandbox.config.mode === 'required';
    const seen = new Set<string>();
    let running = 0;
    for (const spec of o.servers) {
      if (typeof spec.name !== 'string' || !SERVER_NAME.test(spec.name)) {
        this.#globalWarnings.push(
          w(
            'bad_server_name',
            'a server name is not usable (a-z, 0-9, _ and -, at most 24 characters)',
          ),
        );
        continue;
      }
      if (seen.has(spec.name)) {
        this.#globalWarnings.push(
          w('duplicate_server', `a second server named "${spec.name}" is ignored`),
        );
        continue;
      }
      seen.add(spec.name);
      const entry = this.#newEntry(spec);
      this.#entries.set(spec.name, entry);
      this.#order.push(entry);
      if (!spec.enabled) {
        entry.state = 'disabled';
        continue;
      }
      if (
        !positive(spec.timeoutMs) ||
        !positive(spec.startupTimeoutMs) ||
        !Number.isSafeInteger(spec.maxResultBytes) ||
        spec.maxResultBytes < 1
      ) {
        entry.state = 'disabled';
        this.#globalWarnings.push(
          w(
            'bad_server_config',
            `server "${spec.name}" has a number that is not usable and is not started`,
          ),
        );
        continue;
      }
      if (running >= MAX_SERVERS) {
        entry.state = 'disabled';
        this.#globalWarnings.push(
          w(
            'too_many_servers',
            `server "${spec.name}" is not started: at most ${MAX_SERVERS} servers run`,
          ),
        );
        continue;
      }
      running++;
    }
  }

  #newEntry(spec: McpServerSpec): Entry {
    const st = this.#o.sandbox.status.state;
    return {
      spec,
      state: 'starting',
      sandbox: spec.sandbox === 'off' || st === 'off' ? 'off' : st === 'active' ? 'active' : 'none',
      tools: 0,
      dropped: 0,
      listChanged: 0,
      ctl: new AbortController(),
      stopTimings: this.#o.stopTimings
        ? { ...this.#o.stopTimings }
        : { graceMs: MCP_STARTUP_STOP_GRACE_MS, termMs: MCP_STARTUP_STOP_TERM_MS },
      inflight: 0,
      pins: new Map(),
      defs: [],
      listed: false,
      truncated: false,
      exited: false,
      window: { start: 0, lines: 0, chars: 0, oversize: 0, listChanged: 0 },
      tripped: false,
      warnings: [],
      blocked: new Set(),
      attempts: [],
      fails: 0,
      lastFailAt: 0,
      attempting: false,
    };
  }

  // ------------------------------------------------------------------ public

  start(signal: AbortSignal): Promise<McpStartResult> {
    this.#startPromise ??= this.#start(signal);
    return this.#startPromise;
  }

  status(): McpServerStatus[] {
    return this.#order.map((e) => {
      const s: McpServerStatus = {
        name: e.spec.name,
        state: this.#shown(e),
        tools: e.tools,
        dropped: e.dropped,
        sandbox: e.sandbox,
        cwd: e.spec.cwd,
        listChanged: e.listChanged,
      };
      if (e.blocked.size > 0) s.blocked = e.blocked.size;
      if (e.failure !== undefined) s.failure = e.failure;
      return s;
    });
  }

  /** Called with the status of every server when one changes state, and (at most once per debounce window) when `list_changed` came. */
  onStatus(cb: (s: McpServerStatus[]) => void): () => void {
    this.#listeners.add(cb);
    return () => this.#listeners.delete(cb);
  }

  /** The tail of the server's diagnostics, cleaned, redacted and bounded. For the person (`/mcp`), never the model. */
  diagnostics(name: string): string {
    const e = this.#entries.get(name);
    if (e?.launched === undefined) return '';
    try {
      let tail = e.launched.stderrTail();
      if (Buffer.byteLength(tail, 'utf8') >= STDERR_KEEP_BYTES) {
        // the ring cut it anywhere: a secret may start before the cut, and its rest would not be recognised.
        // Everything up to the first white space is dropped.
        const ws = tail.search(/\s/);
        tail = ws < 0 ? '' : tail.slice(ws + 1);
      }
      const cleaned = sanitizeForTerminal(tail);
      return tailUtf8(this.#redact(cleaned), STDERR_KEEP_BYTES);
    } catch {
      return '';
    }
  }

  stop(): Promise<void> {
    this.#stopPromise ??= this.#stop();
    return this.#stopPromise;
  }

  // McpToolHost ------------------------------------------------------------

  async call(
    server: string,
    tool: string,
    args: unknown,
    o: { signal: AbortSignal },
  ): Promise<McpCallResult> {
    const e = this.#entries.get(server);
    if (e?.state === 'reconnecting') await this.reconnect(server, o);
    if (e?.state !== 'ready' || e.client === undefined)
      throw new McpError('closed', 'the server is not ready');
    if (e.blocked.has(tool)) throw new McpError('protocol', 'the definition of the tool changed');
    if (!e.pins.has(tool)) throw new McpError('protocol', "the tool is not one of the server's");
    if (e.inflight >= MAX_CONCURRENT_CALLS_PER_SERVER) return busy();
    const client = e.client;
    e.inflight++;
    try {
      return await client.callTool(tool, args, { signal: o.signal });
    } catch (err) {
      // the connection ended under this call (its outcome is unknown and it is not sent again); a server whose
      // transport ended while its process lives is brought back the same way as one that exited
      if (
        err instanceof McpError &&
        err.code === 'closed' &&
        e.client === client &&
        client.closed &&
        !this.#stopped
      )
        this.#gone(e);
      throw err;
    } finally {
      e.inflight--;
    }
  }

  /**
   * Brings a `reconnecting` server back (one attempt, shared by every caller that comes meanwhile) and answers when
   * the attempt has ended, or throws `timeout` / `aborted` when the caller's timeout or signal comes first (the
   * attempt goes on). The state afterwards says what came of it. Nothing to do for a server in another state.
   */
  async reconnect(server: string, o: { signal: AbortSignal }): Promise<void> {
    const e = this.#entries.get(server);
    if (e === undefined || e.state !== 'reconnecting' || this.#stopped) return;
    if (e.attempt === undefined || e.attempt.done) {
      const tok: { done: boolean; p: Promise<void> } = { done: false, p: Promise.resolve() };
      e.attempt = tok;
      tok.p = this.#attempt(e, tok);
    }
    const attempt = e.attempt;
    let timer: TimerHandle | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        attempt.p,
        new Promise<never>((_, reject) => {
          timer = this.#clock.setTimeout(
            () => reject(new McpError('timeout', 'the server did not come back in time')),
            e.spec.timeoutMs,
          );
          onAbort = (): void => reject(new McpError('aborted', 'the call was cancelled'));
          if (o.signal.aborted) onAbort();
          else o.signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      timer?.cancel();
      if (onAbort !== undefined) o.signal.removeEventListener('abort', onAbort);
    }
  }

  /** The hash the session started with; none for a tool that is blocked since a reconnect or was never pinned. */
  pinnedHash(server: string, tool: string): string | undefined {
    const e = this.#entries.get(server);
    if (e === undefined || e.blocked.has(tool)) return undefined;
    return e.pins.get(tool);
  }

  state(server: string): McpServerStatus['state'] {
    const e = this.#entries.get(server);
    return e === undefined ? 'failed' : this.#shown(e);
  }

  /** What the person and the host are told: a gone server is `idle` until an attempt runs for it. */
  #shown(e: Entry): McpServerStatus['state'] {
    if (e.state !== 'reconnecting') return e.state;
    return e.attempt !== undefined && !e.attempt.done ? 'reconnecting' : 'idle';
  }

  /** Told when a reconnect blocks tools that were not blocked before (names only). A throwing listener is ignored. */
  onBlocked(cb: (b: McpBlocked) => void): () => void {
    this.#blockedListeners.add(cb);
    return () => this.#blockedListeners.delete(cb);
  }

  // ------------------------------------------------------------------ start

  async #start(signal: AbortSignal): Promise<McpStartResult> {
    const onAbort = (): void => {
      for (const e of this.#order) e.ctl.abort();
    };
    if (signal.aborted || this.#stopped) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      const todo = this.#order.filter((e) => e.state === 'starting');
      // everything the sandbox requirement decides, before anything is made or started
      const noSandbox = this.#o.sandbox.status.state !== 'active';
      const brings: Promise<void>[] = [];
      for (const e of todo) {
        if (this.#required && (noSandbox || e.spec.sandbox === 'off')) {
          this.#give(e, 'sandbox_required');
          continue;
        }
        brings.push(this.#bring(e));
      }
      await Promise.allSettled(brings);
      // a bug in #bring must not leave a server running that nobody tracks
      for (const e of todo) {
        if (e.state === 'starting' && !e.listed) {
          await this.#reap(e);
          this.#give(e, 'protocol');
        }
      }
      await this.#finish(todo);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    return this.#result();
  }

  /** Everything from "nothing" to "the server has listed its tools" (Task 11b calls it again after a crash). */
  async #bring(e: Entry): Promise<void> {
    const spec = e.spec;
    if (this.#stopped || e.ctl.signal.aborted) return this.#give(e, 'aborted');

    let cwd: string;
    try {
      cwd =
        spec.cwd === 'project' ? realpathSync(this.#o.projectRoot) : this.#privateDir(spec.name);
    } catch {
      return this.#give(e, 'start_failed');
    }

    let resolved: ResolvedSandbox | undefined;
    if (e.sandbox === 'active') {
      try {
        resolved = this.#o.sandbox.resolve(spec, { root: cwd });
      } catch {
        resolved = undefined;
      }
      if (resolved === undefined) {
        e.sandbox = 'none';
        // a server that ran in a sandbox is never brought back without it
        if (this.#required || e.attempting) return this.#give(e, 'sandbox_required');
      }
    }

    const options: ServerSpawnOptions = {
      name: spec.name,
      command: spec.command,
      args: [...spec.args],
      cwd,
      env: this.#childEnv(spec),
      mark: this.#o.mark,
      sandbox: resolved,
      denyInside: [this.#projectReal()],
      owner: this.#o.owner,
    };
    // synchronous from the last check to the process: a stop cannot come in between
    let launched: McpLaunched;
    try {
      launched = this.#launch(options, e.stopTimings);
    } catch (err) {
      return this.#give(
        e,
        err instanceof ServerSpawnError && err.code === 'sandbox'
          ? 'sandbox_required'
          : 'start_failed',
      );
    }
    e.launched = launched;
    void launched.exited.then(
      () => this.#exitedOf(e, launched),
      () => this.#exitedOf(e, launched),
    );
    const client = new McpClient({
      transport: this.#guard(e, launched.transport),
      clientName: this.#o.clientName ?? 'frapto',
      clientVersion: this.#o.clientVersion ?? '0',
      startupTimeoutMs: spec.startupTimeoutMs,
      callTimeoutMs: spec.timeoutMs,
      maxResultBytes: spec.maxResultBytes,
      clock: this.#clock,
    });
    e.client = client;
    client.onNotification((m) => this.#notified(e, m));

    if (launched.sandboxed !== (resolved !== undefined)) {
      // the sandbox that was asked for is not the one that was started: never claim it, never keep the server
      await this.#reap(e);
      return this.#give(e, 'sandbox_required');
    }

    const deadline = new AbortController();
    const timer = this.#clock.setTimeout(() => deadline.abort(), spec.startupTimeoutMs);
    try {
      const signal = AbortSignal.any([e.ctl.signal, deadline.signal]);
      await client.initialize(signal);
      const allow = spec.toolsAllow === undefined ? undefined : new Set(spec.toolsAllow);
      const list = await client.listTools(signal, { allow });
      if (e.attempting) e.fresh = this.#hashes(e, list.raw);
      else {
        this.#take(e, list.raw);
        e.truncated = list.truncated;
      }
      e.listed = true;
    } catch (err) {
      timer.cancel();
      await this.#reap(e);
      if (e.state === 'failed') return; // a flood stopped it while it started: that is the reason
      return this.#give(e, this.#classify(e, deadline.signal.aborted, err));
    }
    timer.cancel();
  }

  #classify(e: Entry, timedOut: boolean, err: unknown): McpFailure {
    if (e.ctl.signal.aborted) return 'aborted';
    if (timedOut) return 'startup_timeout';
    if (err instanceof McpError) {
      if (err.code === 'timeout') return 'startup_timeout';
      if (err.code === 'closed') return 'crashed';
    }
    return 'protocol';
  }

  /** (A function, so that the narrowing of `e.client` after the reset in `#attemptOnce` does not apply.) */
  #clientOf(e: Entry): McpClient | undefined {
    return e.client;
  }

  /** From now on a stop of this server is an orderly one (it has run). */
  #orderlyStop(e: Entry): void {
    const t = this.#o.stopTimings ?? { graceMs: MCP_STOP_GRACE_MS, termMs: MCP_STOP_TERM_MS };
    e.stopTimings.graceMs = t.graceMs;
    e.stopTimings.termMs = t.termMs;
  }

  /** The server is not known to work: a stop of it is a quick one (a start that fails must end within its time). */
  #quickStop(e: Entry): void {
    const t = this.#o.stopTimings ?? {
      graceMs: MCP_STARTUP_STOP_GRACE_MS,
      termMs: MCP_STARTUP_STOP_TERM_MS,
    };
    e.stopTimings.graceMs = t.graceMs;
    e.stopTimings.termMs = t.termMs;
  }

  /** What a listing holds, for comparing with the pins: the server's tool name to the hash of its cleaned definition. */
  #hashes(e: Entry, raw: readonly unknown[]): Map<string, string> {
    const out = new Map<string, string>();
    for (const item of raw) {
      const r = sanitizeDefinition(e.spec.name, item);
      if (!r.ok) continue;
      // a name listed twice cannot be told apart: nothing equals '' so it never matches a pin
      out.set(r.def.toolName, out.has(r.def.toolName) ? '' : r.def.sha256);
    }
    return out;
  }

  // ------------------------------------------------------------------ reconnect

  /** One reconnect attempt (never rejects). `tok.done` is set as the last thing it does. */
  async #attempt(e: Entry, tok: { done: boolean }): Promise<void> {
    try {
      await this.#attemptOnce(e);
    } catch {
      // a bug must not leave a server running that nobody tracks, nor an attempt that never ends
      e.attempting = false;
      try {
        await this.#reap(e);
      } catch {
        // nothing more to do
      }
      this.#attemptFailed(e, 'protocol');
    } finally {
      e.attempting = false;
      tok.done = true;
    }
  }

  async #attemptOnce(e: Entry): Promise<void> {
    const now = this.#tick();
    e.attempts = e.attempts.filter((t) => now - t < MCP_RECONNECT_WINDOW_MS);
    // the storm cap: this many attempts in the window, whether they worked or not, and the server is done
    if (e.attempts.length >= MCP_RECONNECT_MAX_ATTEMPTS)
      return this.#give(e, e.lastAttemptFailure ?? 'crashed');
    const step = Math.min(e.fails, MCP_RECONNECT_BACKOFF_MS.length - 1);
    const wait = Math.max(0, e.lastFailAt + (MCP_RECONNECT_BACKOFF_MS[step] ?? 0) - now);
    if (wait > 0) {
      try {
        await this.#clock.sleep(wait, e.ctl.signal);
      } catch {
        return; // stop(): nothing is started
      }
    }
    if (this.#stopped || e.ctl.signal.aborted || e.state !== 'reconnecting') return;

    e.attempts.push(this.#tick());
    const old = e.client;
    delete e.client;
    delete e.launched;
    e.exited = false;
    e.listed = false;
    e.defs = [];
    delete e.fresh;
    e.tripped = false;
    delete e.attemptFailure;
    this.#quickStop(e);
    await old?.close(); // the process group of the one that ended is gone before the next starts
    if (this.#stopped || e.ctl.signal.aborted) return;
    e.attempting = true;
    await this.#bring(e);
    e.attempting = false;

    const failure = e.attemptFailure;
    if (this.#stopped || e.ctl.signal.aborted || failure === 'aborted') {
      await this.#reap(e);
      return; // stop() answers for the state
    }
    if (failure === undefined && e.listed && e.fresh !== undefined) {
      if (e.exited || this.#clientOf(e)?.closed === true) {
        // it listed and was gone before the attempt ended
        await this.#reap(e);
        return this.#attemptFailed(e, 'crashed');
      }
      return this.#adopt(e, e.fresh);
    }
    await this.#reap(e);
    if (failure === 'sandbox_required') return this.#give(e, failure);
    this.#attemptFailed(e, failure ?? 'protocol');
  }

  /** The new connection is the server: every pin is compared with what it lists now, the pins themselves stay. */
  #adopt(e: Entry, fresh: ReadonlyMap<string, string>): void {
    const blocked = new Set<string>();
    for (const [name, pin] of e.pins) if (fresh.get(name) !== pin) blocked.add(name);
    const news = [...blocked].filter((name) => !e.blocked.has(name));
    e.blocked = blocked;
    if (news.length > 0) {
      const b: McpBlocked = {
        server: e.spec.name,
        changed: news.filter((name) => fresh.has(name)),
        gone: news.filter((name) => !fresh.has(name)),
      };
      for (const cb of [...this.#blockedListeners]) {
        try {
          cb(b);
        } catch {
          /* a listener's bug is not the server's */
        }
      }
    }
    delete e.fresh;
    e.fails = 0;
    delete e.failure;
    e.state = 'ready';
    this.#orderlyStop(e);
    this.#emit();
  }

  /** An attempt that did not work: the next call tries again after a longer backoff, up to the cap. */
  #attemptFailed(e: Entry, failure: McpFailure): void {
    e.fails++;
    e.lastFailAt = this.#tick();
    e.lastAttemptFailure = failure;
    if (e.state !== 'reconnecting') return;
    if (e.attempts.length >= MCP_RECONNECT_MAX_ATTEMPTS) this.#give(e, failure);
  }

  /** The tools of one listing: the allow list, then the definition check. */
  #take(e: Entry, raw: readonly unknown[]): void {
    // the allow list was applied by the client, before its caps: nothing to filter here
    for (const item of raw) {
      const r = sanitizeDefinition(e.spec.name, item);
      if (r.ok) {
        e.defs.push(r.def);
        continue;
      }
      e.dropped++;
      e.warnings.push(
        w(
          'tool_dropped',
          `server "${e.spec.name}" tool ${r.toolName === undefined ? '(unnamed)' : `"${r.toolName}"`} was dropped: ${r.problem}`,
        ),
      );
    }
  }

  /** Names over all servers together, the totals in the order of the configuration, the pins, the tools. */
  async #finish(todo: readonly Entry[]): Promise<void> {
    const live: Entry[] = [];
    for (const e of todo) {
      if (e.state !== 'starting' || !e.listed) continue;
      if (e.ctl.signal.aborted) {
        await this.#reap(e);
        this.#give(e, 'aborted');
      } else if (e.exited || e.client?.closed === true) {
        await this.#reap(e);
        this.#give(e, 'crashed');
      } else live.push(e);
    }

    const { accepted, dropped } = resolveNames(
      live.flatMap((e) => e.defs),
      this.#o.reservedNames,
    );
    const nameOf = new Map<McpToolDefinition, string>();
    for (const [name, def] of accepted) nameOf.set(def, name);
    for (const d of dropped) {
      const e = this.#entries.get(d.serverName) as Entry;
      e.dropped++;
      e.warnings.push(
        w('tool_dropped', `server "${d.serverName}" tool "${d.toolName}" was dropped: ${d.reason}`),
      );
    }

    const tools: Tool[] = [];
    let count = 0;
    let bytes = 0;
    for (const e of live) {
      let overCount = 0;
      let overBytes = 0;
      for (const def of e.defs) {
        const name = nameOf.get(def);
        if (name === undefined) continue;
        const size = defBytes(def);
        if (count >= MAX_TOOLS_TOTAL) {
          overCount++;
          continue;
        }
        if (bytes + size > MAX_DEFINITIONS_BYTES) {
          overBytes++;
          continue;
        }
        count++;
        bytes += size;
        e.pins.set(def.toolName, def.sha256);
        e.tools++;
        tools.push(
          makeMcpTool(def, name, this, {
            redact: this.#redact,
            maxResultBytes: e.spec.maxResultBytes,
          }),
        );
      }
      e.dropped += overCount + overBytes;
      if (overCount > 0)
        e.warnings.push(
          w(
            'tools_capped',
            `server "${e.spec.name}": ${overCount} tools dropped, at most ${MAX_TOOLS_TOTAL} tools in all`,
          ),
        );
      if (overBytes > 0)
        e.warnings.push(
          w(
            'definitions_capped',
            `server "${e.spec.name}": ${overBytes} tools dropped, at most ${MAX_DEFINITIONS_BYTES} bytes of definitions in all`,
          ),
        );
      if (e.truncated)
        e.warnings.push(
          w(
            'tools_truncated',
            `server "${e.spec.name}" listed more than is used (at most ${MAX_TOOLS_PER_SERVER} tools per server)`,
          ),
        );
      if (e.sandbox !== 'active')
        e.warnings.push(
          w('not_sandboxed', `server "${e.spec.name}" runs with your full rights (not sandboxed)`),
        );
      e.state = 'ready';
      this.#orderlyStop(e);
    }
    tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    this.#tools = tools;
    this.#emit();
  }

  #result(): McpStartResult {
    const warnings = [...this.#globalWarnings];
    for (const e of this.#order) {
      warnings.push(...e.warnings);
      if (e.state === 'failed' && e.failure !== 'aborted')
        warnings.push(
          w('server_failed', `server "${e.spec.name}" did not start (${e.failure ?? 'unknown'})`),
        );
    }
    return { tools: [...this.#tools], status: this.status(), warnings };
  }

  // ------------------------------------------------------------------ the server's side

  #give(e: Entry, failure: McpFailure): void {
    if (e.state === 'failed' || e.state === 'disabled') return;
    if (e.attempting) {
      // a reconnect attempt: what went wrong is for `#attempt` to judge (the first thing that went wrong counts)
      e.attemptFailure ??= failure;
      return;
    }
    e.state = 'failed';
    e.failure = failure;
    this.#emit();
  }

  /** A server that is up and has to go: failed first, so its exit is not read as a crash, then closed. */
  #fail(e: Entry, failure: McpFailure): void {
    if (e.state === 'failed' || e.state === 'disabled') return;
    this.#give(e, failure);
    void e.client?.close();
  }

  async #reap(e: Entry): Promise<void> {
    await e.client?.close();
  }

  /**
   * The one place that sees a ready server end by itself: it is `reconnecting` (nothing restarts until a call
   * needs it), its process group is stopped now, and the pins stay.
   */
  #gone(e: Entry): void {
    if (e.state !== 'ready' || this.#stopped) return;
    e.state = 'reconnecting';
    e.lastFailAt = this.#tick();
    void e.client?.close();
    this.#emit();
  }

  #exitedOf(e: Entry, launched: McpLaunched): void {
    // an earlier process of this server (one that was replaced) says nothing about the current one
    if (this.#stopped || e.launched !== launched) return;
    e.exited = true;
    if (e.state === 'ready') this.#gone(e);
  }

  #notified(e: Entry, method: string): void {
    if (method !== 'notifications/tools/list_changed' || e.tripped) return;
    this.#roll(e);
    e.window.listChanged++;
    if (e.window.listChanged > MCP_FLOOD_MAX_LIST_CHANGED) return this.#trip(e);
    e.listChanged++; // counted, never acted on: the definitions were pinned at the start
    this.#announceSoon();
  }

  #roll(e: Entry): void {
    const now = this.#tick();
    if (now - e.window.start >= MCP_FLOOD_WINDOW_MS)
      e.window = { start: now, lines: 0, chars: 0, oversize: 0, listChanged: 0 };
  }

  #trip(e: Entry): void {
    e.tripped = true;
    this.#fail(e, 'protocol');
  }

  /** The transport, counted: past the limits of a window the server is stopped and nothing more is read. */
  #guard(e: Entry, t: McpTransport): McpTransport {
    e.window.start = this.#tick();
    // A transport that sees raw bytes reports EVERY line end and byte (blank lines, NULs, invalid UTF-8 and too deep
    // lines never reach `onLine`); one that does not is counted by what it delivers.
    const raw = t.onInbound !== undefined;
    t.onInbound?.((n) => {
      if (e.tripped) return;
      this.#roll(e);
      e.window.lines += n.lines;
      e.window.chars += n.bytes;
      if (e.window.lines > MCP_FLOOD_MAX_LINES || e.window.chars > MCP_FLOOD_MAX_BYTES)
        this.#trip(e);
    });
    return {
      write: (line) => t.write(line),
      onLine: (cb) =>
        t.onLine((line) => {
          if (e.tripped) return;
          if (!raw) {
            this.#roll(e);
            e.window.lines++;
            e.window.chars += line.length;
            if (e.window.lines > MCP_FLOOD_MAX_LINES || e.window.chars > MCP_FLOOD_MAX_BYTES)
              return this.#trip(e);
          }
          cb(line);
        }),
      onOversize: (cb) =>
        t.onOversize(() => {
          if (e.tripped) return;
          this.#roll(e);
          e.window.oversize++;
          if (e.window.oversize > MCP_FLOOD_MAX_OVERSIZE) return this.#trip(e);
          cb();
        }),
      onClose: (cb) => t.onClose(cb),
      close: () => t.close(),
    };
  }

  // ------------------------------------------------------------------ files and environment

  #projectReal(): string {
    return realpathSync(this.#o.projectRoot);
  }

  /** `<dataDir>/mcp/<name>`: ours, 0700, never reached through a symlink. */
  #privateDir(name: string): string {
    mkdirSync(this.#o.dataDir, { recursive: true, mode: 0o700 });
    const data = realpathSync(this.#o.dataDir);
    const project = this.#projectReal();
    // the directory a server is given (and may write in) is never part of the project
    if (data === project || data.startsWith(project + sep))
      throw new Error('data is in the project');
    const mcp = join(data, 'mcp');
    const dir = join(mcp, name);
    for (const p of [mcp, dir]) {
      let existed = false;
      try {
        mkdirSync(p, { mode: 0o700 }); // 0700 from the first instant: no window in which it is wider
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        existed = true;
      }
      const st = lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('not a plain directory');
      if (typeof process.getuid === 'function' && st.uid !== process.getuid())
        throw new Error('not ours');
      if (existed && (st.mode & 0o077) !== 0) chmodSync(p, 0o700); // one that was there before, made wider by somebody
    }
    if (realpathSync(dir) !== dir) throw new Error('not a plain directory');
    return dir;
  }

  #childEnv(spec: McpServerSpec): NodeJS.ProcessEnv {
    const env = buildChildEnv(this.#o.env, { passthrough: [...spec.envPassthrough] });
    for (const [k, v] of Object.entries(spec.env)) {
      if (
        typeof v !== 'string' ||
        k === '' ||
        k === '__proto__' ||
        k.includes('=') ||
        k.includes('\0') ||
        /^FRAPTO_/i.test(k)
      )
        continue;
      env[k] = v;
    }
    return env;
  }

  // ------------------------------------------------------------------ status events

  #emit(): void {
    const s = this.status();
    for (const cb of [...this.#listeners]) {
      try {
        cb(s.map((x) => ({ ...x })));
      } catch {
        // a listener's bug is not the manager's
      }
    }
  }

  #announceSoon(): void {
    if (this.#announce !== undefined || this.#stopped) return;
    this.#announce = this.#clock.setTimeout(() => {
      this.#announce = undefined;
      this.#emit();
    }, MCP_LIST_CHANGED_DEBOUNCE_MS);
  }

  // ------------------------------------------------------------------ stop

  async #stop(): Promise<void> {
    this.#stopped = true;
    this.#announce?.cancel();
    this.#announce = undefined;
    for (const e of this.#order) e.ctl.abort();
    // a start that is going on notices the abort, ends its servers and answers
    await this.#startPromise?.then(undefined, () => undefined);
    // a reconnect that is going on notices the abort too, ends the server it started and answers
    await Promise.allSettled(this.#order.map((e) => e.attempt?.p));
    await Promise.allSettled(this.#order.map((e) => e.client?.close()));
    for (const e of this.#order)
      if (e.state === 'ready' || e.state === 'reconnecting') e.state = 'disabled';
    killServerGroupsOf(this.#o.owner);
    this.#emit();
  }
}
