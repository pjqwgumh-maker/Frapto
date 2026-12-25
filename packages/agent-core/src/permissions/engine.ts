// SPDX-License-Identifier: Apache-2.0
//
// The permission engine: one pure decision per tool call, from the call, the workspace's verdicts on its paths,
// the rules, the mode and the session state. It never reads tool output or anything the model wrote besides the
// call itself, and it fails closed: any exception is a deny.
//
// ORDER of `decide` (the plan's, with the choices made where it left room):
//  1. a path the workspace protects (`ok: false`), or a call whose paths and verdicts do not line up   -> deny
//  2. a deny rule (built-in, user, project; a command is matched whole and segment by segment and in every
//     reading of each segment, see destructive.ts), or the built-in structural denies                   -> deny
//  3. "always ask": a preview that is incomplete, a network tool, a path outside the workspace, `.git`, `.env*`,
//     files that make something run later (`exec_config`, `shell_startup`), a command that names a credential
//     or Frapto file (SENSITIVE), and RISKY commands                                                    -> ask
//     Nothing overrides these except: an explicit USER allow rule (or a session memory, which never covers a
//     risky command) that matches EVERY segment lets a RISKY command through. A project file cannot, and no
//     rule lifts the built-in deny, a flagged path, SENSITIVE, an incomplete preview or the network.
//  4. an allow rule: for a command only when the line has no `unsafe` construct, no segment starts with a
//     shell / `eval` / `env` / assignment, and EVERY segment matches; for a file tool when the real path of
//     every path matches                                                                               -> allow
//  5. the mode's default (the plan's table)
//  6. a session that has taken in an `external` tool result: every allow of a write / exec / network call
//     becomes an ask (reads stay)
//
// The text of an ask reason is FIXED text chosen here ("flag: ...", "rule: ...", "mode: ...", "taint: ...",
// "preview: ..."), never a piece of the command, the path or anything a model wrote: an approval screen cannot be
// made to say something else through it.
//
// `remember` (the "always allow" answer) adds an EXACT entry to the session only: the whole normalised command,
// or the real path of one file for one tool. It re-derives for itself whether the call could be remembered
// (the caller's `canRemember` is not trusted) and does nothing for anything that was not an ordinary
// `ask`. There is no persistent writer: a permission file is only ever written by a person (and
// `.frapto/permissions.toml` is `exec_config`, so the agent's own edit of it always asks).

import { isAbsolute, relative, sep } from 'node:path';
import { parseCommand, type ParsedCommand, type ParsedSegment } from '../shell/split.js';
import type {
  AgentState,
  Decision,
  PathVerdict,
  PermissionGate,
  PlannedCall,
  ToolKind,
} from '../types.js';
import { assessCommand, leadingProgram, OPAQUE_PROGRAMS } from './destructive.js';
import {
  compileRules,
  pathPatternMatches,
  toPosix,
  type CompiledRule,
  type RuleSet,
} from './rules.js';

export type ApprovalMode = 'suggest' | 'auto-edit' | 'full-auto';
export const APPROVAL_MODES: readonly ApprovalMode[] = ['suggest', 'auto-edit', 'full-auto'];
export const isApprovalMode = (m: unknown): m is ApprovalMode =>
  typeof m === 'string' && (APPROVAL_MODES as readonly string[]).includes(m);

/** What the engine reports about a decision, for an audit log. Never carries a command, a path or any text of the call. */
export interface AuditEntry {
  tool: string;
  decision: 'allow' | 'ask' | 'deny';
  /** The fixed reason text (ask / deny) or `allowed by ...`. */
  cause: string;
  mode: ApprovalMode;
  tainted: boolean;
}

export interface PermissionEngineOptions {
  mode: ApprovalMode;
  /** Rules of the user's own permissions file. Its allow rules may lift RISKY. */
  user: RuleSet;
  /** Rules of the project's file, already filtered by trust (`loadProjectRules`). Its allow rules never lift RISKY. */
  project: RuleSet;
  /** The workspace root (its real path): path rules are relative to it. */
  root: string;
  /** Told about every decision; errors thrown by it are ignored. */
  audit?: (entry: AuditEntry) => void;
}

interface Assessed {
  decision: Decision;
  /** What `remember` would store for this call, when the decision is an ask that may be remembered. */
  memory?: { kind: 'command'; key: string } | { kind: 'paths'; keys: string[] };
}

const MAX_REMEMBERED = 2000;
const MAX_REMEMBER_COMMAND_CHARS = 4096;
const MAX_DECIDED_IDS = 512;

