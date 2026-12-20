// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, type Schemas } from '@frapto/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { useConnection } from '../../app/connection/useConnectionState';
import { qk } from '../../app/queries/keys';
import { reorder, targetsEqual } from './reorder';
import { problemsByTarget, rebaseDraft, saveRoute, type SaveOutcome } from './saveRoute';
import { useRouteList } from './useRoutes';

type Route = Schemas['Route'];
type Target = Schemas['Target'];
type RouteList = Schemas['RouteList'];

export type EditorState = {
  base: Route;
  baseEtag: string;
  draft: Target[];
  dirty: boolean;
  status: 'idle' | 'saving' | 'conflict' | 'error';
};

/** What the server holds now, set aside until the user decides. `theirs` is null when the route is gone. */
export interface Conflict {
  theirs: Route | null;
  etag: string | null;
}

interface Internal {
  name: string;
  /** The version the draft was started from. Present while there are edits. */
  pin: { route: Route; etag: string } | null;
  edits: Target[] | null;
  status: EditorState['status'];
  conflict: Conflict | null;
  problems: { byIndex: Map<number, string[]>; general: string[] };
  error: AdminApiError | null;
  unknownOutcome: boolean;
}

const noProblems = () => ({ byIndex: new Map<number, string[]>(), general: [] as string[] });
const fresh = (name: string): Internal => ({
  name,
  pin: null,
  edits: null,
  status: 'idle',
  conflict: null,
  problems: noProblems(),
  error: null,
  unknownOutcome: false,
});

/**
 * Edits one route's target order. The draft starts from the version read, and
 * that version stays pinned (with its ETag) while there are edits: a refresh
 * from the server never moves the ground under the draft, so a write made on
 * a stale screen is refused (412) and handed to the user, never overwritten.
 */
