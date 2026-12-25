// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useConnection } from '../../app/connection/useConnectionState';
import {
  applyFilters,
  LOG_MAX,
  LOG_PAGE,
  LOG_SERVER_MAX,
  mergeAll,
  mergeLogs,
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
}
type RingAction = { type: 'add' | 'hold'; log: RequestLog } | { type: 'release' };

/** Pure. Both lists are rings: mergeLogs cuts them at LOG_MAX. */
export function ringReducer(s: Ring, a: RingAction): Ring {
  switch (a.type) {
    case 'add':
      return { ...s, live: mergeLogs(s.live, a.log) };
    case 'hold':
      return { ...s, pending: mergeLogs(s.pending, a.log) };
    case 'release':
      return s.pending.length === 0 ? s : { live: mergeAll(s.live, s.pending), pending: [] };
  }
}

/**
 * The request log: the relay's newest rows (route and failed-only are asked of the relay,
 * the text search is applied here) plus every `request.completed` event as it arrives.
 *
 * While `hold` is true (the user is reading, or paused) new events wait in `pending` instead
 * of being put on top, so the list never moves under them. Both lists are rings of at most
 * LOG_MAX rows: a long tail never grows without bound.
 */
export function useLogs(filters: LogFilters, hold: boolean) {
  const { client, subscribe } = useConnection();
  const [limit, setLimit] = useState(LOG_PAGE);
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
    placeholderData: (prev) => prev, // keep the rows on screen while a bigger page is read
  });

  const [{ live, pending }, dispatch] = useReducer(ringReducer, { live: [], pending: [] });
  const holdRef = useRef(hold);
  holdRef.current = hold;

  useEffect(
    () =>
      subscribe({
        onEvent(e) {
          if (e.type === 'request.completed') {
            dispatch({ type: holdRef.current ? 'hold' : 'add', log: e.data });
          }
        },
      }),
    [subscribe],
  );

  const release = useCallback(() => dispatch({ type: 'release' }), []);
  // Holding ends (back at the top, resumed, focus left the list): catch up.
  useEffect(() => {
    if (!hold) release();
  }, [hold, release]);

  const base = query.data?.requests;
  const merged = useMemo(() => mergeAll(base ?? [], live), [base, live]);
  const rows = useMemo(() => applyFilters(merged, filters), [merged, filters]);
  const pendingCount = useMemo(
    () =>
      applyFilters(
        pending.filter((p) => !merged.some((m) => m.id === p.id)),
        filters,
      ).length,
    [pending, merged, filters],
  );

  return {
    query,
    rows,
    /** Every row held, before the filters: where the route choices come from. */
    held: merged,
    pendingCount,
    release,
    /** The held rows reached the ring's size, so older ones were let go. */
    capped: merged.length >= LOG_MAX,
    canLoadMore: (base?.length ?? 0) >= limit && limit < LOG_SERVER_MAX,
    atServerLimit: (base?.length ?? 0) >= LOG_SERVER_MAX,
    loadMore: () => setLimit((l) => Math.min(l + LOG_PAGE * 2, LOG_SERVER_MAX)),
  };
}
