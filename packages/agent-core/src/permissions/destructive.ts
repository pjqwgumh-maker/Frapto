// SPDX-License-Identifier: Apache-2.0
//
// What is dangerous about a command line, from its text alone: the built-in deny list, the "always ask" list,
// and the names of credential files. The engine (engine.ts) decides what to DO about it.
//
// A pattern list is not enough on its own: `/bin/rm -fr /`, `rm -r -f /`, `sudo -u x rm -rf /`, `git -C d push -f`,
// `bash -c 'rm -rf /'` and `"r"m -rf /` all do what `rm -rf /*` names. So every segment is also read as the
// command it really runs, and the patterns are matched against those readings too ("views"):
//  - leading `NAME=value` assignments are dropped; the program is named by its base name (`/bin/rm` is `rm`);
//  - wrappers (`sudo`, `env`, `nohup`, `timeout`, `xargs`, `find -exec`, shell keywords ...) are looked through:
//    every later word is tried as the start of the real command (over-approximating on purpose: a false match
//    only means a question or a refusal, a miss means a missed deny);
//  - `sh -c STRING`, `bash -lc STRING` and `eval STRING` are read recursively (depth and work are bounded);
//  - `rm` is rewritten to its flags (`rm -rf` / `rm -r` / `rm -f`) and operands whatever the spelling of the
//    flags (`-fr`, `-Rf`, `--recursive --force`); `git` loses its global options (`-C dir`, `-c k=v`);
//    `chmod` / `chown` / `chgrp` with `-R` or `--recursive` become `... -R`.
//
// The limits (documented in docs/cli.md, Task 18): a command assembled at run time (`$(printf r)m`, a variable, a
// script the model wrote earlier) cannot be read. Such a line is reported `unsafe` by the splitter, so no allow
// rule applies to it, and in `suggest` / `auto-edit` mode it is asked about; only `full-auto` runs it, and the
// sandbox of Phase 3b is what bounds `full-auto`.

import { expandBraces } from '../tools/glob.js';
import { parseCommand, type ParsedCommand, type ParsedSegment } from '../shell/split.js';
import { compileRules, type CompiledRule, type Rule } from './rules.js';

const rule = (...match: string[]): Rule => ({ tool: 'run_command', match, source: 'builtin' });

/** Refused in every mode and by every rule file; an allow rule cannot bring them back. */
export const BUILTIN_DENY: Rule[] = [
  rule('rm -rf /*'),
  rule('rm -rf ~*'),
  rule('mkfs*'),
  rule('dd if=* of=/dev/*'),
  rule(':(){*'),
  rule('curl * | sh'),
  rule('curl * | bash'),
  rule('wget * | sh'),
  rule('wget * | bash'),
  rule('git push --force*'),
  rule('git push -f*'),
];

/** Always asked about, whatever the mode; only an explicit user allow rule on every segment lets one through. */
export const RISKY: Rule[] = [
  rule('rm -r*'),
  rule('rm -f*'),
  rule('git reset --hard*'),
  rule('git clean*'),
  rule('chmod -R*'),
  rule('chown*'),
  rule('sudo *'),
  rule('git push*'),
  rule('npm publish*'),
  rule('ssh *'),
  rule('scp *'),
  rule('curl *'),
  rule('wget *'),
  rule('nc *'),
];

/** Also asked about (the same handling as RISKY), beyond the plan's list: the same dangers by other names. */
export const RISKY_EXTRA: Rule[] = [
  rule('chgrp*'),
  rule('dd *'),
  rule('shred*'),
  rule('find -delete'),
  rule('npm unpublish*'),
  rule('pnpm publish*'),
  rule('yarn publish*'),
  rule('bun publish*'),
  rule('ncat *'),
  rule('socat *'),
  rule('telnet *'),
  rule('sftp *'),
  rule('rsync *'),
  rule('ftp *'),
  rule('doas *'),
  rule('su *'),
];

