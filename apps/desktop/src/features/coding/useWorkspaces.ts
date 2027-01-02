// SPDX-License-Identifier: Apache-2.0
//
// The logic of the coding screen's entry (Phase 4b T13, D5, D8, D9): Node.js first, then the folder.
//
//   checking -> node_missing            (Node.js is not there, is too old, or did not answer: nothing else is asked)
//   checking -> empty                   (no folder chosen yet; the folders used before are listed)
//   empty -> refused(reason)            (the shell said no to the folder, or the folder window failed)
//   empty -> non_git                    (the folder is fine but has no .git: the person reads a sentence and says yes)
//   empty | non_git -> ready            (the folder is checked and saved; `onOpen` is called ONCE with it)
//
// The page never names a folder: a path comes from the shell's own folder window (`pick`) or from the saved list
// the shell handed out (`list`), and is passed back byte for byte. A folder from the list is checked again by the
// shell before it opens (`touch` applies the folder rules again), so a folder that has been moved, deleted or made
// off limits since cannot be opened. A result that arrives after the screen went away, or after a newer action
// started, is dropped (the same idea as 4a's `visit` counter): it opens nothing.
import { useCallback, useEffect, useRef, useState } from 'react';
import { WorkspaceError, type SavedFolder, type WorkspaceApi } from './workspaceApi';
import { WORKSPACE_LIMITS } from '../../store/workspaceTypes';

export interface OpenedFolder {
  /** Exactly the text the shell stored as allowed. */
  path: string;
  label: string;
  isGit: boolean;
}

/** Why a folder was not opened: each has its own sentence. */
export type RefuseReason = 'protected' | 'missing' | 'unusable' | 'failed';

export type GateState =
  | { kind: 'checking' }
  | { kind: 'node_missing'; major?: number }
  | { kind: 'empty' }
  | { kind: 'refused'; reason: RefuseReason }
  | { kind: 'non_git'; folder: OpenedFolder }
  | { kind: 'ready'; folder: OpenedFolder };

export type Busy = 'node' | 'pick' | 'open' | 'forget' | null;

/** The shell reports a fixed code only, so the reason is as fine as the code. */
export function reasonOf(e: unknown): RefuseReason {
  const code = e instanceof WorkspaceError ? e.code : 'io';
  if (code === 'refused') return 'protected';
  if (code === 'not_found') return 'missing';
  if (code === 'invalid' || code === 'too_large') return 'unusable';
  return 'failed';
}

export interface Workspaces {
  state: GateState;
  /** The folders used before, at most 20, as the shell last listed them. */
  recent: SavedFolder[];
  busy: Busy;
  pick(): Promise<void>;
  openRecent(path: string): Promise<void>;
  forget(path: string): Promise<void>;
  /** From the not-Git page: yes, open it. */
  continueOpen(): Promise<void>;
  recheckNode(): Promise<void>;
}