export function useRouteEditor(name: string) {
  const { client } = useConnection();
  const qc = useQueryClient();
  const list = useRouteList();
  const [st, setSt] = useState<Internal>(() => fresh(name));
  const cur = st.name === name ? st : fresh(name);
  const patch = useCallback(
    (p: Partial<Internal>) =>
      setSt((prev) => ({ ...(prev.name === name ? prev : fresh(name)), ...p })),
    [name],
  );

  const liveIndex = list.data?.routes.findIndex((r) => r.name === name) ?? -1;
  const live = liveIndex >= 0 ? list.data?.routes[liveIndex] : undefined;
  const base: { route: Route; etag: string } = cur.pin ?? {
    route: live ?? { name, targets: [] },
    etag: list.data?.etag ?? '',
  };
  const draft = cur.edits ?? base.route.targets;
  const dirty = cur.edits !== null && !targetsEqual(cur.edits, base.route.targets);

  // The latest values for async code, so a click never acts on a stale closure.
  const latest = useRef({ cur, base, draft, dirty, liveIndex });
  latest.current = { cur, base, draft, dirty, liveIndex };
  const inflight = useRef<Promise<'saved' | 'conflict' | 'error'> | null>(null);

  const edit = (fn: (t: Target[]) => Target[]) => {
    const { cur: c, base: b, draft: d } = latest.current;
    if (c.status === 'saving') return;
    const next = fn(d);
    const back = targetsEqual(next, b.route.targets);
    patch({
      pin: back ? null : (c.pin ?? b),
      edits: back ? null : next,
      status: 'idle',
      problems: noProblems(),
      error: null,
      unknownOutcome: false,
      conflict: null,
    });
  };

  const applyServer = useCallback(
    (route: Route, etag: string) => {
      qc.setQueryData<RouteList>(qk.routes, (old) =>
        old ? { routes: old.routes.map((r) => (r.name === name ? route : r)), etag } : old,
      );
      void qc.invalidateQueries({ queryKey: qk.routes });
      void qc.invalidateQueries({ queryKey: qk.health });
      void qc.invalidateQueries({ queryKey: qk.config });
      patch({
        pin: null,
        edits: null,
        status: 'idle',
        conflict: null,
        problems: noProblems(),
        error: null,
        unknownOutcome: false,
      });
    },
    [qc, name, patch],
  );

  /** Reads the route as the server holds it now; null when it is gone. */
  const fetchLatest = useCallback(async (): Promise<{ route: Route; etag: string } | null> => {
    if (!client) throw new Error('offline');
    try {
      const r = await client.getRoute(name);
      return { route: r.route, etag: r.etag };
    } catch (e) {
      if (e instanceof AdminApiError && e.status === 404) return null;
      throw e;
    }
  }, [client, name]);

  const toConflict = useCallback(async (): Promise<'conflict' | 'error'> => {
    void qc.invalidateQueries({ queryKey: qk.routes });
    try {
      const l = await fetchLatest();
      patch({
        status: 'conflict',
        conflict: l ? { theirs: l.route, etag: l.etag } : { theirs: null, etag: null },
      });
      return 'conflict';
    } catch (e) {
      // The server did refuse; only the look at its version failed. Say so, keep the draft.
      patch({
        status: 'error',
        error: e instanceof AdminApiError ? e : null,
        unknownOutcome: true,
      });
      return 'error';
    }
  }, [qc, fetchLatest, patch]);

  const settle = useCallback(
    async (o: SaveOutcome, sent: Target[]): Promise<'saved' | 'conflict' | 'error'> => {
      switch (o.kind) {
        case 'saved':
          applyServer(o.route, o.etag);
          return 'saved';
        case 'conflict':
          return toConflict();
        case 'invalid':
          patch({
            status: 'error',
            problems: problemsByTarget(o.problems, latest.current.liveIndex),
            error: o.error,
          });
          return 'error';
        case 'error':
          patch({ status: 'error', error: o.error });
          return 'error';
        case 'unknown': {
          // The answer was lost. The write may have landed: look before saying anything.
          try {
            const l = await fetchLatest();
            if (l && targetsEqual(l.route.targets, sent)) {
              applyServer(l.route, l.etag);
              return 'saved';
            }
            if (l && l.etag !== latest.current.base.etag) return toConflict();
          } catch {
            // Could not look either; fall through to "unknown".
          }
          patch({ status: 'error', unknownOutcome: true });
          return 'error';
        }
      }
    },
    [applyServer, toConflict, fetchLatest, patch],
  );

  const save = useCallback((): Promise<'saved' | 'conflict' | 'error'> => {
    if (inflight.current) return inflight.current;
    const { base: b, draft: d, dirty: isDirty } = latest.current;
    if (!isDirty) return Promise.resolve('saved');
    if (!client) return Promise.resolve('error');
    patch({ status: 'saving', problems: noProblems(), error: null, unknownOutcome: false });
    const run = (async () => {
      const o = await saveRoute(client, name, { ...b.route, targets: d }, b.etag);
      return settle(o, d);
    })().finally(() => {
      inflight.current = null;
    });
    inflight.current = run;
    return run;
  }, [client, name, patch, settle]);

  const resolveKeepMine = useCallback(async (): Promise<void> => {
    if (inflight.current) {
      await inflight.current;
      return;
    }
    const { base: b, draft: d } = latest.current;
    if (!client) return;
    patch({ status: 'saving' });
    const run = (async () => {
      let l: { route: Route; etag: string } | null;
      try {
        l = await fetchLatest();
      } catch (e) {
        patch({
          status: 'error',
          error: e instanceof AdminApiError ? e : null,
          unknownOutcome: true,
        });
        return 'error' as const;
      }
      if (!l) {
        patch({ status: 'conflict', conflict: { theirs: null, etag: null } });
        return 'conflict' as const;
      }
      // Mine: the order and the set of targets. The rest comes from what the server holds now.
      const targets = rebaseDraft(d, b.route.targets, l.route.targets);
      const o = await saveRoute(client, name, { ...l.route, targets }, l.etag);
      return settle(o, targets);
    })().finally(() => {
      inflight.current = null;
    });
    inflight.current = run;
    await run;
  }, [client, name, patch, fetchLatest, settle]);

  const resolveTakeTheirs = useCallback((): void => {
    const c = latest.current.cur.conflict;
    if (c?.theirs && c.etag) {
      const { theirs, etag } = c;
      qc.setQueryData<RouteList>(qk.routes, (old) =>
        old ? { routes: old.routes.map((r) => (r.name === name ? theirs : r)), etag } : old,
      );
    }
    void qc.invalidateQueries({ queryKey: qk.routes });
    void qc.invalidateQueries({ queryKey: qk.config });
    patch({
      pin: null,
      edits: null,
      status: 'idle',
      conflict: null,
      problems: noProblems(),
      error: null,
      unknownOutcome: false,
    });
  }, [qc, name, patch]);

  const state: EditorState = {
    base: base.route,
    baseEtag: base.etag,
    draft,
    dirty,
    status: cur.status,
  };
  return {
    state,
    move: (from: number, to: number) => edit((t) => reorder(t, from, to)),
    add: (t: Target) => edit((d) => [...d, t]),
    remove: (index: number) => edit((d) => d.filter((_t, i) => i !== index)),
    discard: () =>
      patch({
        pin: null,
        edits: null,
        status: 'idle',
        conflict: null,
        problems: noProblems(),
        error: null,
        unknownOutcome: false,
      }),
    save,
    resolveKeepMine,
    resolveTakeTheirs,
    conflict: cur.conflict,
    problems: cur.problems,
    error: cur.error,
    /** The write may or may not have happened and could not be checked. */
    unknownOutcome: cur.unknownOutcome,
    exists: live !== undefined,
    loading: list.isPending,
  };
}
