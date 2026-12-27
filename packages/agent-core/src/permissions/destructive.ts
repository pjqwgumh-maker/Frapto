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
// The limits (documented in docs/cli.md, Task 18): this is TEXT matching, best effort. A command assembled at run
// time (`$(printf r)m`, `a=r; ${a}m`, a script the model wrote earlier, an alias) cannot be read, and `full-auto`
// is only as safe as the text it can read: the optional shell sandbox (shell/sandbox.ts, off by default, a deny list) is what narrows it. What is done about
// text that cannot be read: the splitter reports it `unsafe` (no allow rule applies); the engine asks about it in
// every mode, `full-auto` included, when it is a `$'..'` string, a complex `${..}`, an unbalanced quote, hidden
// characters, a command word that is not a plain literal (`$x -rf /`), or too big to analyse (`unreadable`).
// For the other unsafe forms (here-documents, grouping, `case`, function bodies) every word position is also
// tried as the start of a command (the "crude scan"), so `f() { rm -rf /; }; f` is still seen.

import { expandBraces } from '../tools/glob.js';
import { parseCommand, type ParsedCommand, type ParsedSegment } from '../shell/split.js';
import { compileRules, type CompiledRule, type Rule } from './rules.js';
import {
  couldBeScriptConfig,
  defaultLocations,
  isHarmlessDevice,
  isUnder,
  reachesProtected,
  resolveWord,
  splitPath,
  toLocations,
  wildcardMatches,
  wildcardTokens,
  type BaseDirs,
  type Location,
} from './shellPaths.js';

const rule = (...match: string[]): Rule => ({ tool: 'run_command', match, source: 'builtin' });
/** One rule per program: the bare name and the name with arguments (not `dockerfile-lint`). */
const prog = (...names: string[]): Rule[] => names.map((n) => rule(n, `${n} *`));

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
  // containers and clusters (host root through a bind mount), processes, the machine, services, accounts, mounts
  ...prog('docker', 'podman', 'kubectl', 'kill', 'pkill', 'killall', 'shutdown', 'reboot', 'halt'),
  ...prog('poweroff', 'systemctl', 'service', 'crontab', 'mount', 'umount', 'iptables', 'useradd'),
  ...prog('passwd', 'setcap', 'truncate', 'mv'),
  // installing and running other people's code, and using the user's own tokens
  rule('pip install*', 'pip3 install*', 'pipx *', 'uv pip install*', 'uv tool*'),
  rule('npm install -g*', 'npm i -g*', 'npm install --global*', 'npm add -g*', 'npm i --global*'),
  rule('pnpm add -g*', 'pnpm add --global*', 'pnpm install -g*', 'yarn global*', 'bun add -g*'),
  rule('bun install -g*'),
  ...prog('npx', 'bunx', 'uvx', 'gh'),
  rule('pnpm dlx*'),
  // git: what changes where it pushes, what it runs, or what it throws away
  rule('git config*', 'git remote add*', 'git remote set-url*', 'git remote remove*'),
  rule('git remote rename*', 'git branch -D*', 'git stash drop*', 'git stash clear*'),
  rule('git restore*', 'git checkout --*'),
  rule('chmod 777*', 'chmod +s*', 'chmod u+s*', 'chmod g+s*'),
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

/** Names of files an element of a word could be spelling (no variable names, no multi-element paths). */
const SENSITIVE_ELEMENTS = SENSITIVE_LITERALS.filter(
  (s) => !s.includes('/') && !s.includes(' ') && !/^[A-Z_]+$/.test(s),
).map((s) => s.toLowerCase());

const MAX_WILDCARD_WORD = 400;
const MAX_WILDCARD_ELEMENT = 120;
/** A bare `*`, `**` or `*.ext`: a listing, not a name. */
const PLAIN_STAR = /^\*+(?:\.[A-Za-z0-9]{1,8})?$/;

/**
 * An unquoted wildcard word could expand to a sensitive name (`cat .s*`, `cat ?elay.json`, `ls ~/.[s]sh`). An
 * element is judged when it keeps at least three literal characters (so `ls r*` and `ls .*` are listings) and is
 * not a bare `*` / `*.ext`; a word too long to be judged counts as reaching (asking is the safe answer).
 */
