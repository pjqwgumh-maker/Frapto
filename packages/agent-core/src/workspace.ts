// SPDX-License-Identifier: Apache-2.0
//
// The workspace boundary. Every file tool asks `Workspace.resolve` what a path the model wrote really is, and
// the permission engine reads the answer (`inside`, `flags`) to decide whether a person has to confirm.
//
// What `resolve` decides
//   * Paths are resolved to a REAL path: symlinks (file, directory, dangling, chained, looping) are followed one
//     hop at a time, so a link that points out of the workspace is seen for what it is (`symlink_escape` +
//     `outside_workspace`), also when the file at the end does not exist yet (a dangling link to
//     /outside/new-file is "outside", not "a new file in the workspace"). A path that does not exist is resolved
//     through its deepest existing ancestor, and the missing tail is appended. `..` is applied on the path as
//     written before the file system is consulted, and is applied inside a missing tail without ever moving
//     above the existing part; the verdict always describes `real`, which is what the tool must use.
//   * `inside` compares components, not string prefixes (/a/proj vs /a/proj-evil). On a case-insensitive file
//     system (Windows, or any file system the root probe finds to be) components are compared with case and
//     Unicode normalisation folded.
//   * Protected locations are a HARD refusal (`ok: false`, reason `protected`) for read and write alike, for the
//     path as written AND for what it resolves to, so a symlink or a hard link to them is refused too. The list
//     is the plan's (the relay run directory, secrets.toml, cli.toml, ~/.ssh, ~/.aws, ~/.gnupg,
//     ~/.config/gcloud, ~/.docker/config.json, ~/.netrc, `paths.protected`) plus: the whole Frapto config / data
//     / run directories (they hold the trust store, the user's permission rules, checkpoints), a few more
//     credential files in HOME (.git-credentials, .npmrc, .pypirc, .kube, .config/gh) and /proc, /sys, /dev
//     (environ, mem, devices). Protected comparisons are always case- and normalisation-folded: refusing
//     `.SSH` on a case-sensitive file system costs nothing, missing it on a case-insensitive one is a leak.
//     The messages name a category ("SSH keys"), never the path.
//   * Not performed, on purpose: `~` expansion, environment-variable expansion, backslash-as-separator on POSIX
//     (it is an ordinary file name character there). Input with a control character, a NUL, a lone surrogate, or
//     more than 4,096 characters is `invalid` and never echoed back.
//   * `.git` (any path element, also of a symlink's target), `.env` / `.env.*` (not .example / .sample /
//     .template) are reported as flags; whether they need a confirmation is the permission engine's decision.
//     `.frapto/` is deliberately not a flag: a project's permissions file only takes effect through the trust
//     record (a hash of its content), so changing it does not grant anything by itself.
//
// What it cannot decide (TOCTOU, stated plainly)
//   `resolve` is advice about the file system at one instant. Between it and the use, another process of the same
//   user can swap a directory for a symlink. The tools therefore re-resolve right before the IO, use `real`,
//   and use the openers of tools/fsutil.ts, which refuse a symlink at the last component (O_NOFOLLOW), refuse
//   FIFOs / sockets / devices without blocking, and (Linux) verify through /proc/self/fd that the opened file
//   is where its path says. Node has no openat2/RESOLVE_NO_SYMLINKS, so on other platforms an intermediate
//   directory swapped within the last microseconds before the open is not detected. This is a guard rail
//   against a confused model, not a sandbox against a hostile local process (the optional shell sandbox covers commands, not the file tools).
//   Hard links: a hard link to a protected FILE is detected by inode. The table of protected inodes is built by a
//   bounded scan per protected tree (home credential directories, Frapto config and run, `paths.protected`: 5,000
//   entries each; the Frapto data tree, which only holds transcripts and checkpoints: 3,000 entries, two levels,
//   top level first), shared by all concurrent callers (one scan at a time), cached for 30 s and rebuilt when a
//   multiply-linked file is not in it and the table is older than 2 s. If a scan of a credential tree is cut
//   short, a multiply-linked file that cannot be ruled out is refused (`unverifiable_hardlink`): protection
//   never silently turns off. Not covered: a link made to a file in the data tree below the scanned part, and a
//   link to any file that is not in a protected tree (indistinguishable from a normal file; the shell can read it
//   anyway).
//   Flags `exec_config` / `shell_startup` mark paths where a write is a code-execution write; this module only
//   reports them, the permission engine decides (always confirm). Unflagged by design: package.json, Makefile,
//   setup.py, conftest.py, build.rs (what an approved `npm test` runs).
//   Windows: the rules are written (reserved names, trailing dots, device / UNC / stream paths) but UNVERIFIED.

