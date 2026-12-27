// SPDX-License-Identifier: Apache-2.0
//
// What the person is told about the MCP servers and the sandbox: /mcp, /sandbox and the lines of /status, as plain
// text (a state is a word, never only a colour). Everything a server or the runtime supplied (its name, a failure code,
// a reason) goes through `scrubLine`; the launch line of a server (command, arguments, environment) is not in
// `McpServerStatus` and so cannot get here.
import type { McpServerStatus } from '@frapto/agent-core';
import type { MessageKey, Translator } from '../messages/index.ts';
import type { HostStatus } from './host.ts';
import { scrubLine } from './safe.ts';

const STATES = ['starting', 'ready', 'idle', 'reconnecting', 'failed', 'disabled'] as const;
const SANDBOXES = ['active', 'none', 'off'] as const;
const FAILURES = [
  'start_failed',
  'startup_timeout',
  'protocol',
  'crashed',
  'sandbox_required',
  'aborted',
] as const;
const CWDS = ['private', 'project'] as const;

const pick = <T extends string>(list: readonly T[], v: unknown): T | undefined =>
  list.find((x) => x === v);

/** A count that is a count (a server cannot make it a string, a negative number or a long one). */
const count = (n: unknown): number =>
  typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(999_999, Math.trunc(n))) : 0;

/** The `not ready` states: a server that is neither working nor on purpose out of the way. */
const needsAttention = (s: McpServerStatus): boolean =>
  s.state === 'failed' || s.state === 'reconnecting';

export function mcpLines(t: Translator, list: readonly McpServerStatus[]): string[] {
  if (list.length === 0) return [t('tui.mcp.none')];
  const out = [t('tui.mcp.title', { count: list.length })];
  for (const s of list) {
    const state = pick(STATES, s.state);
    out.push(
      t('tui.mcp.server', {
        name: scrubLine(String(s.name)),
        state: t(`tui.mcp.state.${state ?? 'unknown'}` as MessageKey),
        tools: count(s.tools),
      }),
    );
    if (count(s.dropped) > 0) out.push(t('tui.mcp.dropped', { count: count(s.dropped) }));
    if (count(s.blocked) > 0) out.push(t('tui.mcp.blocked', { count: count(s.blocked) }));
    if (s.failure !== undefined) {
      const known = pick(FAILURES, s.failure);
      const code = scrubLine(String(s.failure));
      out.push(
        t('tui.mcp.failure', {
          code: known !== undefined ? t(`tui.mcp.failure.${known}` as MessageKey, { code }) : code,
        }),
      );
    }
    const sandbox = pick(SANDBOXES, s.sandbox);
    const cwd = pick(CWDS, s.cwd);
    out.push(
      t('tui.mcp.detail', {
        sandbox:
          sandbox !== undefined
            ? t(`tui.mcp.sandbox.${sandbox}` as MessageKey)
            : scrubLine(String(s.sandbox)),
        cwd: cwd !== undefined ? t(`tui.mcp.cwd.${cwd}` as MessageKey) : scrubLine(String(s.cwd)),
      }),
    );
    // anything but an active sandbox is said as it is: the server has the person's rights
    if (sandbox !== 'active') out.push(t('tui.mcp.unsandboxed'));
  }
  return out;
}

/** The lines /status adds for the servers (none when no server is configured). */
export function mcpStatusLine(t: Translator, list: readonly McpServerStatus[]): string[] {
  if (list.length === 0) return [];
  const ready = list.filter((s) => s.state === 'ready').length;
  const out = [t('tui.status.mcp', { count: list.length, ready, other: list.length - ready })];
  const blocked = list.reduce((n, s) => n + count(s.blocked), 0);
  if (blocked > 0) out.push(t('tui.status.mcp_blocked', { count: blocked }));
  return out;
}

/** The short part of the status line ("MCP 1/2 ready"), or undefined when no server is configured. */
export function mcpShort(t: Translator, list: readonly McpServerStatus[]): string | undefined {
  if (list.length === 0) return undefined;
  const ready = list.filter((s) => s.state === 'ready').length;
  const bad = list.filter((s) => needsAttention(s) || count(s.blocked) > 0).length;
  return bad > 0
    ? t('tui.status.mcp_short_bad', { ready, count: list.length, bad })
    : t('tui.status.mcp_short', { ready, count: list.length });
}

/** The sandbox sentence (the one /status has) and, for /sandbox, what it means for the person. */
export function sandboxLine(t: Translator, sb: HostStatus['sandbox']): string {
  if (sb.mode === 'off') return t('tui.status.sandbox_off');
  if (sb.status.state === 'active')
    return t(sb.status.network ? 'tui.status.sandbox_on_cut' : 'tui.status.sandbox_on', {
      kind: scrubLine(String(sb.status.kind)),
    });
  return t(sb.mode === 'required' ? 'tui.status.sandbox_refuse' : 'tui.status.sandbox_none', {
    reason: scrubLine(sb.status.state === 'unavailable' ? String(sb.status.reason) : 'unknown'),
  });
}

export function sandboxLines(t: Translator, sb: HostStatus['sandbox']): string[] {
  const note: MessageKey =
    sb.mode === 'off'
      ? 'tui.sandbox.note_off'
      : sb.status.state === 'active'
        ? 'tui.sandbox.note_active'
        : sb.mode === 'required'
          ? 'tui.sandbox.note_refuse'
          : 'tui.sandbox.note_none';
  return [sandboxLine(t, sb), t(note), t('tui.sandbox.mcp')];
}

/**
 * A tool that comes from an MCP server: its name starts with `mcp__` (the registry names them so, and no builtin can
 * have that prefix). Its approval is marked and can never be remembered, whatever the request says.
 */
export const isExternalTool = (tool: string): boolean => /^mcp__/i.test(tool);
