// SPDX-License-Identifier: Apache-2.0
//
// The list of folders the coding screen was used in (Phase 4b D9). The page never names a folder to open:
// the path comes out of the native folder picker in the Rust shell, which canonicalises it and applies the
// folder rules, and only then is it touched here. This store keeps the text it is given (it does not
// resolve, normalise or trust it) after the checks below, so a hostile value cannot grow the database, break
// a line of the display or pass for a relative path. The conversations themselves live in the app-server, not
// here. Two implementations sit behind the interface, MemoryWorkspaces and the Rust crate `desktop-store`,
// and both run the same vectors (vectors/workspace-vectors.json).
//
// Errors are the StoreError of types.ts (one fixed sentence per code, never any of the text).

export { StoreError, type StoreErrorCode } from './types';

export interface Workspace {
  /** The folder, as stored: an absolute path of the protocol's `cwd` form, at most 1,024 code points. */
  path: string;
  /** The last folder name of `path`, derived by the store (never sent by the page), at most 120 code points. */
  label: string;
  /** Milliseconds (the `now` of the last touch). */
  lastUsed: number;
  /** Milliseconds (the `now` of the touch that added it). */
  createdAt: number;
}

export interface WorkspaceStore {
  /** Newest `lastUsed` first (ties: newer `createdAt`, then the larger path by code point). */
  list(): Promise<Workspace[]>;
  /**
   * Adds the path, or moves `lastUsed` of a known one to `now` (`createdAt` and `label` stay). When a new
   * path would be the 21st, the one that sorts last in `list()` is dropped in the same call.
   * `invalid`: not a string, not an absolute path, a control or bidi character, a bad `now`.
   * `too_large`: more than 1,024 code points (checked after every `invalid` rule).
   */
  touch(path: string, now: number): Promise<Workspace>;
  /** Removes the path. A path that is not stored is not an error; a path that breaks the rules of `touch` is `invalid`. */
  forget(path: string): Promise<void>;
}

/** Phase 4b D9. The Rust side checks the same numbers; `pathChars` is the protocol's `MAX_CWD_CHARS`. */
export const WORKSPACE_LIMITS = {
  maxWorkspaces: 20,
  pathChars: 1024,
  labelChars: 120,
} as const;