import { realpath as realpathCb } from 'node:fs';
import { lstat, readdir, readlink, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  parse,
  resolve as resolvePath,
  sep,
} from 'node:path';
import type { Dirs } from '@frapto/relay-client';
import type { FileIdentity, PathFlag, PathVerdict, WorkspaceLike } from './types.js';

/** `fs.realpath.native` (the OS's realpath: canonical case, short names) as a promise. */
const realpathNative = promisify(realpathCb.native);

const MAX_INPUT_CHARS = 4096;
const MAX_SYMLINK_HOPS = 40;
const DOTENV_EXEMPT = new Set(['.env.example', '.env.sample', '.env.template']);
const IDENTITY_TTL_MS = 30_000;
const IDENTITY_MISS_RESCAN_MS = 2000;
const DEFAULT_ENTRY_BUDGET = 5000;
const DEFAULT_DATA_BUDGET = 3000;
const ENTRY_MAX_DEPTH = 8;
const DATA_MAX_DEPTH = 2;
const SNAPSHOT_TTL_MS = 1000;

// ------------------------------------------------------------------------------------------------ text rules

/** Case and Unicode-normalisation folding (a path on macOS may be stored NFD, on Windows in any case). */
function fold(s: string): string {
  return s.replace(IGNORED_BY_FILE_SYSTEMS, '').normalize('NFD').toLowerCase().normalize('NFD');
}

/** Code points HFS+ ignores in names (`.g\u200cit` is `.git` there), plus the BOM. */
const IGNORED_BY_FILE_SYSTEMS = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/** Why `input` cannot be a path at all, or null. The messages never contain the input. */
function inputProblem(input: unknown): string | null {
  if (typeof input !== 'string') return 'path must be a string';
  if (input.length === 0) return 'path is empty';
  if (input.length > MAX_INPUT_CHARS) return `path is longer than ${MAX_INPUT_CHARS} characters`;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c === 0) return 'path contains a NUL byte';
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return 'path contains a control character';
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = input.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return 'path is not valid Unicode text';
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return 'path is not valid Unicode text';
    }
  }
  return null;
}

const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/;

/**
 * Windows spellings that name something other than the file they appear to: device paths (`\\?\`, `\\.\`), UNC
 * paths, drive-relative paths (`C:x`), alternate data streams (`a:b`), reserved device names (CON, NUL, COM1 ...,
 * with or without an extension), names ending in a dot or a space (Windows drops them, so `.env.` is `.env`).
 * Pure text, so it can be tested everywhere; used only when the workspace runs for win32. UNVERIFIED on Windows.
 */
