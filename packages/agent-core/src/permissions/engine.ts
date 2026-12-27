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
//     A tool with `alwaysAsk: true` is judged by 1-2 as everyone else (a deny stands), then ALWAYS asks, with the
//     fixed reason and `canRemember: false`: no allow rule, trust, mode or remembered answer lifts it.
//  5. the mode's default (the plan's table)
//     Also asked, in EVERY mode and never remembered: a command that cannot be read (too big, a work budget spent,
//     a command word built at run time such as `$x -rf /`), a command that mentions a file that makes something
//     run later (destructive.ts, `execConfig`), a WRITE to a project file that decides what a later command
//     runs (`package.json`, `Makefile`, `Dockerfile`, ... see SCRIPT_CONFIG), and every command on Windows.
//  6. a session that has taken in an `external` tool result: every allow of a write / exec / network call
//     becomes an ask (reads stay)
//
// FULL-AUTO IS A BEST-EFFORT TEXT POLICY. It runs what the engine can read and finds harmless; it asks about
// what it cannot read (`$'..'` strings, complex `${..}`, unbalanced quotes, hidden characters, a command word
// built at run time, too much text). It cannot know what a script the model wrote earlier will do, what an alias
// or a function from a startup file means, or what a program does with its arguments. The optional shell sandbox
// (off by default, a deny list, Linux only so far) narrows what full-auto can reach; it is for people who accept what
// is left (docs/cli.md says so).
//
// WINDOWS is UNVERIFIED: the command splitter reads POSIX `sh` syntax, and `cmd.exe` / PowerShell read other
// things (`^`, `%VAR%`, backtick escapes). On win32 every command is asked about (never remembered, no allow rule
// applies); deny rules and the built-in deny list still win. File tools are not affected.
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

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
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
import {
  assessCommand,
  leadingProgram,
  OPAQUE_PROGRAMS,
  pathContext,
  type PathContext,
} from './destructive.js';
import { isScriptConfigPath } from './shellPaths.js';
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
  /** The platform the commands run on (default: this process's). `win32` makes every command ask. */
  platform?: NodeJS.Platform;
  /**
   * The home directories of the account (the first is what `~` means in a command). Default: os.homedir().
   * Shell commands are read as text; these let `~/.local/*` be matched against what lives there.
   */
  homes?: readonly string[];
  /**
   * Absolute paths that no shell command may name, read or write without a question: where Frapto keeps its
   * settings, data and relay token, credential directories (`Workspace.protectedLocations()`). The built-in
   * list (credentials under each home, /proc, /sys, the run directory) always applies as well.
   */
  protectedPaths?: readonly string[];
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

const REASON_ALWAYS_ASK = 'external tool: always asks';
const REASON_PREVIEW = 'preview: what is shown does not cover everything the action will do';
const REASON_NETWORK = 'flag: the tool uses the network';
const REASON_SENSITIVE =
  'flag: the command names a credential file, the Frapto relay or its settings';
const REASON_RISKY = 'flag: a risky command (deletes, publishes, changes owners, uses the network)';
const REASON_TAINT =
  'taint: this session has read content from an external source; automatic approval is off until /new';
const REASON_TOOL_UNREADABLE = 'flag: this tool runs something the permission rules cannot read';
const REASON_UNSAFE_PREFIX = 'flag: shell syntax the rules cannot check';
const REASON_UNREADABLE = 'flag: a command the permission rules cannot read';
const REASON_EXEC_CONFIG =
  'flag: the command names a file or setting that makes something run later (hooks, startup files, CI, git settings)';
const REASON_SCRIPT_CONFIG = 'flag: a project file that decides what a later command runs';
const REASON_WRITE_OUTSIDE =
  'flag: the command writes a file outside the working directory (or one whose place cannot be told)';
const REASON_WIN32 = 'flag: command checks are not verified on Windows; every command asks';

/** Files a WRITE to which changes what a later command does: the list lives in shellPaths.ts (the shell checks use it too). */
const isScriptConfig = (path: string): boolean => isScriptConfigPath(toPosix(path));

/** Unsafe constructs that `full-auto` does not run, because what they do cannot be told from the text. */
const FULL_AUTO_ASKS = new Set([
  'ansi_c_quote',
  'expansion',
  'unbalanced_quote',
  'malformed',
  'hidden_char',
]);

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

