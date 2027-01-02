// SPDX-License-Identifier: Apache-2.0
// A workspace API the test holds by hand (also the specimen page's): every call is logged, every answer is
// chosen by the caller, nothing runs behind it.
import {
  WorkspaceError,
  type NodeStatus,
  type PickedFolder,
  type SavedFolder,
  type WorkspaceApi,
} from './workspaceApi';

export interface FakeWorkspaceApi extends WorkspaceApi {
  /** `name` or `name:argument`, in call order. */
  readonly calls: string[];
  /** What `list()` answers now; `forget` and `touch` change it, as the real store does. */
  saved: SavedFolder[];
}

export const folder = (path: string, over: Partial<SavedFolder> = {}): SavedFolder => ({
  path,
  label: path.split(/[\\/]/).filter(Boolean).at(-1) ?? path,
  lastUsed: 1,
  createdAt: 1,
  usable: true,
  ...over,
});

export interface FakeScript {
  node?: NodeStatus | WorkspaceError;
  /** Answers of successive `pick()` calls; the last one repeats. */
  picks?: (PickedFolder | null | WorkspaceError)[];
  isGit?: boolean | ((path: string) => boolean | WorkspaceError);
  saved?: SavedFolder[];
  touch?: (path: string) => WorkspaceError | undefined;
  check?: (path: string) => WorkspaceError | undefined;
  /** Waits before answering `pick()` (a person is still choosing). */
  pickGate?: Promise<void>;
  /** Waits before answering `nodeCheck()`. */
  nodeGate?: Promise<void>;
  listFails?: boolean;
}

export function fakeWorkspaceApi(s: FakeScript = {}): FakeWorkspaceApi {
  const calls: string[] = [];
  let picked = 0;
  const api: FakeWorkspaceApi = {
    calls,
    saved: [...(s.saved ?? [])],
    nodeCheck: async () => {
      calls.push('nodeCheck');
      if (s.nodeGate) await s.nodeGate;
      const n = s.node ?? { ok: true, major: 22 };
      if (n instanceof WorkspaceError) throw n;
      return n;
    },
    pick: async () => {
      calls.push('pick');
      if (s.pickGate) await s.pickGate;
      const list = s.picks ?? [null];
      const one = list[Math.min(picked++, list.length - 1)]!;
      if (one instanceof WorkspaceError) throw one;
      return one;
    },
    check: async (path) => {
      calls.push(`check:${path}`);
      const e = s.check?.(path);
      if (e) throw e;
      const g = typeof s.isGit === 'function' ? s.isGit(path) : (s.isGit ?? true);
      if (g instanceof WorkspaceError) throw g;
      return { isGit: g };
    },
    list: async () => {
      calls.push('list');
      if (s.listFails) throw new WorkspaceError('io');
      return api.saved.map((x) => ({ ...x }));
    },
    touch: async (path) => {
      calls.push(`touch:${path}`);
      const e = s.touch?.(path);
      if (e) throw e;
      const w = api.saved.find((x) => x.path === path) ?? folder(path);
      if (!api.saved.includes(w)) api.saved.unshift(w);
      return { ...w };
    },
    forget: async (path) => {
      calls.push(`forget:${path}`);
      api.saved = api.saved.filter((x) => x.path !== path);
    },
  };
  return api;
}