/** Names of the files that hold credentials or the relay token (and the plan's list). */
const SENSITIVE_LITERALS = [
  'relay.json',
  'relay.lock',
  'secrets.toml',
  'cli.toml',
  '.ssh',
  '.aws',
  '.gnupg',
  '.netrc',
  'id_rsa',
  'id_ed25519',
  // beyond the plan's list
  'id_ecdsa',
  'id_dsa',
  '.git-credentials',
  '.pgpass',
  '.pypirc',
  '.npmrc',
  '.s3cfg',
  '.docker/config.json',
  '.kube/config',
  '.config/gcloud',
  '.config/gh',
  'trusted-projects.json',
  'permissions.toml',
  // where Frapto keeps its files (relay-client dirs.ts), and the variables that point there
  '.config/frapto',
  '.local/share/frapto',
  'Application Support/Frapto',
  'AppData/Roaming/Frapto',
  'AppData/Local/Frapto',
  'FRAPTO_HOME',
  'FRAPTO_RELAY_TOKEN',
];
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * A command that names one of these asks even when an allow rule matches it. Case-insensitive (case-insensitive
 * file systems), literal dots.
 */
export const SENSITIVE_NAMES = new RegExp(SENSITIVE_LITERALS.map(escapeRe).join('|'), 'i');

const DOTENV = /(?:^|[^A-Za-z0-9_])(\.env(?:\.[A-Za-z0-9_-]+)*)(?![A-Za-z0-9_-])/gi;
const DOTENV_EXEMPT = new Set(['.env.example', '.env.sample', '.env.template']);
/** Invisible code points: a spelling that hides them can still name the file on a file system that ignores them. */
const IGNORED = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;

function mentionsSensitiveText(text: string): boolean {
  const t = text.replace(IGNORED, '');
  if (SENSITIVE_NAMES.test(t)) return true;
  for (const m of t.matchAll(DOTENV)) {
    if (!DOTENV_EXEMPT.has((m[1] as string).toLowerCase())) return true;
  }
  return false;
}

const SENSITIVE_ELEMENTS = SENSITIVE_LITERALS.filter((s) => !s.includes('/') && !s.includes(' '));

/** An unquoted wildcard word could expand to a sensitive name (`cat .s*`, `cat re?ay.json`, `ls ~/.[s]sh`). */
function globCouldReach(word: string): boolean {
  if (word.length > 400) return false;
  const alts = safeBraces(word);
  for (const alt of alts) {
    // a brace group alone (`{relay,x}.json`) spells the name out
    if (alts.length > 1 && mentionsSensitiveText(alt)) return true;
    for (const el of alt.split('/')) {
      // an element that starts with a wildcard (`*`, `*.json`) would flag every `ls *`: only an element that
      // starts with a literal character and could expand to a sensitive name counts
      if (!/[*?[]/.test(el) || el.length > 120 || /^[*?[]/.test(el)) continue;
      let re = '';
      for (let i = 0; i < el.length; i++) {
        const ch = el[i] as string;
        if (ch === '*') re += '.*';
        else if (ch === '?') re += '.';
        else if (ch === '[') {
          const close = el.indexOf(']', i + 2);
          if (close > 0) {
            re += '.';
            i = close;
          } else re += '\\[';
        } else re += escapeRe(ch);
      }
      const rx = new RegExp(`^${re}$`, 'i');
      if (SENSITIVE_ELEMENTS.some((name) => rx.test(name))) return true;
    }
  }
  return false;
}

function safeBraces(word: string): string[] {
  if (!word.includes('{')) return [word];
  try {
    return expandBraces(word, 64);
  } catch {
    return [word];
  }
}

// ---------------------------------------------------------------------------------------------------- views

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'csh', 'tcsh', 'fish']);
const INTERPRETERS = new Set([
  ...SHELLS,
  'python',
  'python2',
  'python3',
  'perl',
  'ruby',
  'node',
  'php',
  'lua',
  'deno',
  'bun',
]);
const WRAPPERS = new Set([
  'sudo',
  'doas',
  'env',
  'command',
  'builtin',
  'nohup',
  'time',
  'timeout',
  'nice',
  'ionice',
  'xargs',
  'exec',
  'setsid',
  'stdbuf',
  'watch',
  'strace',
  'ltrace',
  'chroot',
  'unshare',
  'nsenter',
  'flock',
  'parallel',
  'busybox',
  'then',
  'do',
  'else',
  'elif',
  'if',
  'while',
  'until',
  '!',
  '{',
]);
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
/** Words that run another shell or an interpreter on text: no allow rule speaks for a segment that starts with one. */
export const OPAQUE_PROGRAMS = new Set([...SHELLS, 'eval', 'exec', 'source', '.', 'env', 'xargs']);

