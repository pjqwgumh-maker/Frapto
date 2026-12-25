// SPDX-License-Identifier: Apache-2.0
//
// The one directory walker `glob` and `grep` share. What it guarantees:
//   * Symbolic links are never followed (not for directories, not for files): a link is counted and skipped, so
//     a loop or a link out of the workspace cannot make a walk leave the tree it started in or run forever.
//   * Protected locations are skipped, not just refused: a directory for which `isProtectedPath` is true is not
//     entered, a file for which `isProtectedFile` is true (path rules and hard-link identity, from the file's own
//     lstat) is not handed to the caller. Each skip is counted, so the result can say "N protected entries
//     skipped" without saying which.
//   * Order is deterministic: the entries of a directory are visited in code-unit order of `name` (a directory
//     sorts as `name/`), which makes the whole walk the code-unit order of the full relative paths.
//   * Bounded: entries visited, depth, entries read from one directory, a wall-clock deadline, and the caller's
//     AbortSignal, all checked per entry; the loop yields to the event loop every few hundred entries even when
//     every answer comes from the file system cache.
//   * Nothing is read except directory listings and `lstat`s: file contents are the caller's job, and the caller
//     opens them only through `openRegularRead`.
//   A directory is `lstat`ed again right before it is entered, so one swapped for a symbolic link after it was
//   listed is not entered. The residual race is the microseconds between that `lstat` and the `opendir` (Node has
//   no openat2); this is a guard rail, not a sandbox (see workspace.ts).

import type { BigIntStats } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDotenvName, isGitElement } from '../workspace.js';
import { isFraptoTempName } from './fsutil.js';
import type { WorkspaceLike } from '../types.js';

const WIN = process.platform === 'win32';

export const MAX_WALK_DEPTH = 40;
/** Entries read from one directory; a directory with more is cut (and counted), never read whole. */
export const MAX_DIR_ENTRIES = 100_000;
const YIELD_EVERY = 256;

export interface WalkSkips {
  protected: number;
  symlinks: number;
  /** FIFOs, sockets, devices. */
  special: number;
  /** `.env` files, credential files, private keys (their names may be listed by glob, a search never reads them). */
  sensitive: number;
  /** `.git`, `node_modules`. */
  excluded: number;
  unreadable: number;
  tooDeep: number;
  /** Directories with more entries than `MAX_DIR_ENTRIES`. */
  dirCapped: number;
  /** Unfinished temp files of a write that was interrupted (`.frapto-<16 hex>.tmp`). */
  temp: number;
}

export function emptySkips(): WalkSkips {
  return {
    protected: 0,
    symlinks: 0,
    special: 0,
    sensitive: 0,
    excluded: 0,
    unreadable: 0,
    tooDeep: 0,
    dirCapped: 0,
    temp: 0,
  };
}

export type WalkStop = 'complete' | 'visitor' | 'deadline' | 'aborted' | 'entries';

export interface WalkFile {
  real: string;
  /** Path elements below the start directory. */
  segments: string[];
  /** `segments` joined with `/`. */
  rel: string;
  st: BigIntStats;
}

export interface WalkOptions {
  workspace: WorkspaceLike;
  signal: AbortSignal;
  /** Epoch milliseconds. */
  deadlineAt: number;
  /** Entries (files and directories) looked at before the walk gives up. */
  maxEntries: number;
  maxDepth?: number;
  /** Lower-case names that are not entered / not reported (see `isGitElement` for `.git`). */
  skipNames: ReadonlySet<string>;
  /** Skip files for which `isSensitiveName` is true (a search must not hand them to the model). */
  skipSensitive: boolean;
  /** Called with the directory's path elements below the start; false = nothing below can matter. */
  shouldDescend?: (segments: string[]) => boolean;
}

export interface WalkResult {
  stop: WalkStop;
  /** Entries looked at. */
  entries: number;
  /** Regular files handed to the caller. */
  files: number;
  skips: WalkSkips;
}

