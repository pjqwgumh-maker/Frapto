// SPDX-License-Identifier: Apache-2.0
//
// The core of the app-server: the handshake gate, the table of open sessions and the requests that do not run a turn.
// Whoever is on the other end of the peer is NOT trusted: nothing a client sends reaches the file system, a
// compose or a lock before it is validated, and no answer or error carries a path, a token or the text of an
// exception. Turns, approvals, undo and compaction are Task 13; process wiring is Task 14.
import {
  SESSION_ID_RE,
  SessionError,
  createDisplay,
  createRedactor,
  listSessions,
  openTrustStore,
  type ApprovalMode,
  type Approver,
  type Redactor,
  type TrustStore,
} from '@frapto/agent-core';
import {
  MAX_CWD_CHARS,
  MAX_INFLIGHT_REQUESTS,
  MAX_LINE_BYTES_IN,
  MAX_LISTED_SESSIONS,
  MAX_PENDING_SERVER_REQUESTS,
  MAX_CONSECUTIVE_PROTOCOL_ERRORS,
  MAX_SEND_TEXT_BYTES,
  MAX_SESSIONS,
  MAX_SESSION_PREVIEW_CHARS,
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
import { rejectingApprover } from './events.ts';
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
}

/** The limits Task 14 gives the peer of the server. */
export const SERVER_PEER_LIMITS: NonNullable<RpcPeerOptions['limits']> = {
  maxInflight: MAX_INFLIGHT_REQUESTS,
  maxPendingOutbound: MAX_PENDING_SERVER_REQUESTS,
  maxConsecutiveErrors: MAX_CONSECUTIVE_PROTOCOL_ERRORS,
  maxStuckHandlers: 8,
};
/** A handler that has not answered in this time is cut (and its `signal` aborted). */
export const SERVER_HANDLER_TIMEOUT_MS = 60_000;

const CLOSED_MEMORY = 256;
/** How long shutdown waits for a compose that has not finished before it goes on without it. */
const SHUTDOWN_GRACE_MS = 10_000;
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
        const { config } = await loadCliConfig(configPath(this.#locations().dirs));
        if (!config.appServer.allowTrustGrant)
          throw err(RPC_ERRORS.methodNotFound, { code: 'disabled' });
        const root = await this.#realCwd(p['cwd']);
        await this.#trustService().grant(
          root,
          this.#locations().dirs.config,
          p['kind'] as 'permissions' | 'instructions',
          p['sha256'] as string,
        );
        return { granted: true, appliesTo: 'new_sessions' };
      }
      default: {
        // session.send / interrupt / undo / compact / setApproval / setRoute: Task 13
        const h = this.#lookup(p['sessionId'] as string);
        if (method === 'session.interrupt') return { interrupted: false };
        void h;
        throw err(RPC_ERRORS.unsupported, { code: 'not_implemented' });
      }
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

  #close(id: string): unknown {
    const h = this.#lookup(id);
    this.#handles.delete(id);
    this.#remember(id);
    h.close();
    return {};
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
    const req: ComposeRequest = {
      cwd: root,
      ...(p.approvalMode !== undefined ? { approvalMode: p.approvalMode } : {}),
      ...(p.route !== undefined ? { route: p.route } : {}),
      ...(resume !== undefined ? { resume } : {}),
      approver: rejectingApprover,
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
      return await this.#adopt(rt, p, resume !== undefined, root, () => abandoned, release);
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
      if (resuming) result['transcript'] = buildTranscript(rt);
      const checked = validate(
        METHODS[resuming ? 'session.resume' : 'session.start'].result,
        result,
      );
      if (!checked.ok) return fail(err(RPC_ERRORS.internal, { code: 'invalid_result' }));

      // from here to the return nothing can throw and nothing waits
      this.#handles.set(id, new SessionHandle(id, rt));
      this.#closed.delete(id);
      registered = true;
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
    if (cwd !== undefined) await this.#realCwd(cwd);
    const { dirs } = this.#locations();
    const { config } = await loadCliConfig(configPath(dirs));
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
    void reason; // who asked changes nothing: the end is the same
    this.#isDown = true;
    this.#down ??= this.#shutdown();
    return this.#down;
  }

  async #shutdown(): Promise<void> {
    this.#lifetime.abort();
    for (const [id, h] of [...this.#handles]) {
      this.#handles.delete(id);
      this.#remember(id);
      h.close();
    }
    if (this.#composing.size > 0) {
      let timer: unknown;
      const grace = new Promise<void>((r) => {
        timer = this.#clock.setTimeout(r, SHUTDOWN_GRACE_MS);
      });
      await Promise.race([Promise.allSettled([...this.#composing]), grace]);
      this.#clock.clearTimeout(timer);
    }
    // a compose that finished while we waited is disposed by its own continuation; anything adopted since is closed
    for (const [id, h] of [...this.#handles]) {
      this.#handles.delete(id);
      h.close();
    }
  }
}