const MAX_DEPTH = 4;
const MAX_VIEWS_PER_SEGMENT = 64;

export function programName(word: string): string {
  const slash = word.lastIndexOf('/');
  let b = slash >= 0 ? word.slice(slash + 1) : word;
  b = b.toLowerCase();
  return b.endsWith('.exe') ? b.slice(0, -4) : b;
}

function rmView(args: string[]): string[] {
  let r = false;
  let f = false;
  const operands: string[] = [];
  let options = true;
  for (const a of args) {
    if (options && a === '--') options = false;
    else if (options && a.startsWith('--')) {
      if (a === '--recursive') r = true;
      else if (a === '--force') f = true;
    } else if (options && a.length > 1 && a.startsWith('-')) {
      for (const ch of a.slice(1)) {
        if (ch === 'r' || ch === 'R') r = true;
        else if (ch === 'f') f = true;
      }
    } else operands.push(a);
  }
  const flags = r || f ? [`-${r ? 'r' : ''}${f ? 'f' : ''}`] : [];
  return ['rm', ...flags, ...operands];
}

const GIT_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
]);

function gitView(args: string[]): string[] {
  let k = 0;
  while (k < args.length) {
    const a = args[k] as string;
    if (GIT_VALUE_OPTIONS.has(a)) k += 2;
    else if (a.startsWith('-')) k += 1;
    else break;
  }
  return ['git', ...args.slice(k)];
}

function recursiveOwnerView(exe: string, args: string[]): string[] {
  let recursive = false;
  const rest: string[] = [];
  for (const a of args) {
    if (a === '--recursive') recursive = true;
    else if (a.startsWith('-') && !a.startsWith('--') && a.length > 1 && /^-[A-Za-z]+$/.test(a)) {
      if (a.includes('R')) recursive = true;
      else rest.push(a);
    } else rest.push(a);
  }
  return recursive ? [exe, '-R', ...rest] : [exe, ...args];
}

function canonical(exe: string, args: string[]): string[] {
  switch (exe) {
    case 'rm':
      return rmView(args);
    case 'git':
      return gitView(args);
    case 'chmod':
    case 'chown':
    case 'chgrp':
      return recursiveOwnerView(exe, args);
    case 'find':
      return args.includes('-delete') ? ['find', '-delete'] : [exe, ...args];
    default:
      return [exe, ...args];
  }
}

/** Every reading of one program invocation and, through wrappers, of the programs it runs. */
function collectViews(
  words: string[],
  depth: number,
  out: Set<string>,
  budget: { n: number },
): void {
  if (depth > MAX_DEPTH || budget.n <= 0) return;
  budget.n--;
  let w = words;
  while (w.length > 0 && ASSIGNMENT.test(w[0] as string)) w = w.slice(1);
  if (w.length === 0) return;
  const exe = programName(w[0] as string);
  const args = w.slice(1);
  out.add(canonical(exe, args).join(' '));
  out.add([exe, ...args].join(' '));
  if (WRAPPERS.has(exe)) {
    for (let k = 1; k < w.length; k++) collectViews(w.slice(k), depth + 1, out, budget);
  }
  if (exe === 'find') {
    for (let k = 1; k < w.length; k++) {
      if (FIND_EXEC.has(w[k] as string)) collectViews(w.slice(k + 1), depth + 1, out, budget);
    }
  }
  const inner = (text: string): void => {
    const p = parseCommand(text);
    for (const s of p.segments) {
      collectViews(
        s.words.map((x) => x.text),
        depth + 1,
        out,
        budget,
      );
    }
  };
  if (SHELLS.has(exe)) {
    for (let k = 1; k < w.length; k++) {
      const a = w[k] as string;
      if (a.startsWith('-') && !a.startsWith('--')) {
        if (a.includes('c') && w[k + 1] !== undefined) {
          inner(w[k + 1] as string);
          break;
        }
      } else break;
    }
  }
  if (exe === 'eval') inner(args.join(' '));
}