export function windowsPathProblem(input: string): string | null {
  const s = input.replaceAll('/', '\\');
  if (s.startsWith('\\\\?\\') || s.startsWith('\\\\.\\'))
    return 'Windows device paths are not allowed';
  if (s.startsWith('\\\\')) return 'UNC paths are not allowed';
  let rest = s;
  if (/^[A-Za-z]:/.test(s)) {
    if (s[2] !== '\\') return 'drive-relative paths are not allowed';
    rest = s.slice(2);
  }
  for (const el of rest.split('\\')) {
    if (el === '' || el === '.' || el === '..') continue;
    if (/[<>:"|?*]/.test(el)) return 'path contains a character Windows does not allow in a name';
    if (el.endsWith('.') || el.endsWith(' '))
      return 'names ending in a dot or a space are not allowed';
    const stem = fold((el.split('.')[0] ?? '').trimEnd());
    if (WIN_RESERVED.test(stem)) return 'reserved Windows device names are not allowed';
  }
  return null;
}

// ------------------------------------------------------------------------------------------ path structure

interface Split {
  root: string;
  parts: string[];
}

function split(p: string, folded: boolean): Split {
  const root = parse(p).root;
  const parts = p
    .slice(root.length)
    .split(sep)
    .filter((x) => x !== '');
  return folded ? { root: fold(root), parts: parts.map(fold) } : { root, parts };
}

function isUnder(child: Split, parent: Split): boolean {
  if (child.root !== parent.root || parent.parts.length > child.parts.length) return false;
  for (let i = 0; i < parent.parts.length; i++)
    if (child.parts[i] !== parent.parts[i]) return false;
  return true;
}

/** The elements of `p` below `root`; every element when `p` is not below it. */
function elementsBelow(p: string, root: string, ci: boolean): string[] {
  const c = split(p, ci);
  const r = split(root, ci);
  const raw = split(p, false).parts;
  return isUnder(c, r) ? raw.slice(r.parts.length) : raw;
}

export function isDotenvName(name: string, win: boolean): boolean {
  let n = fold(name);
  if (win) n = n.replace(/[. ]+$/, '');
  return n === '.env' || (n.startsWith('.env.') && !DOTENV_EXEMPT.has(n));
}

export function isGitElement(name: string, win: boolean): boolean {
  const n = fold(name);
  return n === '.git' || (win && /^git~\d+$/.test(n));
}

const EXEC_ANY_ELEMENT = new Set(['.husky', '.frapto', '.envrc']);
const EXEC_BASENAMES = new Set([
  '.yarnrc.yml',
  '.yarnrc',
  '.npmrc',
  '.pnpmfile.cjs',
  '.pre-commit-config.yaml',
  '.mise.toml',
]);
const VSCODE_EXEC = new Set(['tasks.json', 'launch.json', 'settings.json']);

/** `rel`: folded elements of a path below the workspace root. See `PathFlag.exec_config`. */
function isExecConfig(rel: readonly string[]): boolean {
  for (let i = 0; i < rel.length; i++) {
    const e = rel[i] as string;
    const next = rel[i + 1];
    if (EXEC_ANY_ELEMENT.has(e)) return true;
    if (e === '.vscode' && next !== undefined && VSCODE_EXEC.has(next)) return true;
    if (e === '.cargo' && (next === 'config.toml' || next === 'config')) return true;
    if (e === '.github' && next === 'workflows') return true;
    // a bare repository (`x.git/hooks/pre-receive`): hooks run when git operates on it
    if (e.length > 4 && e.endsWith('.git') && (next === 'hooks' || next === 'config')) return true;
  }
  const last = rel[rel.length - 1];
  return last !== undefined && EXEC_BASENAMES.has(last);
}

const STARTUP_FILES = new Set([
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
]);
const WIN_STARTUP = [
  'appdata',
  'roaming',
  'microsoft',
  'windows',
  'start menu',
  'programs',
  'startup',
];

/** `rel`: folded elements of a path below the user's home. See `PathFlag.shell_startup`. */
function isShellStartup(rel: readonly string[]): boolean {
  const [a, b, c] = rel;
  if (a === undefined) return false;
  if (STARTUP_FILES.has(a)) return true;
  if (a === '.config' && b !== undefined) {
    if (b === 'fish' || b === 'autostart' || b === 'environment.d') return true;
    if (b === 'systemd' && c === 'user') return true;
    if (b === 'git' && (c === 'config' || c === 'hooks')) return true;
  }
  if (a === '.local' && b === 'bin') return true;
  if (a === 'library' && b === 'launchagents') return true;
  return WIN_STARTUP.every((el, i) => rel[i] === el);
}

// -------------------------------------------------------------------------------- physical path resolution

type ResolveFailure = 'loop' | 'not_directory' | 'too_long' | 'io';

class ResolveError extends Error {
  constructor(
    readonly failure: ResolveFailure,
    readonly errno?: string,
  ) {
    super(failure);
  }
}

function failureOf(e: unknown): ResolveError {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ELOOP') return new ResolveError('loop');
  if (code === 'ENOTDIR') return new ResolveError('not_directory');
  if (code === 'ENAMETOOLONG') return new ResolveError('too_long');
  return new ResolveError('io', typeof code === 'string' ? code : 'unknown');
}

function describeFailure(e: unknown): string {
  const f = e instanceof ResolveError ? e : failureOf(e);
  switch (f.failure) {
    case 'loop':
      return 'too many levels of symbolic links';
    case 'not_directory':
      return 'a parent of this path is not a directory';
    case 'too_long':
      return 'a path component is too long';
    default:
      return `cannot resolve this path (${f.errno ?? 'unknown'})`;
  }
}

/**
 * `realpath` for a path whose tail may not exist. An existing path takes the fast route. Otherwise the path is
 * walked one component at a time with `lstat`/`readlink`, so that a DANGLING symlink is followed to where it
 * would create a file (plain "deepest existing ancestor" would stop at the link's directory and call
 * `dir/dangling` a new file inside the directory). The existing part is then canonicalised with `realpath` (case,
 * short names); the missing tail is appended as written. Throws `ResolveError`.
 */
async function realpathLenient(abs: string): Promise<string> {
  try {
    return await realpathNative(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw failureOf(e);
  }
  const p = parse(abs);
  let cur = p.root;
  let queue = abs
    .slice(p.root.length)
    .split(sep)
    .filter((x) => x !== '');
  const tail: string[] = [];
  let hops = 0;
  while (queue.length > 0) {
    const name = queue.shift() as string;
    if (name === '.') continue;
    if (name === '..') {
      if (tail.length > 0) tail.pop();
      else cur = dirname(cur);
      continue;
    }
    if (tail.length > 0) {
      tail.push(name);
      continue;
    }
    const next = join(cur, name);
    let st;
    try {
      st = await lstat(next);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        tail.push(name);
        continue;
      }
      throw failureOf(e);
    }
    if (st.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) throw new ResolveError('loop');
      let target: string;
      try {
        target = await readlink(next);
      } catch (e) {
        throw failureOf(e);
      }
      const tp = parse(target);
      const parts = target
        .slice(tp.root.length)
        .split(sep)
        .filter((x) => x !== '');
      if (isAbsolute(target)) cur = tp.root;
      queue = [...parts, ...queue];
    } else {
      cur = next;
    }
  }
  let canon = cur;
  try {
    canon = await realpathNative(cur);
  } catch {
    /* it existed a moment ago; keep the walked spelling */
  }
  return tail.length > 0 ? join(canon, ...tail) : canon;
}

async function probeCaseInsensitive(dir: string): Promise<boolean> {
  const base = basename(dir);
  const swapped = [...base]
    .map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
    .join('');
  if (swapped === base) return false;
  try {
    const [a, b] = await Promise.all([stat(dir), stat(join(dirname(dir), swapped))]);
    return a.ino !== 0 && a.ino === b.ino && a.dev === b.dev;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------------------------- protected locations

interface ProtectedEntry {
  label: string;
  /** The path as configured, absolute and normalised. */
  path: string;
  /** Paths below this one are not covered by this entry (a workspace the user put under /dev/shm). */
  except?: Split;
  /** Holds transcripts and checkpoints, not credentials: its hard-link scan is shallow and never fails closed. */
  lowValue?: boolean;
  /** Not worth scanning for hard links (/dev, /proc, /sys). */
  noScan?: boolean;
}

interface ProtectedForms {
  label: string;
  /** Split and folded: the configured path, and where it really is when that differs. */
  forms: Split[];
  /** The spellings as strings, for the inode scan. */
  paths: string[];
  except?: Split;
  lowValue: boolean;
  noScan: boolean;
}

interface EntryInputs {
  dirs: Dirs;
  home: string;
  root: string;
  extra: readonly string[];
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
}

function protectedEntries(i: EntryInputs): ProtectedEntry[] {
  const { dirs, home, root, platform, env } = i;
  const out: ProtectedEntry[] = [];
  const add = (label: string, p: string | undefined, more: Partial<ProtectedEntry> = {}): void => {
    if (p === undefined || p === '') return;
    out.push({ label, path: resolvePath(p), ...more });
  };
  /** An environment variable that names a location: only an absolute value counts (a relative one would mean "relative to wherever we run"). */
  const envPath = (name: string): string | undefined => {
    const v = env[name];
    return v !== undefined && v !== '' && isAbsolute(v) ? v : undefined;
  };
  add('the Frapto configuration directory', dirs.config);
  add('the Frapto data directory', dirs.data, { lowValue: true });
  add('the Frapto relay run directory', dirs.run);
  const h = (...parts: string[]): string => join(home, ...parts);
  add('SSH keys', h('.ssh'));
  add('AWS credentials', h('.aws'));
  add('AWS credentials', envPath('AWS_SHARED_CREDENTIALS_FILE'));
  add('AWS credentials', envPath('AWS_CONFIG_FILE'));
  add('Azure credentials', h('.azure'));
  add('GnuPG keys', h('.gnupg'));
  add('GnuPG keys', envPath('GNUPGHOME'));
  const configHomes = [h('.config')];
  const xdg = envPath('XDG_CONFIG_HOME');
  if (xdg !== undefined) configHomes.push(xdg);
  for (const c of configHomes) {
    add('Google Cloud credentials', join(c, 'gcloud'));
    add('GitHub CLI credentials', join(c, 'gh'));
    add('rclone credentials', join(c, 'rclone'));
    add('1Password CLI credentials', join(c, 'op'));
  }
  add('Google Cloud credentials', envPath('CLOUDSDK_CONFIG'));
  add('Docker credentials', h('.docker', 'config.json'));
  const dockerConfig = envPath('DOCKER_CONFIG');
  if (dockerConfig !== undefined) add('Docker credentials', join(dockerConfig, 'config.json'));
  add('Kubernetes credentials', h('.kube'));
  for (const k of (env.KUBECONFIG ?? '').split(delimiter))
    add('Kubernetes credentials', isAbsolute(k) ? k : undefined);
  add('netrc credentials', h('.netrc'));
  if (platform === 'win32') add('netrc credentials', h('_netrc'));
  add('git credentials', h('.git-credentials'));
  add('package registry credentials', h('.npmrc'));
  add('package registry credentials', envPath('NPM_CONFIG_USERCONFIG'));
  add('package registry credentials', h('.pypirc'));
  add('package registry credentials', h('.cargo', 'credentials.toml'));
  add('package registry credentials', h('.cargo', 'credentials'));
  add('package registry credentials', h('.gem', 'credentials'));
  add('package registry credentials', h('.m2', 'settings.xml'));
  add('database credentials', h('.pgpass'));
  add('Terraform credentials', h('.terraform.d', 'credentials.tfrc.json'));
  add('Terraform credentials', h('.terraform.d', 'credentials'));
  add('Vault credentials', h('.vault-token'));
  add('a password store', h('.password-store'));
  if (platform === 'darwin') add('the macOS keychains', h('Library', 'Keychains'));
  // System files. /dev/shm is the one place under them that may be a workspace; only that subtree is exempt.
  if (platform !== 'win32') {
    const rootSplit = split(root, true);
    const shm = split('/dev/shm', true);
    add('device files', '/dev', {
      noScan: true,
      ...(isUnder(rootSplit, shm) ? { except: rootSplit } : {}),
    });
    if (platform === 'linux') {
      add('process and kernel files', '/proc', { noScan: true });
      add('process and kernel files', '/sys', { noScan: true });
    }
  }
  for (const x of i.extra) {
    if (x === '') continue;
    const tilde = x === '~' || x.startsWith('~/') || x.startsWith('~\\');
    add(
      'a location protected by configuration',
      tilde ? join(home, x.slice(1)) : resolvePath(root, x),
    );
  }
  return out;
}

async function inventory(entries: readonly ProtectedEntry[]): Promise<ProtectedForms[]> {
  return Promise.all(
    entries.map(async (e) => {
      const paths = [e.path];
      try {
        const real = await realpathLenient(e.path);
        if (real !== e.path) paths.push(real);
      } catch {
        /* unresolvable: the configured spelling still protects */
      }
      const forms = paths.map((p) => split(p, true));
      return {
        label: e.label,
        forms,
        paths,
        ...(e.except === undefined ? {} : { except: e.except }),
        lowValue: e.lowValue === true,
        noScan: e.noScan === true,
      };
    }),
  );
}

function matchProtected(snapshot: readonly ProtectedForms[], path: string): string | undefined {
  const c = split(path, true);
  for (const e of snapshot) {
    if (e.except !== undefined && isUnder(c, e.except)) continue;
    for (const f of e.forms) if (isUnder(c, f)) return e.label;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------- hard-link identities

type Identity = { dev: number | bigint; ino: number | bigint };
const identityKey = (st: Identity): string => `${st.dev}:${st.ino}`;

interface IdentityTable {
  at: number;
  /** dev:ino of the regular files below the protected locations -> the category. */
  ids: Map<string, string>;
  /** Set when the scan of a credential tree was cut short: a multiply-linked file cannot be ruled out. */
  unverifiable: string | undefined;
}

/** Breadth first, so the top-level files (the valuable ones) are found before any budget runs out. */
async function scanTree(
  root: string,
  label: string,
  budgetLimit: number,
  maxDepth: number,
  ids: Map<string, string>,
): Promise<boolean> {
  let budget = budgetLimit;
  let truncated = false;
  let level: string[] = [root];
  for (let depth = 0; level.length > 0; depth++) {
    const next: string[] = [];
    for (const p of level) {
      if (budget <= 0) {
        truncated = true;
        break;
      }
      budget--;
      let st;
      try {
        st = await lstat(p, { bigint: true });
      } catch {
        continue;
      }
      if (st.isFile()) {
        ids.set(identityKey(st), label);
      } else if (st.isDirectory()) {
        if (depth >= maxDepth) {
          truncated = true;
          continue;
        }
        try {
          for (const n of await readdir(p)) next.push(join(p, n));
        } catch {
          /* unreadable: nothing in it can be read through us either */
        }
      }
    }
    level = next;
  }
  return truncated;
}

// ---------------------------------------------------------------------------------------------- Workspace

export interface WorkspaceOptions {
  dirs: Dirs;
  /** The user's home directory, absolute. Protected locations below it are derived from it. */
  home: string;
  /**
   * Further home directories (the account's own home when `$HOME` points elsewhere): everything protected below
   * `home` is protected below each of these too. Absolute; entries equal to `home` are ignored.
   */
  extraHomes?: string[];
  /** `paths.protected` from cli.toml. Absolute, `~/...` (home), or relative to the workspace root. */
  extraProtected?: string[];
  /**
   * The environment, for the locations tools read from it (XDG_CONFIG_HOME, GNUPGHOME, DOCKER_CONFIG, KUBECONFIG,
   * AWS_SHARED_CREDENTIALS_FILE, AWS_CONFIG_FILE, CLOUDSDK_CONFIG, NPM_CONFIG_USERCONFIG). Only absolute values
   * count. Defaults to `process.env`.
   */
  env?: Record<string, string | undefined>;
  /** Test seam: which platform's name rules apply. Defaults to this process's platform. */
  platform?: NodeJS.Platform;
  /** Test seam: force the case sensitivity of the containment check. Default: Windows, or a probe of the root. */
  caseInsensitive?: boolean;
  /** Test seam: the hard-link scan budgets (entries per protected tree; for the Frapto data tree). */
  hardLinkScan?: { entryBudget?: number; dataBudget?: number };
}

/** Refuses roots in system file systems; `/dev/shm` (a RAM disk people do use) is the one exception. */
function systemRootProblem(real: string, platform: NodeJS.Platform): string | null {
  if (platform === 'win32') return null;
  const c = split(real, true);
  const under = (p: string): boolean => isUnder(c, split(p, true));
  if ((under('/dev') && !under('/dev/shm')) || under('/proc') || under('/sys'))
    return 'workspace root is in a system directory (/dev, /proc or /sys)';
  return null;
}

export class Workspace implements WorkspaceLike {
  /** The real path of the workspace directory. */
  readonly root: string;
  /** Counters for tests and for `frapto doctor`. */
  readonly diagnostics = { identityScans: 0 };
  private readonly rootSplitCs: Split;
  private readonly rootSplitCi: Split;
  private snapshot: ProtectedForms[] = [];
  private snapshotAt = 0;
  private snapshotLoading: Promise<ProtectedForms[]> | undefined;
  private identities: IdentityTable | undefined;
  private identityLoading: Promise<IdentityTable> | undefined;

  private constructor(
    root: string,
    private readonly ci: boolean,
    private readonly platform: NodeJS.Platform,
    private readonly entries: ProtectedEntry[],
    private readonly homes: Split[],
    private readonly budgets: { entry: number; data: number },
  ) {
    this.root = root;
    this.rootSplitCs = split(root, false);
    this.rootSplitCi = split(root, true);
  }

  static async open(root: string, opts: WorkspaceOptions): Promise<Workspace> {
    if (!isAbsolute(opts.home)) throw new Error('home must be an absolute path');
    let real: string;
    try {
      real = await realpathNative(resolvePath(root));
    } catch (e) {
      throw new Error(
        `workspace root cannot be opened (${(e as NodeJS.ErrnoException).code ?? 'error'})`,
      );
    }
    if (!(await stat(real)).isDirectory()) throw new Error('workspace root is not a directory');
    const platform = opts.platform ?? process.platform;
    const problem = systemRootProblem(real, platform);
    if (problem !== null) throw new Error(problem);
    const ci = opts.caseInsensitive ?? (platform === 'win32' || (await probeCaseInsensitive(real)));
    const home = resolvePath(opts.home);
    const homes = [home];
    for (const x of opts.extraHomes ?? []) {
      if (!isAbsolute(x)) throw new Error('home must be an absolute path');
      const r = resolvePath(x);
      if (!homes.includes(r)) homes.push(r);
    }
    const entries: ProtectedEntry[] = [];
    for (const h of homes) {
      for (const e of protectedEntries({
        dirs: opts.dirs,
        home: h,
        root: real,
        extra: opts.extraProtected ?? [],
        platform,
        env: opts.env ?? process.env,
      })) {
        if (!entries.some((x) => x.path === e.path && x.label === e.label)) entries.push(e);
      }
    }
    const homePaths: string[] = [];
    for (const h of homes) {
      if (!homePaths.includes(h)) homePaths.push(h);
      try {
        const realHome = await realpathNative(h);
        if (!homePaths.includes(realHome)) homePaths.push(realHome);
      } catch {
        /* a home that does not exist has nothing under it */
      }
    }
    const ws = new Workspace(
      real,
      ci,
      platform,
      entries,
      homePaths.map((p) => split(p, true)),
      {
        entry: opts.hardLinkScan?.entryBudget ?? DEFAULT_ENTRY_BUDGET,
        data: opts.hardLinkScan?.dataBudget ?? DEFAULT_DATA_BUDGET,
      },
    );
    await ws.refresh(true);
    return ws;
  }

  /**
   * Where the protected locations really are (a protected directory may itself be a symlink). Looked up again
   * when the last answer is older than a second, and shared by concurrent calls: a tool that resolves thousands
   * of paths in a row must not pay ~100 system calls for each. Whatever the answer, the configured spelling of
   * every protected path is always checked, so staleness can only affect an alias created within that second.
   */
  private async refresh(force = false): Promise<ProtectedForms[]> {
    if (!force && Date.now() - this.snapshotAt < SNAPSHOT_TTL_MS) return this.snapshot;
    this.snapshotLoading ??= inventory(this.entries)
      .then((s) => {
        this.snapshot = s;
        this.snapshotAt = Date.now();
        return s;
      })
      .finally(() => {
        this.snapshotLoading = undefined;
      });
    return this.snapshotLoading;
  }

  /**
   * The table of protected inodes, built at most once at a time (every concurrent caller awaits the same scan)
   * and reused while younger than `maxAge`.
   */
  private async identityTable(maxAge: number): Promise<IdentityTable> {
    const have = this.identities;
    if (have !== undefined && Date.now() - have.at <= maxAge) return have;
    this.identityLoading ??= this.scanIdentities()
      .then((t) => {
        this.identities = t;
        return t;
      })
      .finally(() => {
        this.identityLoading = undefined;
      });
    return this.identityLoading;
  }

  private async scanIdentities(): Promise<IdentityTable> {
    this.diagnostics.identityScans++;
    const snapshot = await this.refresh();
    const ids = new Map<string, string>();
    let unverifiable: string | undefined;
    // Every tree has its own budget, and the trees are scanned side by side: a huge transcript directory cannot
    // use up what the credential directories need. Whichever way it ends, the table says whether it is complete.
    await Promise.all(
      snapshot
        .filter((e) => !e.noScan)
        .map(async (e) => {
          const where = e.paths[e.paths.length - 1] as string; // the real location when it differs
          const cut = await scanTree(
            where,
            e.label,
            e.lowValue ? this.budgets.data : this.budgets.entry,
            e.lowValue ? DATA_MAX_DEPTH : ENTRY_MAX_DEPTH,
            ids,
          );
          if (cut && !e.lowValue) unverifiable ??= e.label;
        }),
    );
    return { at: Date.now(), ids, unverifiable };
  }

  /**
   * Call once before walking a tree: refreshes where the protected locations are and builds the hard-link table
   * if it is missing or older than 2 s. After it, `isProtectedPath` / `isProtectedFile` answer without I/O.
   */
  async prepare(): Promise<void> {
    await this.refresh(true);
    if (this.platform !== 'win32') await this.identityTable(IDENTITY_MISS_RESCAN_MS);
  }

  /**
   * Is this REAL path inside a protected location? Synchronous, for tools that walk a tree and must skip what
   * they may not read. The answer is as of the last `prepare()` / `resolve()` (the inventory is at most a second
   * old; the configured spelling of each location is always checked regardless).
   */
  isProtectedPath(realPath: string): boolean {
    return matchProtected(this.snapshot, realPath) !== undefined;
  }

  /**
   * Where the protected locations are, as plain absolute paths (the configured spelling and, once the inventory
   * has run, where each really is). For the permission engine, which reads shell commands as TEXT and matches
   * the words in them (wildcards included) against these. `/dev` as a whole is left out: `/dev/null` and
   * `/dev/urandom` are fine, and the engine names the few device files that are not.
   */
  protectedLocations(): string[] {
    const out = new Set<string>();
    for (const e of this.entries) if (e.path !== '' && e.path !== '/dev') out.add(e.path);
    for (const e of this.snapshot)
      for (const p of e.paths) if (p !== '' && p !== '/dev') out.add(p);
    return [...out];
  }

  /**
   * `isProtectedPath` plus hard links: a file with more than one link is protected when its inode is in the table
   * of protected files, and also when the table is missing (no `prepare()` yet) or incomplete (a credential tree
   * was too large to scan): it cannot be ruled out. Pass the walker's own `lstat` (bigint stats are exact; a
   * number inode above 2^53 is treated as unverifiable).
   */
  isProtectedFile(realPath: string, st: FileIdentity): boolean {
    if (matchProtected(this.snapshot, realPath) !== undefined) return true;
    if (this.platform === 'win32' || Number(st.nlink) < 2) return false;
    const table = this.identities;
    if (table === undefined) return true;
    if (typeof st.ino === 'number' && !Number.isSafeInteger(st.ino)) return true;
    return table.ids.has(identityKey(st)) || table.unverifiable !== undefined;
  }

  private inside(p: string): boolean {
    return this.ci
      ? isUnder(split(p, true), this.rootSplitCi)
      : isUnder(split(p, false), this.rootSplitCs);
  }

  /** Why a file with several links is refused, or undefined when it is fine. */
  private async hardLinkProblem(real: string): Promise<string | undefined> {
    if (this.platform === 'win32') return undefined;
    let st;
    try {
      st = await lstat(real, { bigint: true });
    } catch {
      return undefined;
    }
    if (!st.isFile() || st.nlink < 2n) return undefined;
    const key = identityKey(st);
    let table = await this.identityTable(IDENTITY_TTL_MS);
    let label = table.ids.get(key);
    if (label === undefined) {
      // A miss: the file may have been linked after the table was built. Look again, at most every 2 s.
      table = await this.identityTable(IDENTITY_MISS_RESCAN_MS);
      label = table.ids.get(key);
    }
    if (label !== undefined)
      return `this file is a hard link to a protected file (${label}); it is never read or written`;
    if (table.unverifiable !== undefined)
      return `this file has several hard links and cannot be checked against the protected files (unverifiable_hardlink: ${table.unverifiable} is too large to scan); it is not read or written`;
    return undefined;
  }

  /** Folded elements of `p` below `base` (all of them when `p` is not below it). */
  private relative(p: string, base: Split): string[] {
    const c = split(p, true);
    return isUnder(c, base) ? c.parts.slice(base.parts.length) : c.parts;
  }

  async resolve(input: string, access: 'read' | 'write'): Promise<PathVerdict> {
    void access; // read and write are judged by the same rules; the permission engine tells them apart
    const invalid = (message: string): PathVerdict => ({ ok: false, reason: 'invalid', message });
    const protectedBy = (label: string): PathVerdict => ({
      ok: false,
      reason: 'protected',
      message: `this location is protected (${label}); it is never read or written`,
    });

    const bad = inputProblem(input);
    if (bad !== null) return invalid(bad);
    if (this.platform === 'win32') {
      const w = windowsPathProblem(input);
      if (w !== null) return invalid(w);
    }

    const abs = resolvePath(this.root, input);
    const snapshot = await this.refresh();
    const early = matchProtected(snapshot, abs);
    if (early !== undefined) return protectedBy(early);

    let real: string;
    try {
      real = await realpathLenient(abs);
    } catch (e) {
      return invalid(describeFailure(e));
    }
    const hit = matchProtected(snapshot, real);
    if (hit !== undefined) return protectedBy(hit);
    const linked = await this.hardLinkProblem(real);
    if (linked !== undefined) return { ok: false, reason: 'protected', message: linked };

    const inside = this.inside(real);
    const lexicallyInside = this.inside(abs);
    const win = this.platform === 'win32';
    const flags: PathFlag[] = [];
    if (!inside) flags.push('outside_workspace');
    if (lexicallyInside && !inside) flags.push('symlink_escape');
    const below = (p: string): string[] => elementsBelow(p, this.root, this.ci);
    if ([...below(abs), ...below(real)].some((el) => isGitElement(el, win)))
      flags.push('git_internal');
    if ([abs, real].some((p) => isDotenvName(basename(p), win))) flags.push('dotenv');
    if ([abs, real].some((p) => isExecConfig(this.relative(p, this.rootSplitCi))))
      flags.push('exec_config');
    if (
      [abs, real].some((p) =>
        this.homes.some((h) => isUnder(split(p, true), h) && isShellStartup(this.relative(p, h))),
      )
    )
      flags.push('shell_startup');
    return { ok: true, input, abs, real, inside, flags };
  }
}
