// SPDX-License-Identifier: Apache-2.0
//
// What a client is told about the shell sandbox and the MCP servers of a session. Both are built FIELD BY FIELD from an
// allow list: a status object that carries more than it should (a future field, a bug) cannot put it on the wire, and
// nothing that launches a server (command, arguments, environment, directories) or that a server supplied (a tool
// description, its own words) is ever a member. The sandbox is `active` only when the runtime's own self-test said so
// (`rt.sandbox.status`), never because the configuration asked for one.
import type { McpServerStatus } from '@frapto/agent-core';
import { MAX_MCP_SERVERS } from '@frapto/app-server-protocol';
import type { Runtime } from '../compose.ts';

const NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const CODE = /^[a-z0-9_]{1,64}$/;
const STATES = new Set(['starting', 'ready', 'idle', 'reconnecting', 'failed', 'disabled']);
const SANDBOXES = new Set(['active', 'none', 'off']);
const CWDS = new Set(['private', 'project']);
const MODES = new Set(['off', 'auto', 'required']);

const count = (n: unknown): number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0;

export interface SandboxReport {
  state: 'off' | 'active' | 'unavailable';
  mode?: 'off' | 'auto' | 'required';
  kind?: 'bubblewrap' | 'seatbelt';
  network?: boolean;
  unixSockets?: false;
  reason?: string;
}

/**
 * The sandbox of a runtime, as `session.start` says it. `undefined` when the runtime does not say (the member is then
 * left out). A mode of `off` is `off` whatever the status holds: nothing that was not asked for is reported as running.
 */
export function sandboxReport(sandbox: Runtime['sandbox'] | undefined): SandboxReport | undefined {
  if (sandbox === undefined || sandbox === null || typeof sandbox !== 'object') return undefined;
  const mode = MODES.has(sandbox.mode) ? sandbox.mode : undefined;
  const st = sandbox.status;
  const withMode = (r: SandboxReport): SandboxReport => (mode !== undefined ? { ...r, mode } : r);
  if (mode === 'off' || st === undefined || st.state === 'off') return withMode({ state: 'off' });
  if (st.state === 'active') {
    const kind = st.kind === 'bubblewrap' || st.kind === 'seatbelt' ? st.kind : undefined;
    // an `active` that does not name its tool is not a claim worth making
    if (kind === undefined) return withMode({ state: 'unavailable', reason: 'unknown' });
    return withMode({ state: 'active', kind, network: st.network === true, unixSockets: false });
  }
  const reason = typeof st.reason === 'string' && CODE.test(st.reason) ? st.reason : 'unknown';
  return withMode({ state: 'unavailable', reason });
}

export interface McpReport {
  name: string;
  state: 'starting' | 'ready' | 'idle' | 'reconnecting' | 'failed' | 'disabled';
  tools: number;
  dropped?: number;
  blocked?: number;
  sandbox: 'active' | 'none' | 'off';
  cwd: 'private' | 'project';
  failure?: string;
}

/** The servers as the wire shows them: names and states only; an entry that is not plain is left out. */
export function mcpReport(list: readonly McpServerStatus[] | undefined): McpReport[] {
  if (!Array.isArray(list)) return [];
  const out: McpReport[] = [];
  for (const e of list) {
    if (out.length >= MAX_MCP_SERVERS) break;
    if (e === null || typeof e !== 'object') continue;
    if (typeof e.name !== 'string' || !NAME.test(e.name)) continue;
    if (!STATES.has(e.state) || !SANDBOXES.has(e.sandbox) || !CWDS.has(e.cwd)) continue;
    const dropped = count(e.dropped);
    const blocked = count(e.blocked);
    out.push({
      name: e.name,
      state: e.state,
      tools: count(e.tools),
      ...(dropped > 0 ? { dropped } : {}),
      ...(blocked > 0 ? { blocked } : {}),
      sandbox: e.sandbox,
      cwd: e.cwd,
      ...(typeof e.failure === 'string' && CODE.test(e.failure) ? { failure: e.failure } : {}),
    });
  }
  return out;
}