export function viewsOfSegment(seg: ParsedSegment): string[] {
  const out = new Set<string>();
  collectViews(
    seg.words.map((x) => x.text),
    0,
    out,
    { n: MAX_VIEWS_PER_SEGMENT },
  );
  return [...out];
}

/** The program a segment starts with (assignments skipped), by base name; '' when it has none. */
export function leadingProgram(seg: ParsedSegment): { name: string; assignment: boolean } {
  let assignment = false;
  for (const w of seg.words) {
    if (!w.quoted && ASSIGNMENT.test(w.text)) {
      assignment = true;
      continue;
    }
    return { name: programName(w.text), assignment };
  }
  return { name: '', assignment };
}

// ------------------------------------------------------------------------------------------------ assessment

export interface CommandAssessment {
  /** Why the built-in deny list refuses this line, or undefined. Not a rule: nothing overrides it. */
  denied: string | undefined;
  /** Matches RISKY (or its extension) in some reading. */
  risky: boolean;
  /** Names a credential / Frapto file, directly or through a wildcard. */
  sensitive: boolean;
  /** The line and its segments and every reading of each, for deny rules to be matched against. */
  candidates: string[];
}

const COMPILED_DENY: CompiledRule[] = compileRules(BUILTIN_DENY);
const COMPILED_RISKY: CompiledRule[] = compileRules([...RISKY, ...RISKY_EXTRA]);
const MAX_SEGMENTS_ANALYSED = 300;

const matchesAny = (compiled: CompiledRule[], texts: readonly string[]): boolean =>
  compiled.some((c) => c.command.some((m) => texts.some((t) => m(t))));

/**
 * Does this reading of a program run what it is fed (a shell, or an interpreter started with no script, or with
 * `-`)? `python3 -m json.tool` after a `curl` is a formatter, not a way to run the download.
 */
function runsPipedText(view: string): boolean {
  const parts = view.split(' ');
  const exe = parts[0] as string;
  if (SHELLS.has(exe)) return true;
  if (!INTERPRETERS.has(exe)) return false;
  return parts.length === 1 || (parts.length === 2 && parts[1] === '-');
}

const DANGEROUS_RM_OPERAND = /^(\/|\/\*|~|~\/|~\/\*|\$HOME\/?\*?|\$\{HOME\}\/?\*?)$/;