const deny = (reason: string): Assessed => ({ decision: { kind: 'deny', reason } });
const ask = (reason: string, canRemember: boolean, memory?: Assessed['memory']): Assessed => ({
  decision: { kind: 'ask', reason, canRemember },
  ...(canRemember && memory !== undefined ? { memory } : {}),
});
const allow = (): Assessed => ({ decision: { kind: 'allow' } });

const FLAG_REASONS: Record<string, string> = {
  outside_workspace: 'flag: the path is outside the working directory',
  symlink_escape: 'flag: the path leads out of the working directory through a symbolic link',
  git_internal: 'flag: the path is inside .git (hooks and config there run code)',
  dotenv: 'flag: the path is a .env file',
  exec_config:
    'flag: the path is a file that makes something run later (project or tool configuration)',
  shell_startup: 'flag: the path is a shell startup file',
};
/** The flags that make a path ask in every mode, in the order they are reported. */
const ASK_FLAGS = [
  'outside_workspace',
  'symlink_escape',
  'git_internal',
  'dotenv',
  'exec_config',
  'shell_startup',
] as const;

const REASON_PREVIEW = 'preview: what is shown does not cover everything the action will do';
const REASON_NETWORK = 'flag: the tool uses the network';
const REASON_SENSITIVE =
  'flag: the command names a credential file, the Frapto relay or its settings';
const REASON_RISKY = 'flag: a risky command (deletes, publishes, changes owners, uses the network)';
const REASON_TAINT =
  'taint: this session has read content from an external source; automatic approval is off until /new';
const REASON_TOOL_UNREADABLE = 'flag: this tool runs something the permission rules cannot read';
const REASON_UNSAFE_PREFIX = 'flag: shell syntax the rules cannot check';

const UNSAFE_TEXT: Record<string, string> = {
  command_substitution: 'command substitution',
  process_substitution: 'process substitution',
  heredoc: 'here-document',
  redirect_write: 'writes to a file',
  unbalanced_quote: 'unbalanced quote',
  background: 'background job',
  ansi_c_quote: 'a dollar-quote string',
  expansion: 'a complex ${} expansion',
  grouping: 'grouping',
  hidden_char: 'hidden or control characters',
  malformed: 'text that is not valid',
};

export class PermissionEngine implements PermissionGate {
  private mode: ApprovalMode;
  private readonly root: string;
  private readonly denyRules: { c: CompiledRule; source: 'user' | 'project' }[];
  private readonly allowUser: CompiledRule[];
  private readonly allowProject: CompiledRule[];
  private readonly audit: ((e: AuditEntry) => void) | undefined;
  private readonly rememberedCommands = new Set<string>();
  private readonly rememberedPaths = new Set<string>();
  /** call id -> may this call be remembered (the answer decide gave). Bounded; consulted by `remember`. */
  private readonly decided = new Map<string, boolean>();

  constructor(o: PermissionEngineOptions) {
    if (!isApprovalMode(o.mode)) throw new TypeError('unknown approval mode');
    if (typeof o.root !== 'string' || !isAbsolute(o.root)) {
      throw new TypeError('the permission engine needs the absolute workspace root');
    }
    this.mode = o.mode;
    this.root = o.root;
    this.audit = o.audit;
    // The list a rule arrives in decides where it came from; its own `source` field is not believed.
    this.denyRules = [
      ...compileRules(o.user.deny).map((c) => ({ c, source: 'user' as const })),
      ...compileRules(o.project.deny).map((c) => ({ c, source: 'project' as const })),
    ];
    this.allowUser = compileRules(o.user.allow);
    this.allowProject = compileRules(o.project.allow);
  }

  setMode(m: ApprovalMode): void {
    if (!isApprovalMode(m)) throw new TypeError('unknown approval mode');
    this.mode = m;
  }

  getMode(): ApprovalMode {
    return this.mode;
  }

  decide(p: PlannedCall, state: Readonly<AgentState>): Decision {
    // a missing state is treated as the most cautious one
    const tainted = (state as AgentState | undefined)?.tainted !== false;
    let out: Decision;
    let remembers = false;
    let cause: string;
    try {
      const a = this.assess(p);
      out = a.decision;
      remembers = out.kind === 'ask' && out.canRemember && a.memory !== undefined;
      cause = out.kind === 'allow' ? 'allowed' : out.reason;
      if (out.kind === 'allow' && tainted && p.tool.kind !== 'read') {
        out = { kind: 'ask', reason: REASON_TAINT, canRemember: false };
        cause = REASON_TAINT;
        remembers = false;
      }
    } catch {
      out = { kind: 'deny', reason: 'the permission check failed' };
      cause = 'the permission check failed';
    }
    try {
      const id = p.call.id;
      if (typeof id === 'string') {
        this.decided.delete(id);
        this.decided.set(id, remembers);
        if (this.decided.size > MAX_DECIDED_IDS) {
          const first = this.decided.keys().next();
          if (!first.done) this.decided.delete(first.value);
        }
      }
    } catch {
      /* the id is only a safeguard */
    }
    if (this.audit !== undefined) {
      try {
        this.audit({
          tool: String(p.tool?.name ?? ''),
          decision: out.kind,
          cause,
          mode: this.mode,
          tainted,
        });
      } catch {
        /* an audit sink that throws must not change a decision */
      }
    }
    return out;
  }