export interface McpWatchOptions {
  rt: Runtime;
  /** Queues one notification of the session. */
  push(method: 'mcp.status' | 'session.warning', params: Record<string, unknown>): void;
  /** What the answer of `session.start` said (the list of servers; undefined: it said none). */
  baseline: readonly McpReport[] | undefined;
  /** How many of `rt.warnings` the answer already covered. */
  seenWarnings: number;
  /** Applied to a warning after the session's display has cleaned it. */
  redact(text: string): string;
  /** At most this many characters of a warning, and this many warnings in all. */
  maxWarningChars: number;
  maxWarnings: number;
  /**
   * At most this many `mcp.status` at once (a server that flaps cannot flood the client); after that the latest list
   * is held and told at most once per `coalesceMs`, so the client is never left with a stale state.
   */
  maxStatuses: number;
  coalesceMs: number;
  cut(text: string, max: number): string;
}

/**
 * Tells the client what changes after `session.start` answered: the state of the MCP servers (`mcp.status`, the whole
 * list, only when it differs from what the client was last told) and the warnings that arrive late (a server that
 * failed to start, a tool a reconnect blocked: `session.warning`). Returns the way to stop; nothing is told after it.
 */
export function watchMcp(o: McpWatchOptions): () => void {
  const { rt } = o;
  let stopped = false;
  let last = JSON.stringify(o.baseline ?? []);
  let statuses = 0;
  let seen = o.seenWarnings;
  let told = 0;

  let held: readonly McpReport[] | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = (servers: readonly McpReport[], json: string): void => {
    last = json;
    o.push('mcp.status', { servers });
  };
  const flush = (): void => {
    timer = undefined;
    const servers = held;
    held = undefined;
    if (stopped || servers === undefined) return;
    const json = JSON.stringify(servers);
    if (json !== last) {
      send(servers, json);
      // the next one waits a full interval again: a flapping server gets one message per interval, the latest state
      held = undefined;
      timer = setTimeout(guarded(flush), o.coalesceMs);
      timer.unref?.();
    }
  };
  const check = (list: readonly McpServerStatus[] | undefined): void => {
    if (stopped || !Array.isArray(list)) return;
    const servers = mcpReport(list);
    const json = JSON.stringify(servers);
    if (timer === undefined && json === last) return;
    if (timer === undefined && statuses < o.maxStatuses) {
      statuses++;
      send(servers, json);
      return;
    }
    // over the burst (or an interval is running): only the latest list is kept, and it is told when the interval ends
    held = servers;
    if (timer === undefined) {
      timer = setTimeout(guarded(flush), o.coalesceMs);
      timer.unref?.();
    }
  };
  const late = (): void => {
    if (stopped) return;
    const all = rt.warnings;
    while (seen < all.length) {
      const w = all[seen++];
      if (told >= o.maxWarnings) continue;
      let text: string;
      try {
        text = o.cut(o.redact(rt.display.render(String(w))), o.maxWarningChars);
      } catch {
        continue;
      }
      told++;
      o.push('session.warning', { text });
    }
  };
  const guarded = (f: () => void) => (): void => {
    try {
      f();
    } catch {
      // a listener's bug is not the manager's, and not the session's
    }
  };

  const offs: (() => void)[] = [];
  const mcp = rt.mcp;
  if (mcp !== undefined) {
    offs.push(mcp.onStatus(guarded(() => check(mcp.status()))));
    guarded(() => check(mcp.status()))();
  }
  if (typeof rt.onMcpWarning === 'function') offs.push(rt.onMcpWarning(guarded(late)));
  if (rt.mcpReady !== undefined) void rt.mcpReady.then(guarded(late), () => undefined);
  guarded(late)();

  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    held = undefined;
    for (const off of offs.splice(0)) guarded(off)();
  };
}