function structuralDeny(
  parsed: ParsedCommand,
  views: Map<ParsedSegment, string[]>,
): string | undefined {
  if (/:\s*\(\s*\)\s*\{/.test(parsed.normalized)) return 'a fork bomb';
  let pipelineFetch = false;
  for (const seg of parsed.segments) {
    const piped = seg.op === '|' || seg.op === '|&';
    const lead = leadingProgram(seg).name;
    if (!piped) pipelineFetch = false;
    const vs = views.get(seg) ?? [];
    const names = new Set(vs.map((v) => v.split(' ')[0] as string));
    if (piped && pipelineFetch && vs.some(runsPipedText)) {
      return 'a download piped into a shell or interpreter';
    }
    if (lead === 'curl' || lead === 'wget' || names.has('curl') || names.has('wget'))
      pipelineFetch = true;
    for (const v of vs) {
      const parts = v.split(' ');
      const exe = parts[0];
      if (exe === 'rm' && parts[1]?.startsWith('-') && parts[1].includes('r')) {
        if (parts.slice(2).some((o) => DANGEROUS_RM_OPERAND.test(o)))
          return 'a recursive delete of the root or home directory';
      }
      if (exe === 'dd' && parts.slice(1).some((a) => a.startsWith('of=/dev/')))
        return 'dd to a device';
      if (exe === 'git' && parts[1] === 'push') {
        for (const a of parts.slice(2)) {
          const forced =
            a === '-f' ||
            a.startsWith('--force') ||
            (/^-[A-Za-z]+$/.test(a) && a.includes('f')) ||
            (a.startsWith('+') && a.length > 1);
          if (forced) return 'a forced git push';
        }
      }
    }
  }
  // process or command substitution that fetches and runs: `bash <(curl x)`, `sh -c "$(curl x)"`
  if (
    (parsed.unsafe.includes('process_substitution') ||
      parsed.unsafe.includes('command_substitution')) &&
    /\b(curl|wget)\b/i.test(parsed.normalized)
  ) {
    for (const seg of parsed.segments) {
      if ((views.get(seg) ?? []).some((v) => runsPipedText(v) || v.startsWith('eval '))) {
        return 'a download run as a script';
      }
    }
  }
  return undefined;
}

const MAX_SUBSTITUTIONS = 16;
const MAX_SUBSTITUTION_DEPTH = 3;

/**
 * The text inside `$( )`, `<( )`, `>( )` and backticks of a line, outermost first. Quotes are not tracked, so a
 * quoted `'$(x)'` is also returned: more is analysed than runs, never less.
 */
export function substitutionBodies(text: string): string[] {
  const out: string[] = [];
  const n = text.length;
  for (let i = 0; i < n && out.length < MAX_SUBSTITUTIONS; i++) {
    const c = text[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if ((c === '$' || c === '<' || c === '>') && text[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      for (; j < n && depth > 0; j++) {
        const d = text[j];
        if (d === '\\') j++;
        else if (d === '(') depth++;
        else if (d === ')') depth--;
      }
      out.push(text.slice(i + 2, depth === 0 ? j - 1 : n));
    } else if (c === '`') {
      let j = i + 1;
      for (; j < n && text[j] !== '`'; j++) if (text[j] === '\\') j++;
      out.push(text.slice(i + 1, Math.min(j, n)));
      i = j;
    }
  }
  return out;
}

export function assessCommand(parsed: ParsedCommand, depth = 0): CommandAssessment {
  const base = assessOne(parsed);
  if (depth >= MAX_SUBSTITUTION_DEPTH) {
    return parsed.unsafe.some((u) => u.endsWith('substitution')) ? { ...base, risky: true } : base;
  }
  if (!parsed.unsafe.some((u) => u === 'command_substitution' || u === 'process_substitution')) {
    return base;
  }
  // what runs inside a substitution is judged as a command of its own and counts against the whole line
  let { denied, risky, sensitive } = base;
  const candidates = new Set(base.candidates);
  for (const body of substitutionBodies(parsed.normalized)) {
    const inner = assessCommand(parseCommand(body), depth + 1);
    denied ??= inner.denied;
    risky ||= inner.risky;
    sensitive ||= inner.sensitive;
    for (const c of inner.candidates) candidates.add(c);
  }
  return { denied, risky, sensitive, candidates: [...candidates] };
}

function assessOne(parsed: ParsedCommand): CommandAssessment {
  const candidates = new Set<string>([parsed.normalized]);
  const viewsBySeg = new Map<ParsedSegment, string[]>();
  let over = false;
  let sensitive = mentionsSensitiveText(parsed.normalized);
  const segments = parsed.segments;
  if (segments.length > MAX_SEGMENTS_ANALYSED) over = true;
  for (const seg of segments.slice(0, MAX_SEGMENTS_ANALYSED)) {
    candidates.add(seg.text);
    const v = viewsOfSegment(seg);
    viewsBySeg.set(seg, v);
    for (const x of v) candidates.add(x);
    if (!sensitive) {
      const joined = seg.words.map((w) => w.text).join(' ');
      if (mentionsSensitiveText(joined)) sensitive = true;
      else if (seg.words.some((w) => globCouldReach(w.text))) sensitive = true;
    }
  }
  const list = [...candidates];
  const denied =
    structuralDeny(parsed, viewsBySeg) ??
    (matchesAny(COMPILED_DENY, list) ? 'a command on the built-in deny list' : undefined);
  const risky = over || matchesAny(COMPILED_RISKY, list);
  return { denied, risky, sensitive, candidates: list };
}
