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
//   against a confused model, not a sandbox against a hostile local process (that is Phase 3b).
//   Hard links: a hard link to a protected FILE is detected by inode (bounded scan of the protected trees, cached
//   for 30 s); a hard link to a file that was never listed cannot be told from a normal file.
//   Windows: the rules are written (reserved names, trailing dots, device / UNC / stream paths) but UNVERIFIED.

import { realpath as realpathCb } from 'node:fs';
import { lstat, readdir, readlink, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { dirname, basename, isAbsolute, join, parse, resolve as resolvePath, sep } from 'node:path';
import type { Dirs } from '@frapto/relay-client';
import type { PathFlag, PathVerdict, WorkspaceLike } from './types.js';

/** `fs.realpath.native` (the OS's realpath: canonical case, short names) as a promise. */
const realpathNative = promisify(realpathCb.native);

const MAX_INPUT_CHARS = 4096;
const MAX_SYMLINK_HOPS = 40;
const DOTENV_EXEMPT = new Set(['.env.example', '.env.sample', '.env.template']);
const IDENTITY_MAX_ENTRIES = 4000;
const IDENTITY_MAX_DEPTH = 5;
const IDENTITY_TTL_MS = 30_000;
const SNAPSHOT_TTL_MS = 1000;

// ------------------------------------------------------------------------------------------------ text rules

/** Case and Unicode-normalisation folding (a path on macOS may be stored NFD, on Windows in any case). */
function fold(s: string): string {
  return s.normalize('NFD').toLowerCase().normalize('NFD');
}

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

function isDotenvName(name: string, win: boolean): boolean {
  let n = fold(name);
  if (win) n = n.replace(/[. ]+$/, '');
  return n === '.env' || (n.startsWith('.env.') && !DOTENV_EXEMPT.has(n));
}

function isGitElement(name: string, win: boolean): boolean {
  const n = fold(name);
  return n === '.git' || (win && /^git~\d+$/.test(n));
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
}

interface ProtectedForms {
  label: string;
  /** Split and folded: the configured path, and where it really is when that differs. */
  forms: Split[];
  /** The spellings as strings, for the inode scan. */
  paths: string[];
  except?: Split;
}

function protectedEntries(
  dirs: Dirs,
  home: string,
  root: string,
  extra: readonly string[],
  platform: NodeJS.Platform,
): ProtectedEntry[] {
  const out: ProtectedEntry[] = [];
  const add = (label: string, p: string | undefined, except?: Split): void => {
    if (p === undefined || p === '') return;
    out.push(
      except === undefined
        ? { label, path: resolvePath(p) }
        : { label, path: resolvePath(p), except },
    );
  };
  add('the Frapto configuration directory', dirs.config);
  add('the Frapto data directory', dirs.data);
  add('the Frapto relay run directory', dirs.run);
  const h = (...parts: string[]): string => join(home, ...parts);
  add('SSH keys', h('.ssh'));
  add('AWS credentials', h('.aws'));
  add('GnuPG keys', h('.gnupg'));
  add('Google Cloud credentials', h('.config', 'gcloud'));
  add('Docker credentials', h('.docker', 'config.json'));
  add('netrc credentials', h('.netrc'));
  if (platform === 'win32') add('netrc credentials', h('_netrc'));
  add('git credentials', h('.git-credentials'));
  add('package registry credentials', h('.npmrc'));
  add('package registry credentials', h('.pypirc'));
  add('Kubernetes credentials', h('.kube'));
  add('GitHub CLI credentials', h('.config', 'gh'));
  // System files. A workspace the user deliberately put below one of them (/dev/shm) keeps working.
  const rootSplit = split(root, true);
  const system = (label: string, p: string): void =>
    add(label, p, isUnder(rootSplit, split(p, true)) ? rootSplit : undefined);
  if (platform !== 'win32') {
    system('device files', '/dev');
    if (platform === 'linux') {
      system('process and kernel files', '/proc');
      system('process and kernel files', '/sys');
    }
  }
  for (const x of extra) {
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
      return e.except === undefined
        ? { label: e.label, forms, paths }
        : { label: e.label, forms, paths, except: e.except };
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

/** dev:ino of the regular files below the protected locations (bounded). */
async function scanIdentities(snapshot: readonly ProtectedForms[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  let budget = IDENTITY_MAX_ENTRIES;
  const seen = new Set<string>();
  const walk = async (label: string, p: string, depth: number): Promise<void> => {
    if (budget <= 0 || seen.has(p)) return;
    seen.add(p);
    budget--;
    let st;
    try {
      st = await lstat(p);
    } catch {
      return;
    }
    if (st.isFile()) {
      ids.set(`${st.dev}:${st.ino}`, label);
    } else if (st.isDirectory() && depth < IDENTITY_MAX_DEPTH) {
      let names: string[] = [];
      try {
        names = await readdir(p);
      } catch {
        return;
      }
      for (const n of names) await walk(label, join(p, n), depth + 1);
    }
  };
  for (const e of snapshot) for (const p of e.paths) await walk(e.label, p, 0);
  return ids;
}

// ---------------------------------------------------------------------------------------------- Workspace

export interface WorkspaceOptions {
  dirs: Dirs;
  /** The user's home directory, absolute. Protected locations below it are derived from it. */
  home: string;
  /** `paths.protected` from cli.toml. Absolute, `~/...` (home), or relative to the workspace root. */
  extraProtected?: string[];
  /** Test seam: which platform's name rules apply. Defaults to this process's platform. */
  platform?: NodeJS.Platform;
  /** Test seam: force the case sensitivity of the containment check. Default: Windows, or a probe of the root. */
  caseInsensitive?: boolean;
}

export class Workspace implements WorkspaceLike {
  /** The real path of the workspace directory. */
  readonly root: string;
  private readonly rootSplitCs: Split;
  private readonly rootSplitCi: Split;
  private snapshot: ProtectedForms[] = [];
  private snapshotAt = 0;
  private snapshotLoading: Promise<ProtectedForms[]> | undefined;
  private identities: { at: number; ids: Map<string, string> } | undefined;

  private constructor(
    root: string,
    private readonly ci: boolean,
    private readonly platform: NodeJS.Platform,
    private readonly entries: ProtectedEntry[],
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
    const ci = opts.caseInsensitive ?? (platform === 'win32' || (await probeCaseInsensitive(real)));
    const entries = protectedEntries(
      opts.dirs,
      resolvePath(opts.home),
      real,
      opts.extraProtected ?? [],
      platform,
    );
    const ws = new Workspace(real, ci, platform, entries);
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
   * Is this REAL path inside a protected location? Synchronous, for tools that walk a tree and must skip what
   * they may not read (the answer is as of the last `resolve`).
   */
  isProtected(realPath: string): boolean {
    return matchProtected(this.snapshot, realPath) !== undefined;
  }

  private inside(p: string): boolean {
    return this.ci
      ? isUnder(split(p, true), this.rootSplitCi)
      : isUnder(split(p, false), this.rootSplitCs);
  }

  private async hardLinkOfProtected(
    real: string,
    snapshot: readonly ProtectedForms[],
  ): Promise<string | undefined> {
    if (this.platform === 'win32') return undefined;
    let st;
    try {
      st = await lstat(real);
    } catch {
      return undefined;
    }
    if (!st.isFile() || st.nlink < 2) return undefined;
    const now = Date.now();
    if (this.identities === undefined || now - this.identities.at > IDENTITY_TTL_MS) {
      this.identities = { at: now, ids: await scanIdentities(snapshot) };
    }
    return this.identities.ids.get(`${st.dev}:${st.ino}`);
  }

  async resolve(input: string, access: 'read' | 'write'): Promise<PathVerdict> {
    void access; // read and write are judged by the same rules; the permission engine tells them apart
    const invalid = (message: string): PathVerdict => ({ ok: false, reason: 'invalid', message });
    const protectedBy = (label: string, hard = false): PathVerdict => ({
      ok: false,
      reason: 'protected',
      message: hard
        ? `this file is a hard link to a protected file (${label}); it is never read or written`
        : `this location is protected (${label}); it is never read or written`,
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
    const linked = await this.hardLinkOfProtected(real, snapshot);
    if (linked !== undefined) return protectedBy(linked, true);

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
    return { ok: true, input, abs, real, inside, flags };
  }
}
