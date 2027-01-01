// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useConnection } from '../../app/connection/useConnectionState';
import {
  applyFilters,
  countsByOutcome,
  LOG_MAX,
  LOG_PAGE,
  LOG_SERVER_MAX,
  mergeAll,
  type LogFilters,
} from './logFilters';

type RequestLog = Schemas['RequestLog'];

/**
 * Not under `qk.logs`: every `request.completed` invalidates that prefix, which would
 * re-read up to a thousand rows per burst and shuffle the list under a reader. This list
 * takes live rows from the event stream itself; a resync (reconnect, rotated token)
 * invalidates every query, this one included, so missed events are read again.
 */
export const logListKey = (route: string, errors: boolean, limit: number) =>
  ['logview', 'list', route, errors, limit] as const;
export const logOneKey = (id: string) => ['logview', 'one', id] as const;

interface Ring {
  live: RequestLog[];
  pending: RequestLog[];
  /** Some live row was let go because the ring was full. */
  liveDropped: boolean;
  /** How many held rows were let go (the count of "new" is then a lower bound). */
  pendingDropped: number;
}
type RingAction = { type: 'add' | 'hold'; logs: RequestLog[] } | { type: 'release' };

const cut = (rows: RequestLog[]) => (rows.length > LOG_MAX ? rows.slice(0, LOG_MAX) : rows);

/** Pure. Both lists are rings of LOG_MAX rows; a burst is one step, not one per event. */
export function ringReducer(s: Ring, a: RingAction): Ring {
  switch (a.type) {
    case 'add': {
      const all = mergeAll(s.live, a.logs, Infinity);
      return { ...s, live: cut(all), liveDropped: s.liveDropped || all.length > LOG_MAX };
    }
    case 'hold': {
      const all = mergeAll(s.pending, a.logs, Infinity);
      return {
        ...s,
        pending: cut(all),
        pendingDropped: s.pendingDropped + Math.max(0, all.length - LOG_MAX),
      };
    }
    case 'release': {
      if (s.pending.length === 0) return s;
      const all = mergeAll(s.live, s.pending, Infinity);
      return {
        live: cut(all),
        pending: [],
        liveDropped: s.liveDropped || s.pendingDropped > 0 || all.length > LOG_MAX,
        pendingDropped: 0,
      };
    }
  }
}

const startRing: Ring = { live: [], pending: [], liveDropped: false, pendingDropped: 0 };

/**
 * The request log: the relay's newest rows (route and failed-only are asked of the relay,
 * the text search is applied here) plus every `request.completed` event as it arrives.
 *
 * While `hold` is true (the user is reading, or paused) new events wait in `pending` instead
 * of being put on top, so the list never moves under them. Both lists are rings of at most
 * LOG_MAX rows: a long tail never grows without bound. Events are queued and taken in once
 * per animation frame, so a burst costs one pass, not one per event.
 */
