// SPDX-License-Identifier: Apache-2.0
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnection } from '../connection/useConnectionState';
import { invalidationsFor } from './invalidate';

const ANNOUNCE_EVERY_MS = 1000;

/**
 * Turns relay events into cache invalidations (coalesced, so a burst of
 * requests refetches once) and into one polite live-region summary, at most
 * once a second. A resync (reconnect, slow consumer, rotated token) means
 * events were missed, so everything is refetched.
 */
export function EventsProvider({
  children,
  flushMs = 150,
}: {
  children: ReactNode;
  flushMs?: number;
}) {
  const { subscribe } = useConnection();
  const qc = useQueryClient();
  const { t } = useTranslation();
  const [message, setMessage] = useState('');
  const requests = useRef(0);
  const pending = useRef(new Map<string, QueryKey>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const flush = () => {
      timer.current = undefined;
      const keys = [...pending.current.values()];
      pending.current.clear();
      for (const queryKey of keys) void qc.invalidateQueries({ queryKey });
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
  }, [subscribe, qc, flushMs]);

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
        {message}
      </div>
    </>
  );
}