type Kind = 'dir' | 'file' | 'symlink' | 'special';
interface Ent {
  name: string;
  kind: Kind;
}

function kindOfDirent(d: {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  isFIFO(): boolean;
  isSocket(): boolean;
  isBlockDevice(): boolean;
  isCharacterDevice(): boolean;
}): Kind | undefined {
  if (d.isSymbolicLink()) return 'symlink';
  if (d.isDirectory()) return 'dir';
  if (d.isFile()) return 'file';
  if (d.isFIFO() || d.isSocket() || d.isBlockDevice() || d.isCharacterDevice()) return 'special';
  return undefined; // the file system did not say (DT_UNKNOWN)
}

const SENSITIVE_NAMES = new Set([
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.envrc',
  '.htpasswd',
  '.pgpass',
  'terraform.tfstate',
  'terraform.tfstate.backup',
]);
const SENSITIVE_EXTENSIONS = [
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.ppk',
  '.tfvars',
];
const SENSITIVE_PREFIXES = ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'];

/**
 * Names of files whose CONTENT a search must not return even though the file is inside the project: `.env` and
 * `.env.*` (not `.env.example` and the like), package-manager and VCS credential files, private keys and
 * certificate stores, Terraform variable and state files. A public key (`id_rsa.pub`) is fine. Listing the NAME
 * (glob, list_dir) and reading such a file by naming it (read_file, grep with `path` = the file) stay possible:
 * the permission engine sees that path and asks. This is a list of well-known names, not a secret detector (the
 * redactor catches token shapes in whatever does get through).
 */
