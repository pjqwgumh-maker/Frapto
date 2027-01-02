// SPDX-License-Identifier: Apache-2.0
//
// A WorkspaceStore that lives in a Map and nowhere else (unit tests and the browser-only web mode). It
// follows the rules of the Rust crate `desktop-store` (src/workspaces.rs), and both run the same vectors
// (vectors/workspace-vectors.json). Whatever goes in or comes out is copied.

import { codePointLength, readNow, toWellFormed } from './validate';
import { StoreError } from './types';
import { WORKSPACE_LIMITS, type Workspace, type WorkspaceStore } from './workspaceTypes';

/**
 * What a path may not hold: C0, DEL, C1, the bidi controls, the line and paragraph separators, the zero-width
 * space, the word joiner, the BOM and the interlinear annotation marks. The same set as the folder rules of
 * the shell (`is_bad_char` in workspace_rules.rs).
 */
const FORBIDDEN_IN_PATH =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff\ufff9-\ufffb]/;
/** The shape of the protocol's `cwd`: `/`, a drive letter and a separator, or two backslashes. */
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

const invalid = (): never => {
  throw new StoreError('invalid');
};

/** The path as it is stored: well-formed text in the shape of an absolute path. `invalid` before `too_large`. */
function checkPathContent(v: unknown): string {
  if (typeof v !== 'string') return invalid();
  const s = toWellFormed(v);
  if (FORBIDDEN_IN_PATH.test(s) || !ABSOLUTE.test(s)) return invalid();
  return s;
}

function checkPathLength(s: string): void {
  if (s.length > WORKSPACE_LIMITS.pathChars && codePointLength(s) > WORKSPACE_LIMITS.pathChars) {
    throw new StoreError('too_large');
  }
}

/** The longest prefix of `s` with at most `max` code points. */
function cut(s: string, max: number): string {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (n === max) return s.slice(0, i);
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return s;
}

/**
 * The last non-empty folder name of the path, cut to 120 code points. A POSIX path (`/...`) is split at `/`;
 * a drive or UNC path at `/` and `\`. A path without any name (`/`, `\\`) is its own label.
 */
export function workspaceLabel(path: string): string {
  const parts = path.startsWith('/') ? path.split('/') : path.split(/[\\/]/);
  const last = parts.filter((p) => p !== '').pop();
  return cut(last ?? path, WORKSPACE_LIMITS.labelChars);
}

/** Unicode code point order (= UTF-8 byte order, which SQLite's BINARY collation uses; not UTF-16 order). */
function compareByCodePoint(a: string, b: string): number {
  const x = Array.from(a, (c) => c.codePointAt(0) as number);
  const y = Array.from(b, (c) => c.codePointAt(0) as number);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++)
    if (x[i] !== y[i]) return (x[i] as number) < (y[i] as number) ? -1 : 1;
  return x.length - y.length;
}

/** The order of `list()`: newest lastUsed, then newest createdAt, then the larger path. */
const listOrder = (a: Workspace, b: Workspace): number =>
  b.lastUsed - a.lastUsed || b.createdAt - a.createdAt || compareByCodePoint(b.path, a.path);

export class MemoryWorkspaces implements WorkspaceStore {
  readonly #rows = new Map<string, Workspace>();

  async list(): Promise<Workspace[]> {
    return [...this.#rows.values()].sort(listOrder).map((w) => ({ ...w }));
  }

  async touch(path: string, now: number): Promise<Workspace> {
    const key = checkPathContent(path);
    const at = readNow(now);
    checkPathLength(key);
    const known = this.#rows.get(key);
    if (known !== undefined) {
      known.lastUsed = at;
      return { ...known };
    }
    if (this.#rows.size >= WORKSPACE_LIMITS.maxWorkspaces) {
      const oldest = [...this.#rows.values()].sort(listOrder).pop();
      if (oldest !== undefined) this.#rows.delete(oldest.path);
    }
    const row: Workspace = { path: key, label: workspaceLabel(key), lastUsed: at, createdAt: at };
    this.#rows.set(key, row);
    return { ...row };
  }

  async forget(path: string): Promise<void> {
    const key = checkPathContent(path);
    checkPathLength(key);
    this.#rows.delete(key);
  }
}
