// SPDX-License-Identifier: Apache-2.0
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnection } from '../connection/useConnectionState';
import { qk } from '../queries/keys';
import { useDedupedLive } from '../live/announcer';
import { invalidationsFor } from './invalidate';

const ANNOUNCE_EVERY_MS = 1000;
/** Busy relays finish many requests a second; these two lists are re-read at most this often. */
const THROTTLE_MS = 1000;
const THROTTLED = new Set([JSON.stringify(qk.logs), JSON.stringify(qk.health)]);

/**
 * Turns relay events into cache invalidations (coalesced, so a burst of
 * requests refetches once, and the busy lists, health and logs, at most once a
 * `throttleMs` with the last event always read after the wait) and into one polite live-region summary, at most
 * once a second. A resync (reconnect, slow consumer, rotated token) means
 * events were missed, so everything is refetched.
 */
export function EventsProvider({
  children,
  flushMs = 150,
  throttleMs = THROTTLE_MS,
}: {
  children: ReactNode;
  flushMs?: number;
  throttleMs?: number;
}) {
  const { subscribe } = useConnection();
  const qc = useQueryClient();
  const { t } = useTranslation();
  const [message, setMessage] = useState('');
  const spoken = useDedupedLive(message);
  const requests = useRef(0);
  const pending = useRef(new Map<string, QueryKey>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const lastRead = new Map<string, number>();
    const flush = () => {
      timer.current = undefined;
      const now = Date.now();
      let wait = Infinity;
      for (const [id, queryKey] of [...pending.current]) {
        const due = THROTTLED.has(id) ? (lastRead.get(id) ?? -Infinity) + throttleMs : now;
        if (due > now) {
          wait = Math.min(wait, due - now);
          continue; // stays pending: read once the wait is over
        }
        pending.current.delete(id);
        lastRead.set(id, now);
        void qc.invalidateQueries({ queryKey });
      }
      if (pending.current.size > 0) timer.current = setTimeout(flush, Math.max(wait, 1));
    };
    const off = subscribe({
      onEvent(e) {
        for (const key of invalidationsFor(e)) pending.current.set(JSON.stringify(key), key);
        if (e.type === 'request.completed') requests.current++;
        if (pending.current.size > 0) timer.current ??= setTimeout(flush, flushMs);
      },
      onResync() {
        pending.current.clear();
        void qc.invalidateQueries();
      },
    });
    return () => {
      off();
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [subscribe, qc, flushMs, throttleMs]);

  useEffect(() => {
    const id = setInterval(() => {
      const n = requests.current;
      requests.current = 0;
      setMessage(n > 0 ? t('shell.liveRequests', { count: n }) : '');
    }, ANNOUNCE_EVERY_MS);
    return () => clearInterval(id);
  }, [t]);

  return (
    <>
      {children}
      <div className="fr-sr" role="status" aria-live="polite" aria-atomic="true">
        {spoken}
      </div>
    </>
  );
}
