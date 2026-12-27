// SPDX-License-Identifier: Apache-2.0
//
// Slash commands: parsing and the decision about what a command line means, as pure functions. The App carries out
// the decision (it owns the session). An unknown command is a notice, never a prompt to the model and never a crash.
import { isApprovalMode, type ApprovalMode } from '@frapto/agent-core';
import type { MessageKey, Params } from '../messages/index.ts';

export interface ParsedSlash {
  cmd: string;
  args: string[];
}

/**
 * `/word args...` where `word` is letters and dashes. A line like `/etc/hosts is odd` or `/` is a prompt, not a
 * command. (A prompt that must start with a command word can be written with a leading space.)
 */
export function parseSlash(line: string): ParsedSlash | undefined {
  const m = /^\/([A-Za-z][A-Za-z-]{0,30})(?:\s+([\s\S]*))?$/.exec(line.trimEnd());
  if (m === null) return undefined;
  const rest = (m[2] ?? '').trim();
  return { cmd: (m[1] ?? '').toLowerCase(), args: rest === '' ? [] : rest.split(/\s+/) };
}

export interface CommandInfo {
  name: string;
  aliases: readonly string[];
  usage: string;
  help: MessageKey;
}

export const COMMANDS: readonly CommandInfo[] = [
  { name: 'help', aliases: ['?'], usage: '/help', help: 'tui.help.help' },
  { name: 'new', aliases: ['clear'], usage: '/new', help: 'tui.help.new' },
  { name: 'resume', aliases: [], usage: '/resume', help: 'tui.help.resume' },
  { name: 'undo', aliases: [], usage: '/undo', help: 'tui.help.undo' },
  { name: 'compact', aliases: [], usage: '/compact [focus]', help: 'tui.help.compact' },
  {
    name: 'approval',
    aliases: ['mode'],
    usage: '/approval [mode]',
    help: 'tui.help.approval',
  },
  { name: 'route', aliases: [], usage: '/route [name]', help: 'tui.help.route' },
  { name: 'trust', aliases: [], usage: '/trust', help: 'tui.help.trust' },
  { name: 'status', aliases: [], usage: '/status', help: 'tui.help.status' },
  { name: 'mcp', aliases: [], usage: '/mcp', help: 'tui.help.mcp' },
  { name: 'sandbox', aliases: [], usage: '/sandbox', help: 'tui.help.sandbox' },
  { name: 'exit', aliases: ['quit'], usage: '/exit', help: 'tui.help.exit' },
];

export type Plan =
  | { do: 'help' }
  | { do: 'exit' }
  | { do: 'new' }
  | { do: 'undo' }
  /** `focus`: what the person wants the summary to keep (one line, at most MAX_FOCUS_CHARS); `cut`: it was shortened. */
  | { do: 'compact'; focus?: string; cut?: true }
  | { do: 'resume' }
  | { do: 'trust' }
  | { do: 'status' }
  | { do: 'mcp' }
  | { do: 'sandbox' }
  | { do: 'approval'; mode: ApprovalMode }
  | { do: 'route'; route: string }
  | { do: 'notice'; key: MessageKey; params?: Params; tone?: 'info' | 'warn' | 'error' };

export interface PlanContext {
  busy: boolean;
  mode: ApprovalMode;
  route: string;
}

/** The most a /compact focus can be (agent-core caps it again, and puts it in the summariser's user message). */
export const MAX_FOCUS_CHARS = 500;

/** The focus is typed by the person (so it is theirs), but it is one plain line: no control or format characters. */
function focusOf(args: readonly string[]): { focus: string; cut: boolean } | undefined {
  const words = args.map((a) => a.replace(/[\p{C}]/gu, '')).filter((a) => a !== '');
  if (words.length === 0) return undefined;
  const all = words.join(' ');
  const chars = [...all];
  if (chars.length <= MAX_FOCUS_CHARS) return { focus: all, cut: false };
  return { focus: chars.slice(0, MAX_FOCUS_CHARS).join('').trimEnd(), cut: true };
}

const ROUTE = /^[^\s\p{C}]{1,100}$/u;

export function planCommand(p: ParsedSlash, ctx: PlanContext): Plan {
  const name = COMMANDS.find((c) => c.name === p.cmd || c.aliases.includes(p.cmd))?.name;
  const busy: Plan = { do: 'notice', key: 'tui.cmd.busy', tone: 'warn' };
  switch (name) {
    case 'help':
      return { do: 'help' };
    case 'exit':
      return { do: 'exit' };
    case 'status':
      return { do: 'status' };
    case 'mcp':
      return { do: 'mcp' };
    case 'sandbox':
      return { do: 'sandbox' };
    case 'new':
      return ctx.busy ? busy : { do: 'new' };
    case 'resume':
      return ctx.busy ? busy : { do: 'resume' };
    case 'undo':
      return ctx.busy ? busy : { do: 'undo' };
    case 'compact': {
      if (ctx.busy) return busy;
      const f = focusOf(p.args);
      if (f === undefined) return { do: 'compact' };
      return { do: 'compact', focus: f.focus, ...(f.cut ? { cut: true as const } : {}) };
    }
    case 'trust':
      return ctx.busy ? busy : { do: 'trust' };
    case 'approval': {
      const [want, confirm, ...extra] = p.args;
      if (want === undefined)
        return { do: 'notice', key: 'tui.cmd.approval_current', params: { mode: ctx.mode } };
      if (
        !isApprovalMode(want) ||
        extra.length > 0 ||
        (confirm !== undefined && confirm !== 'confirm')
      )
        return { do: 'notice', key: 'tui.cmd.approval_usage', tone: 'warn' };
      if (ctx.busy) return busy;
      if (want === 'full-auto' && confirm !== 'confirm')
        return { do: 'notice', key: 'tui.cmd.full_auto_confirm', tone: 'warn' };
      if (want !== 'full-auto' && confirm !== undefined)
        return { do: 'notice', key: 'tui.cmd.approval_usage', tone: 'warn' };
      return { do: 'approval', mode: want };
    }
    case 'route': {
      const [want, ...extra] = p.args;
      if (want === undefined)
        return { do: 'notice', key: 'tui.cmd.route_current', params: { route: ctx.route } };
      if (extra.length > 0 || !ROUTE.test(want))
        return { do: 'notice', key: 'tui.cmd.route_usage', tone: 'warn' };
      if (ctx.busy) return busy;
      return { do: 'route', route: want };
    }
    default:
      return {
        do: 'notice',
        key: 'tui.cmd.unknown',
        params: { name: p.cmd.slice(0, 24) },
        tone: 'warn',
      };
  }
}