  remember(p: PlannedCall): void {
    try {
      const prior = this.decided.get(p.call.id);
      if (prior === false) return; // decide said this one may not be remembered
      const a = this.assess(p);
      if (a.decision.kind !== 'ask' || !a.decision.canRemember || a.memory === undefined) return;
      if (a.memory.kind === 'command') {
        if (this.rememberedCommands.size >= MAX_REMEMBERED) return;
        this.rememberedCommands.add(a.memory.key);
      } else {
        if (this.rememberedPaths.size + a.memory.keys.length > MAX_REMEMBERED) return;
        for (const k of a.memory.keys) this.rememberedPaths.add(k);
      }
      this.decided.delete(p.call.id);
    } catch {
      /* nothing is remembered when anything is unclear */
    }
  }

  // ------------------------------------------------------------------------------------------- assessment

  private assess(p: PlannedCall): Assessed {
    const kind: ToolKind = p.tool.kind;
    if (kind !== 'read' && kind !== 'write' && kind !== 'exec' && kind !== 'network') {
      return deny('the tool has an unknown kind');
    }
    if (!Array.isArray(p.verdicts) || p.verdicts.length !== p.summary.paths.length) {
      return deny('the paths of the call could not be checked');
    }
    for (const v of p.verdicts) {
      if (!v.ok) {
        return deny(
          v.reason === 'protected' ? `protected path: ${v.message}` : `bad path: ${v.message}`,
        );
      }
    }
    return kind === 'exec' ? this.assessExec(p) : this.assessFiles(p, kind);
  }

  private mayRememberBase(p: PlannedCall): boolean {
    return p.summary.previewIncomplete !== true;
  }

  // ------------------------------------------------------------------------------------------- commands

  /** The command that will run: from the arguments; it must equal the one the person is shown. */
  private commandOf(p: PlannedCall): { cmd: string } | { mismatch: true } | undefined {
    const args = p.args;
    const fromArgs =
      typeof args === 'object' && args !== null
        ? (args as { command?: unknown }).command
        : undefined;
    const shown = p.summary.command;
    if (typeof fromArgs === 'string') {
      return shown !== undefined && shown !== fromArgs ? { mismatch: true } : { cmd: fromArgs };
    }
    return typeof shown === 'string' ? { cmd: shown } : undefined;
  }

  private assessExec(p: PlannedCall): Assessed {
    const found = this.commandOf(p);
    if (found === undefined) return ask(REASON_TOOL_UNREADABLE, false);
    if ('mismatch' in found) return deny('the command shown differs from the command to run');
    const parsed = parseCommand(found.cmd);
    const a = assessCommand(parsed);

    // 2. deny
    if (a.denied !== undefined)
      return deny(`the built-in deny list refuses this command (${a.denied})`);
    for (const { c, source } of this.denyRules) {
      if (c.rule.tool !== p.tool.name) continue;
      if (c.command.some((m) => a.candidates.some((t) => m(t)))) {
        return deny(`a deny rule of the ${source} permissions file refuses this command`);
      }
    }

    const userAllows = this.allowsEverySegment(p.tool.name, parsed, [this.allowUser]);
    const anyAllows = this.allowsEverySegment(p.tool.name, parsed, [
      this.allowUser,
      this.allowProject,
    ]);
    const remembered = this.rememberedCommands.has(parsed.normalized);

    // 3. always ask
    if (p.summary.previewIncomplete === true) return ask(REASON_PREVIEW, false);
    const cwd = p.verdicts[0];
    if (cwd !== undefined && cwd.ok && (!cwd.inside || cwd.flags.includes('symlink_escape'))) {
      return ask(FLAG_REASONS['outside_workspace'] as string, false);
    }
    if (a.sensitive) return ask(REASON_SENSITIVE, false);
    if (a.risky && !userAllows) return ask(REASON_RISKY, false);

    // 4. allow
    if (userAllows || (!a.risky && (anyAllows || remembered))) return allow();

    // 5. mode
    const clean = parsed.unsafe.length === 0;
    const rememberable =
      clean &&
      !a.risky &&
      this.mayRememberBase(p) &&
      parsed.normalized.length <= MAX_REMEMBER_COMMAND_CHARS &&
      parsed.segments.length > 0;
    if (this.mode === 'full-auto') return allow();
    if (!clean) {
      const names = parsed.unsafe.map((u) => UNSAFE_TEXT[u] ?? u).join(', ');
      return ask(`${REASON_UNSAFE_PREFIX} (${names}); allow rules do not apply`, false);
    }
    return ask(
      `mode: ${this.mode} asks before running a command`,
      rememberable,
      rememberable ? { kind: 'command', key: parsed.normalized } : undefined,
    );
  }