export function isSensitiveName(name: string): boolean {
  if (isDotenvName(name, WIN)) return true;
  const lower = name.toLowerCase();
  if (SENSITIVE_NAMES.has(lower)) return true;
  if (SENSITIVE_EXTENSIONS.some((e) => lower.endsWith(e))) return true;
  return !lower.endsWith('.pub') && SENSITIVE_PREFIXES.some((p) => lower.startsWith(p));
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Every entry of `dir`, name and kind, sorted (directories as `name/`). Throws what the system throws (the
 * caller counts it as unreadable). `capped` is true when the directory had more entries than were read.
 */
export async function listDirectory(
  dir: string,
  limit = MAX_DIR_ENTRIES,
): Promise<{ entries: Ent[]; capped: boolean }> {
  const handle = await opendir(dir);
  const entries: Ent[] = [];
  let capped = false;
  try {
    for await (const d of handle) {
      if (entries.length >= limit) {
        capped = true;
        break;
      }
      let kind = kindOfDirent(d);
      if (kind === undefined) {
        try {
          const st = await lstat(join(dir, d.name));
          kind = st.isSymbolicLink()
            ? 'symlink'
            : st.isDirectory()
              ? 'dir'
              : st.isFile()
                ? 'file'
                : 'special';
        } catch {
          continue; // gone since it was listed
        }
      }
      entries.push({ name: d.name, kind });
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  entries.sort((a, b) => {
    const ka = a.kind === 'dir' ? `${a.name}/` : a.name;
    const kb = b.kind === 'dir' ? `${b.name}/` : b.name;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return { entries, capped };
}

export async function walkTree(
  startReal: string,
  opts: WalkOptions,
  onFile: (file: WalkFile) => Promise<'continue' | 'stop'>,
): Promise<WalkResult> {
  await opts.workspace.prepare();
  const maxDepth = opts.maxDepth ?? MAX_WALK_DEPTH;
  const skips = emptySkips();
  let entries = 0;
  let files = 0;
  let stop: WalkStop = 'complete';
  let ticks = 0;

  /** True when the walk must end now (and sets `stop`). */
  const mustStop = (): boolean => {
    if (opts.signal.aborted) {
      stop = 'aborted';
      return true;
    }
    if (Date.now() >= opts.deadlineAt) {
      stop = 'deadline';
      return true;
    }
    if (entries >= opts.maxEntries) {
      stop = 'entries';
      return true;
    }
    return false;
  };

  const visit = async (dirReal: string, segments: string[], depth: number): Promise<boolean> => {
    let listing: { entries: Ent[]; capped: boolean };
    try {
      listing = await listDirectory(dirReal);
    } catch {
      skips.unreadable++;
      return true;
    }
    if (listing.capped) skips.dirCapped++;
    for (const ent of listing.entries) {
      if (mustStop()) return false;
      if (++ticks % YIELD_EVERY === 0) await tick();
      entries++;
      const real = join(dirReal, ent.name);
      if (opts.workspace.isProtectedPath(real)) {
        skips.protected++;
        continue;
      }
      if (ent.kind === 'symlink') {
        skips.symlinks++;
        continue;
      }
      const lower = ent.name.toLowerCase();
      if (
        opts.skipNames.has(lower) ||
        (opts.skipNames.has('.git') && isGitElement(ent.name, WIN))
      ) {
        skips.excluded++;
        continue;
      }
      if (ent.kind === 'special') {
        skips.special++;
        continue;
      }
      if (ent.kind === 'file' && isFraptoTempName(ent.name)) {
        skips.temp++;
        continue;
      }
      const childSegments = [...segments, ent.name];
      if (ent.kind === 'dir') {
        if (depth + 1 > maxDepth) {
          skips.tooDeep++;
          continue;
        }
        if (opts.shouldDescend !== undefined && !opts.shouldDescend(childSegments)) continue;
        // Right before entering: still a real directory, not a link put there since it was listed?
        try {
          const again = await lstat(real);
          if (!again.isDirectory()) {
            if (again.isSymbolicLink()) skips.symlinks++;
            else skips.special++;
            continue;
          }
        } catch {
          skips.unreadable++;
          continue;
        }
        if (!(await visit(real, childSegments, depth + 1))) return false;
        continue;
      }
      // a regular file (as far as the listing said): look at the file itself, with its link count
      let st: BigIntStats;
      try {
        st = await lstat(real, { bigint: true });
      } catch {
        skips.unreadable++;
        continue;
      }
      if (st.isSymbolicLink()) {
        skips.symlinks++;
        continue;
      }
      if (!st.isFile()) {
        skips.special++;
        continue;
      }
      if (opts.workspace.isProtectedFile(real, st)) {
        skips.protected++;
        continue;
      }
      if (opts.skipSensitive && isSensitiveName(ent.name)) {
        skips.sensitive++;
        continue;
      }
      files++;
      const verdict = await onFile({
        real,
        segments: childSegments,
        rel: childSegments.join('/'),
        st,
      });
      if (verdict === 'stop') {
        stop = 'visitor';
        return false;
      }
    }
    return true;
  };

  if (!mustStop()) await visit(startReal, [], 0);
  return { stop, entries, files, skips };
}

/** "3 protected, 2 symbolic links" for the footer of a result; empty when nothing was skipped. */
export function describeSkips(s: Partial<WalkSkips> & Record<string, number | undefined>): string {
  const parts: string[] = [];
  const add = (n: number | undefined, text: string): void => {
    if (n !== undefined && n > 0) parts.push(`${n} ${text}`);
  };
  add(s.protected, 'protected');
  add(s.symlinks, s.symlinks === 1 ? 'symbolic link' : 'symbolic links');
  add(s.excluded, 'in .git or node_modules (excluded)');
  add(
    s.sensitive,
    s.sensitive === 1
      ? 'sensitive file (never searched)'
      : 'sensitive files (.env, credentials, keys; never searched)',
  );
  add(s.special, 'special files');
  add(s.unreadable, 'unreadable');
  add(s.tooDeep, 'too deep');
  add(s.dirCapped, 'directories cut at 100000 entries');
  add(s.binary, 'binary');
  add(s.tooLarge, 'too large');
  add(s.slow, 'too slow for the regular expression');
  add(s.temp, s.temp === 1 ? 'unfinished write file' : 'unfinished write files');
  return parts.join(', ');
}