export function useLogs(filters: LogFilters, hold: boolean) {
  const { client, subscribe } = useConnection();
  // The page size belongs to one route/errors choice: a new choice starts from one page.
  const filterKey = `${filters.route}\0${filters.errors}`;
  const [paged, setPaged] = useState({ filterKey, limit: LOG_PAGE, auto: false });
  const sameKey = paged.filterKey === filterKey;
  const pageLimit = sameKey ? paged.limit : LOG_PAGE;
  // Outcome, target and search are applied here, to the rows that were read: the relay has no such
  // filter (only route and failed-only). So while one is on and it leaves less than a page,
  // the rows it cannot see are older ones: read as many as the relay gives at once (`auto`).
  const clientFiltered =
    filters.outcome !== 'all' || filters.target !== '' || filters.query.trim() !== '';
  const auto = sameKey && paged.auto;
  const limit = auto && clientFiltered ? LOG_SERVER_MAX : pageLimit;
  const query = useQuery({
    queryKey: logListKey(filters.route, filters.errors, limit),
    queryFn: ({ signal }) =>
      client
        ? client.listLogs({
            limit,
            signal,
            ...(filters.route ? { route: filters.route } : {}),
            ...(filters.errors ? { errors: true } : {}),
          })
        : Promise.reject(new Error('offline')),
    enabled: client !== null,
    // Keep the rows on screen while a bigger page of the SAME filter is read; never show
    // another filter's rows as if they matched.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[2] === filters.route && prevQuery.queryKey[3] === filters.errors
        ? prev
        : undefined,
  });

  const [{ live, pending, liveDropped, pendingDropped }, dispatch] = useReducer(
    ringReducer,
    startRing,
  );
  const holdRef = useRef(hold);
  holdRef.current = hold;

  const queue = useRef<RequestLog[]>([]);
  const frame = useRef<number | null>(null);
  const flush = useCallback(() => {
    if (frame.current !== null) {
      cancelAnimationFrame(frame.current);
      frame.current = null;
    }
    const logs = queue.current;
    if (logs.length === 0) return;
    queue.current = [];
    dispatch({ type: holdRef.current ? 'hold' : 'add', logs });
  }, []);

  useEffect(() => {
    const off = subscribe({
      onEvent(e) {
        if (e.type !== 'request.completed') return;
        queue.current.push(e.data);
        if (queue.current.length >= LOG_MAX) flush();
        else frame.current ??= requestAnimationFrame(flush);
      },
    });
    return () => {
      off();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      queue.current = [];
    };
  }, [subscribe, flush]);

  const release = useCallback(() => {
    flush();
    dispatch({ type: 'release' });
  }, [flush]);
  // Holding ends (back at the top, resumed, focus left the list): catch up.
  useEffect(() => {
    if (!hold) release();
  }, [hold, release]);

  const base = query.data?.requests;
  // The rows of the limit that was asked for (not the earlier, smaller read kept on screen).
  const current = query.data !== undefined && !query.isPlaceholderData;
  const all = useMemo(() => mergeAll(base ?? [], live, Infinity), [base, live]);
  const merged = useMemo(() => cut(all), [all]);
  const rows = useMemo(() => applyFilters(merged, filters), [merged, filters]);
  // How many of each outcome the other filters leave: what each outcome choice would show.
  const counts = useMemo(
    () => countsByOutcome(applyFilters(merged, { ...filters, outcome: 'all' })),
    [merged, filters],
  );
  const more = (base?.length ?? 0) >= limit && limit < LOG_SERVER_MAX;
  const deepen = clientFiltered && !auto && current && more && rows.length < LOG_PAGE;
  useEffect(() => {
    if (deepen) setPaged({ filterKey, limit: pageLimit, auto: true });
  }, [deepen, filterKey, pageLimit]);
  const autoOn = paged.auto;
  useEffect(() => {
    if (!clientFiltered && autoOn) setPaged((p) => ({ ...p, auto: false }));
  }, [clientFiltered, autoOn]);
  const pendingCount = useMemo(() => {
    const have = new Set<string>();
    for (const m of merged) have.add(m.id);
    const fresh = pending.filter((p) => !have.has(p.id));
    return applyFilters(fresh, filters).length + pendingDropped;
  }, [pending, pendingDropped, merged, filters]);

  return {
    query,
    rows,
    /** Every row held, before the filters: where the route choices come from. */
    held: merged,
    /** Per outcome, the rows that pass every filter but the outcome. */
    counts,
    pendingCount,
    /** Rows were let go while held, so `pendingCount` is at least that many. */
    pendingMore: pendingDropped > 0,
    release,
    /** The held rows reached the ring's size, so older ones were let go. */
    capped: liveDropped || all.length > LOG_MAX,
    canLoadMore: more,
    atServerLimit: (base?.length ?? 0) >= LOG_SERVER_MAX,
    /** Older rows are being read for a filter the relay cannot apply: "no match" is not known yet. */
    reading: clientFiltered && (deepen || (auto && query.isPlaceholderData)),
    /** The relay returned fewer rows than asked: the log holds no more for this route and choice. */
    exhausted: current && (base?.length ?? 0) < limit,
    loadMore: () =>
      setPaged({
        filterKey,
        limit: Math.min(pageLimit + LOG_PAGE * 2, LOG_SERVER_MAX),
        auto: auto,
      }),
  };
}
