// SPDX-License-Identifier: Apache-2.0
//
// The folder commands of the Rust shell, as the coding screen's entry uses them (Phase 4b D6, D8, D9).
//
//   node_check       {}            -> { ok, major? }         looks for Node.js 22.12 or later; starts nothing
//   workspace_pick   {}            -> { path, label } | null the NATIVE folder window; null = the person closed it
//   workspace_check  { path }      -> { isGit }              only for a folder the shell admitted
//   workspace_list   {}            -> [{ path, label, lastUsed, createdAt, usable }]   at most 20
//   workspace_touch  { path }      -> the same row           saves the folder (the shell checks it again first)
//   workspace_forget { path }      -> null                   takes it off the list
//
// The page never names a folder out of thin air: a path it sends here came out of `workspace_pick` or
// `workspace_list`, and the shell refuses any other. The path is passed on byte for byte (the shell compares it with
// the folder it stored as allowed), so it is never trimmed, normalised or re-encoded here. Nothing in a reply is
// trusted: it is rebuilt field by field, and a reply of the wrong shape is `io`. A failure is one of five fixed
// codes and carries no text of the shell, the path or the system (no `cause`).
import { ownValue } from '../../chat/safeRead';
import { WORKSPACE_LIMITS } from '../../store/workspaceTypes';

export type WorkspaceErrorCode = 'not_found' | 'refused' | 'invalid' | 'too_large' | 'io';

const CODES: readonly string[] = [
  'not_found',
  'refused',
  'invalid',
  'too_large',
  'io',
] satisfies WorkspaceErrorCode[];

const MESSAGES: Readonly<Record<WorkspaceErrorCode, string>> = Object.freeze({
  not_found: 'The folder was not found',
  refused: 'The folder was refused',
  invalid: 'The folder name cannot be used',
  too_large: 'The folder name is too long',
  io: 'The folder commands are not available',
});

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;
  constructor(code: WorkspaceErrorCode) {
    super(MESSAGES[code]);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

export interface NodeStatus {
  ok: boolean;
  /** The major version, when a version could be read. */
  major?: number;
}
export interface PickedFolder {
  path: string;
  label: string;
}
export interface SavedFolder extends PickedFolder {
  lastUsed: number;
  createdAt: number;
  /** False: the folder is gone, moved or no longer allowed. It stays on the list so it can be removed. */
  usable: boolean;
}

export interface WorkspaceApi {
  /** Rejects with `io` when the answer cannot be read (the screen then treats Node.js as not available). */
  nodeCheck(): Promise<NodeStatus>;
  pick(): Promise<PickedFolder | null>;
  check(path: string): Promise<{ isGit: boolean }>;
  list(): Promise<SavedFolder[]>;
  touch(path: string): Promise<SavedFolder>;
  forget(path: string): Promise<void>;
}

/** `invoke` of `@tauri-apps/api/core`, or a stand-in. */
export type Invoke = (cmd: string, args: unknown) => Promise<unknown>;

const bad = (): never => {
  throw new WorkspaceError('io');
};

const text = (v: unknown, max: number): string =>
  typeof v === 'string' && v.length > 0 && [...v].length <= max ? v : bad();

function node(v: unknown): NodeStatus {
  const ok = ownValue(v, 'ok');
  if (typeof ok !== 'boolean') return bad();
  const major = ownValue(v, 'major');
  return typeof major === 'number' && Number.isSafeInteger(major) && major >= 0 && major < 1000
    ? { ok, major }
    : { ok };
}

function picked(v: unknown): PickedFolder {
  return {
    path: text(ownValue(v, 'path'), WORKSPACE_LIMITS.pathChars),
    label: text(ownValue(v, 'label'), WORKSPACE_LIMITS.labelChars),
  };
}

function time(v: unknown): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : bad();
}

function saved(v: unknown): SavedFolder {
  const usable = ownValue(v, 'usable');
  if (typeof usable !== 'boolean') return bad();
  return {
    ...picked(v),
    lastUsed: time(ownValue(v, 'lastUsed')),
    createdAt: time(ownValue(v, 'createdAt')),
    usable,
  };
}

export function createTauriWorkspaceApi(invoke: Invoke): WorkspaceApi {
  async function call(cmd: string, args: unknown): Promise<unknown> {
    try {
      return await invoke(cmd, args);
    } catch (e) {
      throw new WorkspaceError(
        typeof e === 'string' && CODES.includes(e) ? (e as WorkspaceErrorCode) : 'io',
      );
    }
  }
  /** Rebuilds a reply; a reply that does not fit is `io`. */
  const shaped = <T>(build: () => T): T => {
    try {
      return build();
    } catch {
      throw new WorkspaceError('io');
    }
  };
  return {
    async nodeCheck() {
      const r = await call('node_check', {});
      return shaped(() => node(r));
    },
    async pick() {
      const r = await call('workspace_pick', {});
      return r === null ? null : shaped(() => picked(r));
    },
    async check(path) {
      const r = await call('workspace_check', { path });
      return shaped(() => {
        const g = ownValue(r, 'isGit');
        return typeof g === 'boolean' ? { isGit: g } : bad();
      });
    },
    async list() {
      const r = await call('workspace_list', {});
      return shaped(() => {
        if (!Array.isArray(r) || r.length > WORKSPACE_LIMITS.maxWorkspaces) return bad();
        return r.map(saved);
      });
    },
    async touch(path) {
      const r = await call('workspace_touch', { path });
      return shaped(() => saved(r));
    },
    async forget(path) {
      await call('workspace_forget', { path });
    },
  };
}