  /** True when the line is clean, has at least one segment, and every segment is allowed by a rule list. */
  private allowsEverySegment(
    tool: string,
    parsed: ParsedCommand,
    lists: CompiledRule[][],
  ): boolean {
    if (parsed.unsafe.length > 0 || parsed.segments.length === 0) return false;
    const rules = lists.flatMap((l) => l.filter((c) => c.rule.tool === tool));
    if (rules.length === 0) return false;
    return parsed.segments.every((seg) => this.segmentAllowed(seg, rules));
  }

  private segmentAllowed(seg: ParsedSegment, rules: CompiledRule[]): boolean {
    const lead = leadingProgram(seg);
    // a line that starts with an assignment or a program that runs text as a program is not judged by its text
    if (seg.words.length === 0 || lead.assignment || OPAQUE_PROGRAMS.has(lead.name)) return false;
    return rules.some((c) => c.command.some((m) => m(seg.text)));
  }

  // ------------------------------------------------------------------------------------------- file tools

  private relOf(path: string): string | undefined {
    const r = relative(this.root, path);
    if (r === '') return '';
    if (r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r)) return undefined;
    return toPosix(r);
  }

  /** One allow / deny pattern list of a rule against one path (the real path, and the path as typed). */
  private rulePathMatch(
    c: CompiledRule,
    v: Extract<PathVerdict, { ok: true }>,
    folding: boolean,
  ): boolean {
    const real = toPosix(v.real);
    const abs = toPosix(v.abs);
    return c.path.some((pat) => {
      const byReal = pathPatternMatches(
        pat,
        real,
        v.inside ? this.relOf(v.real) : undefined,
        folding,
      );
      const byAbs = pathPatternMatches(pat, abs, this.relOf(v.abs), folding);
      // deny: either spelling is enough; allow: the path as typed must pass too (a link to elsewhere)
      return folding ? byReal || byAbs : byReal && byAbs;
    });
  }

  private assessFiles(p: PlannedCall, kind: 'read' | 'write' | 'network'): Assessed {
    const oks = p.verdicts.filter((v): v is Extract<PathVerdict, { ok: true }> => v.ok);
    // 2. deny rules (a tool with no path is denied by the pattern `*` / `**`)
    for (const { c, source } of this.denyRules) {
      if (c.rule.tool !== p.tool.name) continue;
      const hit =
        oks.length === 0
          ? c.path.some((pat) => pat.toolWide)
          : oks.some((v) => this.rulePathMatch(c, v, true));
      if (hit) return deny(`a deny rule of the ${source} permissions file refuses this action`);
    }
    // 3. always ask
    if (p.summary.previewIncomplete === true) return ask(REASON_PREVIEW, false);
    if (kind === 'network') return ask(REASON_NETWORK, false);
    for (const flag of ASK_FLAGS) {
      for (const v of oks) {
        const hit =
          flag === 'outside_workspace'
            ? !v.inside || v.flags.includes(flag)
            : v.flags.includes(flag);
        if (hit) return ask(FLAG_REASONS[flag] as string, false);
      }
    }
    if (oks.length === 0) {
      // nothing to check: a read has nothing to leak, a write without a path cannot be judged
      return kind === 'read' ? allow() : ask('flag: the action names no path to check', false);
    }
    // 4. allow rules (user or project), or an exact earlier "always"
    const rules = [...this.allowUser, ...this.allowProject].filter(
      (c) => c.rule.tool === p.tool.name,
    );
    if (oks.every((v) => rules.some((c) => this.rulePathMatch(c, v, false)))) return allow();
    const keys = oks.map((v) => `${p.tool.name}\0${v.real}`);
    if (kind === 'write' && keys.every((k) => this.rememberedPaths.has(k))) return allow();
    // 5. mode
    if (kind === 'read' || this.mode !== 'suggest') return allow();
    return ask(
      'mode: suggest asks before changing a file',
      this.mayRememberBase(p),
      this.mayRememberBase(p) ? { kind: 'paths', keys } : undefined,
    );
  }
}
