// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import type { TickKind } from '@frapto/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useConnection } from '../../app/connection/useConnectionState';
import { qk } from '../../app/queries/keys';

type RequestLog = Schemas['RequestLog'];

/** The most ticks the strip ever holds; older requests are dropped, never scrolled to. */
export const TICK_CAP = 120;

/** failed: status >= 400. fallback: served, but only after more than one attempt. */
export function tickKind(r: RequestLog): TickKind {
  if (r.status >= 400) return 'failed';
  return r.attempts.length > 1 ? 'fallback' : 'ok';
}

const time = (r: RequestLog): number => {
  const n = Date.parse(r.received_at);
  return Number.isNaN(n) ? 0 : n;
};

/**
 * Adds one request to a newest-first list. A request already in the list stays
 * where it is (an event can arrive again after a reconnect); the list is cut at
 * TICK_CAP. The input is not changed.
 */
export function mergeRecent(prev: RequestLog[], incoming: RequestLog): RequestLog[] {
  if (prev.some((r) => r.id === incoming.id)) return prev.slice(0, TICK_CAP);
  const at = prev.findIndex((r) => time(r) <= time(incoming));
  const next =
    at === -1 ? [...prev, incoming] : [...prev.slice(0, at), incoming, ...prev.slice(at)];
  return next.slice(0, TICK_CAP);
}

/**
 * The recent requests, newest first: the server's last TICK_CAP, plus every
 * `request.completed` event as it arrives (the event carries the whole log
 * entry, so no refetch is needed to draw the tick).
 */
export function useRecentRequests() {
  const { client, subscribe } = useConnection();
  const query = useQuery({
    queryKey: qk.logsRecent(TICK_CAP),
    queryFn: ({ signal }) =>
      client ? client.listLogs({ limit: TICK_CAP, signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
  });
  const [live, setLive] = useState<RequestLog[]>([]);
  useEffect(
    () =>
      subscribe({
        onEvent(e) {
          if (e.type === 'request.completed') setLive((prev) => mergeRecent(prev, e.data));
        },
      }),
    [subscribe],
  );
  const requests = useMemo(() => {
    let acc: RequestLog[] = [];
    for (const r of query.data?.requests ?? []) acc = mergeRecent(acc, r);
    for (const r of live) acc = mergeRecent(acc, r);
    return acc;
  }, [query.data, live]);
  return { requests, query };
}