export function useWorkspaces(
  api: WorkspaceApi,
  onOpen: (folder: OpenedFolder) => void,
): Workspaces {
  const [state, setState] = useState<GateState>({ kind: 'checking' });
  const [recent, setRecent] = useState<SavedFolder[]>([]);
  const [busy, setBusy] = useState<Busy>(null);
  const alive = useRef(true);
  const epoch = useRef(0);
  const locked = useRef(false);
  const open = useRef(onOpen);
  const stateRef = useRef(state);
  stateRef.current = state;
  const recentRef = useRef(recent);
  recentRef.current = recent;
  useEffect(() => {
    open.current = onOpen;
  });

  /** A check a step can ask after every await: is this still the newest action of a screen that is still here? */
  const begin = useCallback(() => {
    const mine = ++epoch.current;
    return () => alive.current && epoch.current === mine;
  }, []);

  const reload = useCallback(
    async (still: () => boolean) => {
      let rows: SavedFolder[] | null = null;
      try {
        rows = await api.list();
      } catch {
        rows = null;
      }
      if (still() && rows) setRecent(rows.slice(0, WORKSPACE_LIMITS.maxWorkspaces));
    },
    [api],
  );

  const run = useCallback(async (kind: Exclude<Busy, null>, fn: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(kind);
    try {
      await fn();
    } finally {
      locked.current = false;
      if (alive.current) setBusy(null);
    }
  }, []);

  const checkNode = useCallback(async () => {
    const still = begin();
    let node: { ok: boolean; major?: number };
    try {
      node = await api.nodeCheck();
    } catch {
      // no readable answer counts as "not available": nothing is started on a guess
      node = { ok: false };
    }
    if (!still()) return;
    if (!node.ok) {
      setState(
        node.major === undefined
          ? { kind: 'node_missing' }
          : { kind: 'node_missing', major: node.major },
      );
      return;
    }
    await reload(still);
    if (still()) setState({ kind: 'empty' });
  }, [api, begin, reload]);

  useEffect(() => {
    alive.current = true;
    void checkNode();
    return () => {
      alive.current = false;
    };
  }, [checkNode]);

  /** Saves the folder (the shell checks it again first) and hands it to the screen. Saving failing for a reason of the list (`io`) does not stop the opening. */
  const finish = useCallback(
    async (still: () => boolean, folder: OpenedFolder, saved: boolean) => {
      if (!saved) {
        try {
          await api.touch(folder.path);
        } catch (e) {
          if (!still()) return;
          if (!(e instanceof WorkspaceError) || e.code !== 'io') {
            await reload(still);
            if (still()) setState({ kind: 'refused', reason: reasonOf(e) });
            return;
          }
        }
        if (!still()) return;
      }
      setState({ kind: 'ready', folder });
      open.current(folder);
    },
    [api, reload],
  );

  const admit = useCallback(
    async (still: () => boolean, path: string, label: string, touchFirst: boolean) => {
      if (touchFirst) {
        try {
          await api.touch(path);
        } catch (e) {
          if (!still()) return;
          if (!(e instanceof WorkspaceError) || e.code !== 'io') {
            await reload(still);
            if (still()) setState({ kind: 'refused', reason: reasonOf(e) });
            return;
          }
        }
        if (!still()) return;
      }
      let isGit: boolean;
      try {
        isGit = (await api.check(path)).isGit;
      } catch (e) {
        if (!still()) return;
        await reload(still);
        if (still()) setState({ kind: 'refused', reason: reasonOf(e) });
        return;
      }
      if (!still()) return;
      const folder: OpenedFolder = { path, label, isGit };
      if (isGit) await finish(still, folder, touchFirst);
      else setState({ kind: 'non_git', folder });
    },
    [api, finish, reload],
  );

  const pick = useCallback(
    () =>
      run('pick', async () => {
        const still = begin();
        let picked;
        try {
          picked = await api.pick();
        } catch (e) {
          if (still()) setState({ kind: 'refused', reason: reasonOf(e) });
          return;
        }
        if (!still() || picked === null) return;
        await admit(still, picked.path, picked.label, false);
      }),
    [admit, api, begin, run],
  );

  const openRecent = useCallback(
    (path: string) =>
      run('open', async () => {
        // only a folder the shell listed as usable; the path is the listed one, never anything typed
        const row = recentRef.current.find((r) => r.path === path && r.usable);
        if (!row) return;
        await admit(begin(), row.path, row.label, true);
      }),
    [admit, begin, run],
  );

  const continueOpen = useCallback(
    () =>
      run('open', async () => {
        const s = stateRef.current;
        if (s.kind !== 'non_git') return;
        await finish(begin(), s.folder, false);
      }),
    [begin, finish, run],
  );

  const forget = useCallback(
    (path: string) =>
      run('forget', async () => {
        const still = begin();
        try {
          await api.forget(path);
        } catch {
          // the list is read again below either way, and shows what is really saved
        }
        await reload(still);
      }),
    [api, begin, reload, run],
  );

  const recheckNode = useCallback(() => run('node', checkNode), [checkNode, run]);

  return { state, recent, busy, pick, openRecent, forget, continueOpen, recheckNode };
}