function defaultHomes(): string[] {
  try {
    const h = homedir();
    return isAbsolute(h) ? [h] : [];
  } catch {
    return [];
  }
}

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
  private readonly decided = new Map<string, Assessed['memory'] | undefined>();
  private readonly platform: NodeJS.Platform;
  private readonly paths: PathContext;

  constructor(o: PermissionEngineOptions) {
    if (!isApprovalMode(o.mode)) throw new TypeError('unknown approval mode');
    if (typeof o.root !== 'string' || !isAbsolute(o.root)) {
      throw new TypeError('the permission engine needs the absolute workspace root');
    }
    this.mode = o.mode;
    // Path rules are relative to the real root (the workspace's verdicts carry real paths). A root that cannot
    // be resolved is an error here, not a rule set that silently matches nothing.
    try {
      this.root = realpathSync(o.root);
    } catch {
      throw new TypeError('the workspace root of the permission engine does not exist');
    }
    this.platform = o.platform ?? process.platform;
    this.paths = pathContext({
      root: this.root,
      homes: o.homes ?? defaultHomes(),
      protectedPaths: o.protectedPaths ?? [],
      uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    });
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
    let memory: Assessed['memory'] | undefined;
    let cause: string;
    try {
      const a = this.assess(p);
      out = a.decision;
      memory = out.kind === 'ask' && out.canRemember ? a.memory : undefined;
      cause = out.kind === 'allow' ? 'allowed' : out.reason;
      if (out.kind === 'allow' && tainted && p.tool.kind !== 'read') {
        out = { kind: 'ask', reason: REASON_TAINT, canRemember: false };
        cause = REASON_TAINT;
        memory = undefined;
      }
    } catch {
      out = { kind: 'deny', reason: 'the permission check failed' };
      cause = 'the permission check failed';
    }
    try {
      const id = p.call.id;
      if (typeof id === 'string') {
        this.decided.delete(id);
        this.decided.set(id, memory);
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
    // What is remembered is what `decide` judged for this call id, not what the caller supplies now: a call that
    // `decide` never saw, or judged not rememberable, remembers nothing; and an id is used once.
    try {
      const id = p.call.id;
      if (typeof id !== 'string' || !this.decided.has(id)) return;
      const memory = this.decided.get(id);
      this.decided.delete(id);
      if (memory === undefined) return;
      if (memory.kind === 'command') {
        if (this.rememberedCommands.size >= MAX_REMEMBERED) return;
        this.rememberedCommands.add(memory.key);
      } else {
        if (this.rememberedPaths.size + memory.keys.length > MAX_REMEMBERED) return;
        for (const k of memory.keys) this.rememberedPaths.add(k);
      }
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
    const normal = kind === 'exec' ? this.assessExec(p) : this.assessFiles(p, kind);
    // "always ask": a deny (the rules, the built-in list, a flagged path) is stronger and stands; everything
    // else (an allow, a mode, a remembered answer, any other ask) becomes one fixed ask that cannot be remembered.
    if (p.tool.alwaysAsk === true && normal.decision.kind !== 'deny') {
      return ask(REASON_ALWAYS_ASK, false);
    }
    return normal;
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
    const cwdVerdict = p.verdicts[0];
    const a = assessCommand(
      parsed,
      this.paths,
      cwdVerdict !== undefined && cwdVerdict.ok ? cwdVerdict.real : this.root,
    );

    // 2. deny
    if (a.denied !== undefined)
      return deny(`the built-in deny list refuses this command (${a.denied})`);
    for (const { c, source } of this.denyRules) {
      if (c.rule.tool !== p.tool.name) continue;
      if (c.command.some((m) => a.candidates.some((t) => m(t)))) {
        return deny(`a deny rule of the ${source} permissions file refuses this command`);
      }
    }

    // Windows: nothing here is verified, so a person decides every command (the denies above still apply)
    if (this.platform === 'win32') return ask(REASON_WIN32, false);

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
    if (a.execConfig) return ask(REASON_EXEC_CONFIG, false);
    if (a.writesOutside) return ask(REASON_WRITE_OUTSIDE, false);
    if (a.writesScript) return ask(REASON_SCRIPT_CONFIG, false);
    if (a.unreadable) return ask(REASON_UNREADABLE, false);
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
    if (this.mode === 'full-auto') {
      const hard = parsed.unsafe.filter((u) => FULL_AUTO_ASKS.has(u));
      if (hard.length === 0) return allow();
      const names = hard.map((u) => UNSAFE_TEXT[u] ?? u).join(', ');
      return ask(`${REASON_UNSAFE_PREFIX} (${names}); even full-auto asks`, false);
    }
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
    if (kind === 'write') {
      for (const v of oks) {
        if (isScriptConfig(v.real) || isScriptConfig(v.abs))
          return ask(REASON_SCRIPT_CONFIG, false);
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