function globCouldReach(word: string): boolean {
  if (!/[*?[{]/.test(word)) return false;
  if (word.length > MAX_WILDCARD_WORD) return true;
  const alts = safeBraces(word);
  for (const alt of alts) {
    // a brace group alone (`{relay,x}.json`) spells the name out
    if (alts.length > 1 && mentionsSensitiveText(alt)) return true;
    for (const el of alt.split('/')) {
      if (!/[*?[]/.test(el)) continue;
      if (el.length > MAX_WILDCARD_ELEMENT) return true;
      if (PLAIN_STAR.test(el)) continue;
      const { tokens, literals } = wildcardTokens(el.replace(IGNORED, ''));
      if (literals < 3) continue;
      if (SENSITIVE_ELEMENTS.some((name) => wildcardMatches(tokens, name))) return true;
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
  'function',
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

/**
 * `decide` is synchronous: nothing can interrupt it, so the work for one command is capped. Every piece of text
 * that is parsed again (a `$( )` body, a `sh -c` string, the crude scan) is charged against this many characters;
 * when it is spent the line is `unreadable` (the engine asks, in every mode).
 */
const WORK_BUDGET = 200_000;
let work = { left: WORK_BUDGET, exhausted: false };

function parseCharged(text: string): ParsedCommand {
  work.left -= text.length + 16;
  if (work.left < 0) {
    work.exhausted = true;
    return { segments: [], unsafe: ['malformed'], normalized: '' };
  }
  return parseCommand(text);
}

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
  if (depth > MAX_DEPTH || budget.n <= 0 || work.exhausted) return;
  budget.n--;
  // each reading is a copy of the words: charge it, so a very long wrapper chain cannot cost much
  work.left -= words.reduce((n, x) => n + x.length + 1, 0) * 2;
  if (work.left < 0) {
    work.exhausted = true;
    return;
  }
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
    const p = parseCharged(text);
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
  /** Names a file that makes something run later (a hook, a startup file, a CI workflow) or a git setting that runs code. */
  execConfig: boolean;
  /**
   * Writes a file outside the workspace (a redirection, `tee`, `touch`, `cp`, `mv`, `sed -i` ...), or one whose
   * place cannot be told (`> $OUT`). Only set when the engine gave the command's paths (`pathContext`).
   */
  writesOutside: boolean;
  /** Writes a project file that decides what a later command runs (package.json, a Makefile, a Dockerfile ...). */
  writesScript: boolean;
  /**
   * The text could not be analysed: too big, a work budget spent, nesting too deep, or a command word built at
   * run time (`$x -rf /`). The engine asks about it in every mode and never remembers the answer.
   */
  unreadable: boolean;
  /** The line and its segments and every reading of each, for deny rules to be matched against. */
  candidates: string[];
}

const COMPILED_DENY: CompiledRule[] = compileRules(BUILTIN_DENY);
const COMPILED_RISKY: CompiledRule[] = compileRules([...RISKY, ...RISKY_EXTRA]);
const MAX_SEGMENTS_ANALYSED = 300;
const MAX_CRUDE_TOKENS = 3000;
const MAX_CRUDE_WORDS = 40;

const matchesAny = (compiled: CompiledRule[], texts: readonly string[]): boolean =>
  compiled.some((c) => c.command.some((m) => texts.some((t) => m(t))));

/** Files and settings that make something run later. Literals only (no nested quantifiers). */
const EXEC_CONFIG_LITERALS = [
  '.husky',
  '.envrc',
  '.github/workflows',
  '.vscode/tasks.json',
  '.vscode/launch.json',
  '.vscode/settings.json',
  '.cargo/config',
  '.pre-commit-config.yaml',
  '.mise.toml',
  '.yarnrc',
  '.pnpmfile.cjs',
  '.frapto',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.bash_aliases',
  '.profile',
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.zlogout',
  '.gitconfig',
  '.tmux.conf',
  '.xinitrc',
  '.xprofile',
  '.xsessionrc',
  '.pam_environment',
  '.config/fish',
  '.config/autostart',
  '.config/environment.d',
  '.config/systemd',
  '.config/git',
  '.local/bin',
];
const EXEC_CONFIG_PLAIN = [
  'LaunchAgents',
  'authorized_keys',
  'crontab',
  'core.hooksPath',
  'core.fsmonitor',
  'core.sshCommand',
  'core.pager',
  'core.editor',
  'credential.helper',
  'alias.',
];
/** A dotfile name counts when it does not continue a longer name (`a.profile` and `x.git` are other files). */
const EXEC_CONFIG_NAMES = new RegExp(
  `(?<![A-Za-z0-9_-])(?:${EXEC_CONFIG_LITERALS.map(escapeRe).join('|')})` +
    `|${EXEC_CONFIG_PLAIN.map(escapeRe).join('|')}` +
    '|(?<![A-Za-z0-9_.-])\\.git(?![A-Za-z0-9_.-])',
  'i',
);

function mentionsExecConfig(text: string): boolean {
  return EXEC_CONFIG_NAMES.test(text.replace(IGNORED, ''));
}

/** `.{husky,x}/a`: a brace group that spells an exec-config name out. */
function bracesReachExecConfig(word: string): boolean {
  if (!word.includes('{') || word.length > MAX_WILDCARD_WORD) return false;
  return safeBraces(word).some((alt) => alt !== word && mentionsExecConfig(alt));
}

// ------------------------------------------------------------------------------------------------ paths

/**
 * What the paths of a command look like from where it starts: the workspace, the home directories, the
 * protected locations. Built once by the engine (`pathContext`), used for every command.
 */
export interface PathContext {
  root: string[];
  homes: string[][];
  locs: Location[];
}

export function pathContext(o: {
  root: string;
  homes: readonly string[];
  protectedPaths: readonly string[];
  uid?: number | undefined;
}): PathContext {
  const homes = o.homes.filter((h) => h.startsWith('/')).map(splitPath);
  const locs = [...defaultLocations(homes, o.uid), ...toLocations(o.protectedPaths)];
  return { root: splitPath(o.root), homes, locs };
}

/** What the walk over a command found (the engine asks about each, in every mode). */
interface PathFindings {
  sensitive: boolean;
  execConfig: boolean;
  writesOutside: boolean;
  writesScript: boolean;
}

interface PathScan {
  ctx: PathContext;
  /** `~/.local/*` after `shopt -s dotglob` matches dotted names. */
  dotglob: boolean;
  /** Where the command starts (elements). */
  cwd0: string[];
}

/** The directory later words are relative to, followed through `cd` (null: it cannot be told). */
interface CwdState {
  cwd: string[] | null;
}

/** Programs that read the files they are given: a path built from an unknown variable is not given to them. */
const FILE_READERS = new Set([
  'cat',
  'tac',
  'head',
  'tail',
  'less',
  'more',
  'nl',
  'base64',
  'xxd',
  'od',
  'hexdump',
  'strings',
  'rev',
  'sort',
  'uniq',
  'cut',
  'paste',
  'tr',
  'wc',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'awk',
  'gawk',
  'sed',
  'cp',
  'mv',
  'tar',
  'zip',
  'gzip',
  'gunzip',
  'zcat',
  'bzip2',
  'xz',
  'cmp',
  'diff',
  'file',
  'stat',
  'source',
  '.',
  'jq',
  'column',
  'fold',
  'expand',
  'openssl',
  'sha256sum',
  'md5sum',
  'shasum',
  'cksum',
]);
/** Programs whose first operand is a pattern or a script, not a file. */
const PATTERN_FIRST = new Set([
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'sed',
  'awk',
  'gawk',
  'tr',
]);
/** Programs that walk a directory they are given. */
const RECURSIVE_ALWAYS = new Set([
  'find',
  'rg',
  'ag',
  'ack',
  'tar',
  'zip',
  '7z',
  '7za',
  'rsync',
  'du',
  'tree',
]);
const FLAG_RECURSIVE: Record<string, RegExp> = {
  grep: /^-[A-Za-z]*[rR]|^--(?:dereference-)?recursive$/,
  egrep: /^-[A-Za-z]*[rR]|^--(?:dereference-)?recursive$/,
  fgrep: /^-[A-Za-z]*[rR]|^--(?:dereference-)?recursive$/,
  cp: /^-[A-Za-z]*[rRa]|^--(?:recursive|archive)$/,
  ls: /^-[A-Za-z]*R|^--recursive$/,
  scp: /^-[A-Za-z]*r/,
  chmod: /^-[A-Za-z]*R|^--recursive$/,
  chown: /^-[A-Za-z]*R|^--recursive$/,
  chgrp: /^-[A-Za-z]*R|^--recursive$/,
  mv: /^$/,
};

function isRecursive(words: readonly string[]): boolean {
  for (let k = 0; k < words.length; k++) {
    const exe = programName(words[k] as string);
    if (RECURSIVE_ALWAYS.has(exe)) return true;
    const re = FLAG_RECURSIVE[exe];
    if (re !== undefined) {
      for (let j = k + 1; j < words.length; j++) if (re.test(words[j] as string)) return true;
    }
  }
  return false;
}

/** The words of a line that look like paths, out of a quoted string (`python3 -c "open('/proc/self/environ')"`). */
const PATHISH = /(?:~|\$HOME|\$\{HOME\}|\.{0,2}\/)[^\s'"`;|&<>()]*/g;
const MAX_PATHISH = 16;

function pathCandidates(text: string): string[] {
  if (!/[\s'"()]/.test(text) || text.length > MAX_WILDCARD_WORD * 4) return [text];
  const out: string[] = [];
  for (const m of text.matchAll(PATHISH)) {
    out.push(m[0]);
    if (out.length >= MAX_PATHISH) break;
  }
  return out;
}

const nonOptions = (
  args: readonly string[],
  valueOpts: ReadonlySet<string> = NO_VALUE_OPTS,
): string[] => {
  const out: string[] = [];
  let end = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (!end && a === '--') {
      end = true;
      continue;
    }
    if (!end && a.startsWith('-') && a.length > 1) {
      if (valueOpts.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
};

/** The value of `-t X` / `--target-directory=X` style options. */
function optionValue(args: readonly string[], names: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    for (const n of names) {
      if (a === n && args[i + 1] !== undefined) out.push(args[i + 1] as string);
      else if (n.startsWith('--') && a.startsWith(`${n}=`)) out.push(a.slice(n.length + 1));
      else if (
        !n.startsWith('--') &&
        a.startsWith(n) &&
        a.length > n.length &&
        !a.startsWith('--')
      ) {
        // `-ofile`, `-tdir`: only for the options that take a value
        out.push(a.slice(n.length));
      }
    }
  }
  return out;
}

/** Options that take their value as the next word, by program (so the value is not read as a file). */
const VALUE_OPTS: Record<string, ReadonlySet<string>> = {
  truncate: new Set(['-s', '-r', '--size', '--reference']),
  touch: new Set(['-d', '-t', '-r', '--date', '--reference']),
  mkdir: new Set(['-m', '--mode']),
  install: new Set([
    '-m',
    '-o',
    '-g',
    '-S',
    '-t',
    '--mode',
    '--owner',
    '--group',
    '--suffix',
    '--target-directory',
  ]),
  cp: new Set(['-t', '-S', '--target-directory', '--suffix']),
  mv: new Set(['-t', '-S', '--target-directory', '--suffix']),
  ln: new Set(['-t', '-S', '--target-directory', '--suffix']),
  rsync: new Set(['-e', '--rsh', '--exclude', '--include', '--filter']),
};
const NO_VALUE_OPTS: ReadonlySet<string> = new Set();

/** The files a program writes, changes or removes, by its arguments. Best effort, by the program's name. */
function writeTargets(exe: string, args: readonly string[]): string[] {
  switch (exe) {
    case 'tee':
    case 'touch':
    case 'mkdir':
    case 'truncate':
    case 'rm':
    case 'rmdir':
    case 'unlink':
    case 'shred':
    case 'gzip':
    case 'gunzip':
    case 'bzip2':
    case 'bunzip2':
    case 'xz':
    case 'unxz':
    case 'chmod':
    case 'chown':
    case 'chgrp':
      return nonOptions(args, VALUE_OPTS[exe] ?? NO_VALUE_OPTS);
    case 'mv':
      return [
        ...optionValue(args, ['-t', '--target-directory']),
        ...nonOptions(args, VALUE_OPTS['mv'] ?? NO_VALUE_OPTS),
      ];
    case 'cp':
    case 'ln':
    case 'install':
    case 'rsync': {
      const out = optionValue(args, ['-t', '--target-directory']);
      const ops = nonOptions(args, VALUE_OPTS[exe] ?? NO_VALUE_OPTS);
      if (exe === 'install' && args.includes('-d')) out.push(...ops);
      else if (ops.length >= 2) out.push(ops[ops.length - 1] as string);
      return out;
    }
    case 'dd':
      return args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3));
    case 'sed':
      return args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith('--in-place'))
        ? nonOptions(args)
        : [];
    case 'sort':
      return optionValue(args, ['-o', '--output']);
    case 'curl':
      return optionValue(args, ['-o', '--output']);
    case 'wget':
      return [
        ...optionValue(args, ['-O', '--output-document']),
        ...optionValue(args, ['-P', '--directory-prefix']),
      ].filter((t) => t !== '-');
    case 'unzip':
      return optionValue(args, ['-d']);
    case 'zip':
      return nonOptions(args).slice(0, 1);
    case 'tar':
      return tarTargets(args);
    default:
      return [];
  }
}

function tarTargets(args: readonly string[]): string[] {
  let create = false;
  let extract = false;
  let archive: string | undefined;
  let dir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a : a.slice(0, eq);
      const val = eq < 0 ? args[i + 1] : a.slice(eq + 1);
      if (name === '--create' || name === '--append' || name === '--update') create = true;
      else if (name === '--extract' || name === '--get') extract = true;
      else if (name === '--file') archive = val;
      else if (name === '--directory') dir = val;
    } else if ((a.startsWith('-') && a.length > 1) || (i === 0 && !a.startsWith('-'))) {
      const letters = a.replace(/^-/, '');
      if (!/^[A-Za-z]+$/.test(letters)) continue;
      for (const l of letters) {
        if (l === 'c' || l === 'r' || l === 'u') create = true;
        else if (l === 'x') extract = true;
        else if (l === 'f') archive = args[i + 1];
        else if (l === 'C') dir = args[i + 1];
      }
    }
  }
  const out: string[] = [];
  if (create && archive !== undefined && archive !== '-') out.push(archive);
  if (extract) out.push(dir ?? '.');
  return out;
}

const DOTGLOB = /dotglob|globdots|glob_dots/i;

/** Redirections of a segment (and the words of a here-string), by what they do to a path. */
function scanRedirects(
  seg: ParsedSegment,
  st: CwdState,
  scan: PathScan | undefined,
  f: PathFindings,
): void {
  for (const r of seg.redirects ?? []) {
    if (r.op === '<<' || r.op === '<<-') continue;
    textChecks(r.text, f);
    if (scan === undefined) continue;
    if (r.kind === 'write' || (r.kind === 'dup_out' && !/^(?:-|[0-9]+)$/.test(r.text))) {
      classifyWrite(r.text, st, scan, f);
    } else if (r.kind === 'read') {
      classifyRead(r.text, st, scan, f, false, r.op === '<');
    }
  }
}

function textChecks(text: string, f: PathFindings): void {
  if (!f.sensitive && (mentionsSensitiveText(text) || globCouldReach(text))) f.sensitive = true;
  if (!f.execConfig && (mentionsExecConfig(text) || bracesReachExecConfig(text)))
    f.execConfig = true;
}

/** A path to read (or any word that may be a path): does it reach a protected location? */
function classifyRead(
  text: string,
  st: CwdState,
  scan: PathScan,
  f: PathFindings,
  recursive: boolean,
  unknownIsSensitive: boolean,
): void {
  if (f.sensitive) return;
  for (const cand of pathCandidates(text)) {
    for (const alt of safeBraces(cand)) {
      work.left -= alt.length + 8;
      if (work.left < 0) {
        work.exhausted = true;
        return;
      }
      const base: BaseDirs = { homes: scan.ctx.homes, cwd: st.cwd };
      const r = resolveWord(alt, base, st.cwd);
      if (r === null) continue;
      if (r.unknownBase) {
        if (unknownIsSensitive) f.sensitive = true;
        continue;
      }
      if (reachesProtected(r.elems, scan.ctx.locs, recursive, scan.dotglob)) {
        f.sensitive = true;
        return;
      }
    }
  }
}

/** A path written to: protected, outside the workspace, a file that decides what runs next, or unknown. */
function classifyWrite(text: string, st: CwdState, scan: PathScan, f: PathFindings): void {
  for (const alt of safeBraces(text)) {
    work.left -= alt.length + 8;
    if (work.left < 0) {
      work.exhausted = true;
      return;
    }
    const base: BaseDirs = { homes: scan.ctx.homes, cwd: st.cwd };
    // a write target that starts with `-` is still a path (`> -x`): look at it as one
    const r = resolveWord(alt.startsWith('-') ? `./${alt}` : alt, base, st.cwd);
    if (r === null) continue;
    if (r.unknownBase) {
      f.writesOutside = true;
      continue;
    }
    if (reachesProtected(r.elems, scan.ctx.locs, false, scan.dotglob)) {
      f.sensitive = true;
      continue;
    }
    if (isHarmlessDevice(r.elems)) continue;
    if (!isUnder(r.elems, scan.ctx.root)) {
      f.writesOutside = true;
      continue;
    }
    if (couldBeScriptConfig(r.elems)) f.writesScript = true;
    if (mentionsExecConfig(r.elems.join('/'))) f.execConfig = true;
  }
}

/** One segment: its words and redirections as paths, then what the program it runs does with them. */
function scanSegment(
  seg: ParsedSegment,
  st: CwdState,
  scan: PathScan | undefined,
  f: PathFindings,
  depth: number,
): void {
  const words = seg.words.map((w) => w.text);
  work.left -= words.reduce((n, x) => n + x.length + 1, 0);
  if (work.left < 0) {
    work.exhausted = true;
    return;
  }
  for (const w of words) textChecks(w, f);
  scanRedirects(seg, st, scan, f);
  if (scan !== undefined) {
    const recursive = isRecursive(words);
    for (const w of words) classifyRead(w, st, scan, f, recursive, false);
  }
  descend(words, depth, { n: MAX_VIEWS_PER_SEGMENT }, st, scan, f);
}

function descend(
  words: string[],
  depth: number,
  budget: { n: number },
  st: CwdState,
  scan: PathScan | undefined,
  f: PathFindings,
): void {
  if (depth > MAX_DEPTH || budget.n <= 0 || work.exhausted) return;
  budget.n--;
  let w = words;
  while (w.length > 0 && ASSIGNMENT.test(w[0] as string)) w = w.slice(1);
  if (w.length === 0) return;
  const exe = programName(w[0] as string);
  const args = w.slice(1);
  if (scan !== undefined) {
    const base: BaseDirs = { homes: scan.ctx.homes, cwd: st.cwd };
    if (exe === 'cd' || exe === 'pushd') {
      const target = args.find((a) => !a.startsWith('-') || a === '-');
      if (target === undefined) st.cwd = scan.ctx.homes[0] ?? null;
      else {
        const r = target === '-' ? null : resolveWord(target, base, st.cwd);
        st.cwd = r === null || r.unknownBase ? null : r.elems;
      }
    } else if (exe === 'popd') st.cwd = null;
    if (FILE_READERS.has(exe)) {
      const ops = nonOptions(args);
      const skip = PATTERN_FIRST.has(exe) && !args.some((a) => /^-[A-Za-z]*[ef]$/.test(a)) ? 1 : 0;
      for (const o of ops.slice(skip)) classifyRead(o, st, scan, f, false, true);
    }
    for (const t of writeTargets(exe, args)) classifyWrite(t, st, scan, f);
  }
  if (WRAPPERS.has(exe)) {
    for (let k = 1; k < w.length; k++) descend(w.slice(k), depth + 1, budget, st, scan, f);
  }
  if (exe === 'find') {
    for (let k = 1; k < w.length; k++) {
      if (FIND_EXEC.has(w[k] as string)) descend(w.slice(k + 1), depth + 1, budget, st, scan, f);
    }
  }
  const inner = (text: string): void => {
    const p = parseCharged(text);
    // what runs inside has a directory of its own: a `cd` there does not move the caller
    const innerState: CwdState = { cwd: st.cwd };
    for (const s of p.segments) scanSegment(s, innerState, scan, f, depth + 1);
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

// ------------------------------------------------------------------------------------------ fork bombs

const FUNCTION_DEF = /([A-Za-z_][\w.-]{0,40})\s*\(\s*\)\s*\{/g;
const ENDLESS_LOOP =
  /\b(?:while|until)\s+(?:true|:|false|\[\s*1\s*\]|!\s*false)\s*;\s*do\b|\bfor\s*\(\(\s*;\s*;\s*\)\)\s*;?\s*do\b/g;
const MAX_SHAPES = 8;

/** A single `|` or `&` (not `||`, `&&`, `>&`, `&>`): a pipe or a background job. */
const PIPE_OR_BACKGROUND = /(?:^|[^|])\|(?!\|)|(?:^|[^&>])&(?![&>])/;

function countWord(text: string, word: string): number {
  let n = 0;
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + word.length)) {
    const before = text[i - 1];
    const after = text[i + word.length];
    if (
      (before === undefined || !/[\w.-]/.test(before)) &&
      (after === undefined || !/[\w.-]/.test(after))
    )
      n++;
  }
  return n;
}

/**
 * Fork bombs that are not spelled `:(){ :|:& };:`: a function that calls itself and pipes or backgrounds the
 * call (`b(){ b|b& };b`), and an endless loop whose only job is to start a background process
 * (`while true; do sh & done`). Fixed patterns over windows of a few hundred characters: nothing here is built
 * from the command, and the work is bounded.
 */
function forkBombShape(text: string): boolean {
  let n = 0;
  for (const m of text.matchAll(FUNCTION_DEF)) {
    if (++n > MAX_SHAPES) break;
    const name = m[1] as string;
    const window = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 300);
    const close = window.indexOf('}');
    const body = close >= 0 ? window.slice(0, close) : window;
    if (countWord(body, name) >= 1 && PIPE_OR_BACKGROUND.test(body)) return true;
  }
  n = 0;
  for (const m of text.matchAll(ENDLESS_LOOP)) {
    if (++n > MAX_SHAPES) break;
    const window = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 200);
    const done = window.search(/\bdone\b/);
    const body = done >= 0 ? window.slice(0, done) : window;
    if (/^[^;&|]{1,150}&\s*;?\s*$/.test(body) && !/>&|&>/.test(body)) return true;
  }
  return false;
}

/** `xargs -P 1000 ...`, `-P0` (as many as possible), `--max-procs=500`: a flood of processes. */
function floodsProcesses(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    let v: string | undefined;
    if (a === '-P' || a === '--max-procs') v = args[i + 1];
    else if (a.startsWith('--max-procs=')) v = a.slice('--max-procs='.length);
    else if (/^-P[0-9]+$/.test(a)) v = a.slice(2);
    if (v !== undefined && /^[0-9]{1,9}$/.test(v)) {
      const n = Number(v);
      if (n === 0 || n >= 128) return true;
    }
  }
  return false;
}

const DANGEROUS_RM_OPERAND = /^(\/|\/\*|~|~\/|~\/\*|\$HOME\/?\*?|\$\{HOME\}\/?\*?)$/;

function structuralDeny(
  parsed: ParsedCommand,
  views: Map<ParsedSegment, string[]>,
): string | undefined {
  if (/:\s*\(\s*\)\s*\{/.test(parsed.normalized) || forkBombShape(parsed.normalized)) {
    return 'a fork bomb';
  }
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
      if (exe === 'xargs' && floodsProcesses(parts.slice(1))) return 'a fork bomb';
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

/** A command word the shell would build at run time: `$x`, a backtick, a glob, `~`. (`[` and `[[` are programs.) */
function unreadableWord(w: string): boolean {
  if (w === '[' || w === '[[') return false;
  return /[$`*?[]/.test(w) || w.startsWith('~');
}

/** The first command word of a segment (after assignments), and the first one after each wrapper, are literal. */
function hasUnreadableCommandWord(seg: ParsedSegment): boolean {
  let k = 0;
  while (k < seg.words.length && !(seg.words[k] as { quoted: boolean }).quoted) {
    if (!ASSIGNMENT.test((seg.words[k] as { text: string }).text)) break;
    k++;
  }
  // a quoted word is never an assignment, an unquoted non-assignment ends the loop
  for (let hops = 0; hops < 8 && k < seg.words.length; hops++) {
    const w = (seg.words[k] as { text: string }).text;
    if (unreadableWord(w)) return true;
    if (!WRAPPERS.has(programName(w))) return false;
    k++;
    while (k < seg.words.length) {
      const nx = (seg.words[k] as { text: string }).text;
      if (nx.startsWith('-') || ASSIGNMENT.test(nx)) k++;
      else break;
    }
  }
  return false;
}

const CRUDE_FOR = new Set<string>([
  'heredoc',
  'unbalanced_quote',
  'grouping',
  'expansion',
  'ansi_c_quote',
]);

/**
 * The crude scan for a line the splitter could not read: the text is cut at every operator and bracket with no
 * regard for quotes, and EVERY word of every piece is tried as the start of a command. It over-reports on
 * purpose (a here-document that only holds prose is read as commands too); that costs a question, not a miss.
 * Returns undefined when the text is too big to scan.
 */
function crudeSegments(text: string): ParsedSegment[] | undefined {
  work.left -= text.length * 2;
  if (work.left < 0) {
    work.exhausted = true;
    return undefined;
  }
  const out: ParsedSegment[] = [];
  const tokens: string[] = [];
  let op: ParsedSegment['op'] = '';
  let total = 0;
  const flush = (next: ParsedSegment['op']): void => {
    const run = tokens.splice(0, tokens.length);
    // suffixes first, the whole run last, so a "download | shell" pair keeps its order
    for (let k = run.length - 1; k >= 0; k--) {
      const words = run.slice(k, k + MAX_CRUDE_WORDS);
      out.push({
        text: words.join(' '),
        op,
        words: words.map((w) => ({ text: w, quoted: false })),
      });
    }
    op = next;
  };
  let cur = '';
  const endToken = (): void => {
    const t = cur.replace(/['"\\]/g, '');
    cur = '';
    if (t !== '') {
      tokens.push(t);
      total++;
    }
  };
  for (let i = 0; i < text.length && total <= MAX_CRUDE_TOKENS; i++) {
    const c = text[i] as string;
    if (c === ' ' || c === '\t') endToken();
    else if (c === '\n' || c === ';' || c === '(' || c === ')' || c === '{' || c === '}') {
      endToken();
      flush(';');
    } else if (c === '&' || c === '|') {
      endToken();
      const two = text[i + 1];
      const t: ParsedSegment['op'] =
        c === '|' ? (two === '|' ? '||' : two === '&' ? '|&' : '|') : two === '&' ? '&&' : '&';
      if (t.length === 2) i++;
      flush(t);
    } else if (c === '<' || c === '>') {
      endToken();
      flush(';');
    } else cur += c;
  }
  endToken();
  flush('');
  return total > MAX_CRUDE_TOKENS ? undefined : out;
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

/**
 * `paths` and `cwd` (the real directory the command starts in) switch the path checks on: the words and
 * redirections of the command are resolved and compared with the workspace and the protected locations.
 */
export function assessCommand(
  parsed: ParsedCommand,
  paths?: PathContext,
  cwd?: string,
): CommandAssessment {
  work = { left: WORK_BUDGET, exhausted: false };
  work.left -= parsed.normalized.length;
  const scan: PathScan | undefined =
    paths === undefined
      ? undefined
      : {
          ctx: paths,
          dotglob: DOTGLOB.test(parsed.normalized),
          cwd0: cwd !== undefined && cwd.startsWith('/') ? splitPath(cwd) : paths.root,
        };
  const a = assessDeep(parsed, 0, scan);
  if (work.exhausted) return { ...a, risky: true, unreadable: true };
  return a;
}

function assessDeep(parsed: ParsedCommand, depth: number, scan?: PathScan): CommandAssessment {
  const base = assessOne(parsed, scan);
  if (!parsed.unsafe.some((u) => u === 'command_substitution' || u === 'process_substitution')) {
    return base;
  }
  if (depth >= MAX_SUBSTITUTION_DEPTH) return { ...base, risky: true, unreadable: true };
  // what runs inside a substitution is judged as a command of its own and counts against the whole line
  let { denied, risky, sensitive, execConfig, writesOutside, writesScript, unreadable } = base;
  const candidates = new Set(base.candidates);
  for (const body of substitutionBodies(parsed.normalized)) {
    const inner = assessDeep(parseCharged(body), depth + 1, scan);
    denied ??= inner.denied;
    risky ||= inner.risky;
    sensitive ||= inner.sensitive;
    execConfig ||= inner.execConfig;
    writesOutside ||= inner.writesOutside;
    writesScript ||= inner.writesScript;
    unreadable ||= inner.unreadable;
    for (const c of inner.candidates) candidates.add(c);
    if (work.exhausted) break;
  }
  return {
    denied,
    risky,
    sensitive,
    execConfig,
    writesOutside,
    writesScript,
    unreadable,
    candidates: [...candidates],
  };
}

function assessOne(parsed: ParsedCommand, pathScan?: PathScan): CommandAssessment {
  const candidates = new Set<string>([parsed.normalized]);
  const viewsBySeg = new Map<ParsedSegment, string[]>();
  let over = parsed.unsafe.includes('malformed');
  let unreadable = over;
  let sensitive = mentionsSensitiveText(parsed.normalized);
  let execConfig = mentionsExecConfig(parsed.normalized);
  const segments = parsed.segments;
  const found: PathFindings = {
    sensitive: false,
    execConfig: false,
    writesOutside: false,
    writesScript: false,
  };
  const cwdState: CwdState = { cwd: pathScan?.cwd0 ?? null };
  if (segments.length > MAX_SEGMENTS_ANALYSED) over = true;
  const scan = (segs: readonly ParsedSegment[]): void => {
    for (const seg of segs) {
      candidates.add(seg.text);
      const v = viewsOfSegment(seg);
      viewsBySeg.set(seg, v);
      for (const x of v) candidates.add(x);
      const joined = seg.words.map((w) => w.text).join(' ');
      if (!sensitive) {
        if (mentionsSensitiveText(joined)) sensitive = true;
        else if (seg.words.some((w) => globCouldReach(w.text))) sensitive = true;
      }
      if (
        !execConfig &&
        (mentionsExecConfig(joined) || seg.words.some((w) => bracesReachExecConfig(w.text)))
      ) {
        execConfig = true;
      }
      // the words and redirections as PATHS (quote splitting, `~`, `cd`, wildcards), and what is written where
      scanSegment(seg, cwdState, pathScan, found, 0);
    }
  };
  scan(segments.slice(0, MAX_SEGMENTS_ANALYSED));
  for (const seg of segments.slice(0, MAX_SEGMENTS_ANALYSED)) {
    if (hasUnreadableCommandWord(seg)) unreadable = true;
  }
  const list = [...candidates];
  const denied =
    structuralDeny(parsed, viewsBySeg) ??
    (matchesAny(COMPILED_DENY, list) ? 'a command on the built-in deny list' : undefined);
  let risky = over || matchesAny(COMPILED_RISKY, list);

  // a line the splitter could not read: also try every word position as the start of a command
  if (parsed.unsafe.some((u) => CRUDE_FOR.has(u))) {
    const crude = crudeSegments(parsed.normalized);
    if (crude === undefined) {
      unreadable = true;
      risky = true;
    } else {
      const crudeViews = new Map<ParsedSegment, string[]>();
      for (const seg of crude) {
        const v = viewsOfSegment(seg);
        crudeViews.set(seg, v);
        for (const x of v) candidates.add(x);
        candidates.add(seg.text);
        if (
          !sensitive &&
          (mentionsSensitiveText(seg.text) || seg.words.some((w) => globCouldReach(w.text)))
        ) {
          sensitive = true;
        }
        if (!execConfig && mentionsExecConfig(seg.text)) execConfig = true;
      }
      const all = [...candidates];
      const crudeDenied =
        structuralDeny(
          { segments: crude, unsafe: [], normalized: parsed.normalized },
          crudeViews,
        ) ?? (matchesAny(COMPILED_DENY, all) ? 'a command on the built-in deny list' : undefined);
      // found only by over-reading: a question, not a refusal
      if (crudeDenied !== undefined || matchesAny(COMPILED_RISKY, all)) risky = true;
    }
  }
  return {
    denied,
    risky,
    sensitive: sensitive || found.sensitive,
    execConfig: execConfig || found.execConfig,
    writesOutside: found.writesOutside,
    writesScript: found.writesScript,
    unreadable,
    candidates: [...candidates],
  };
}
