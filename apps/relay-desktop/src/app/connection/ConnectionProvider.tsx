// SPDX-License-Identifier: Apache-2.0
import { createRedactor, type Redactor } from '@frapto/agent-core/browser';
import {
  AdminApiError,
  createAdminClient,
  NetworkError,
  openEventStream,
  type AdminClient,
  type ConnectionSource,
  type EventStream,
} from '@frapto/api-client';
import { useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { isManualSource, manualSource } from './manualSource';
import { connectionReducer, initialConnState } from './state';
import { isTauri, tauriSource } from './tauriSource';
import {
  ConnectionContext,
  type AssistantSession,
  type BusListener,
  type ConnectionApi,
} from './useConnectionState';

/** One model call may take far longer than a read of the config. */
const CHAT_TIMEOUT_MS = 120_000;

export interface ConnectionProviderProps {
  /** Tests inject one. Otherwise: Tauri when present, else the manual form. */
  source?: ConnectionSource;
  fetch?: typeof fetch;
  openStream?: typeof openEventStream;
  children: ReactNode;
}

/**
 * Owns the connection: finds the relay, checks the token with one REST call,
 * then keeps one event stream open and folds its status into ConnState.
 */
export function ConnectionProvider(p: ConnectionProviderProps) {
  const source = useMemo(
    () => p.source ?? (isTauri() ? tauriSource() : manualSource()),
    [p.source],
  );
  const qc = useQueryClient();
  const openStream = p.openStream ?? openEventStream;
  const fetchImpl = p.fetch;
  const [state, dispatch] = useReducer(connectionReducer, initialConnState);
  const [client, setClient] = useState<AdminClient | null>(null);
  const [epoch, setEpoch] = useState(0);
  const [streamEpoch, setStreamEpoch] = useState(0);
  // Bumped when the relay hands out another token: the assistant's conversation was made with the old one.
  const [rotation, setRotation] = useState(0);
  const streamRef = useRef<EventStream | null>(null);
  // Retries in a row where re-reading the source found no relay at all.
  const missedReads = useRef(0);
  // Bumped whenever the connection is (re)made or given up; a retry that settles after
  // that belongs to an older connection and must not touch this one.
  const generation = useRef(0);
  const retrying = useRef(false);
  const listeners = useRef(new Set<BusListener>());

  useEffect(() => {
    let cancelled = false;
    generation.current += 1;
    missedReads.current = 0;
    retrying.current = false;
    setClient(null);
    dispatch({ type: 'discovering' });
    const c = createAdminClient(source, fetchImpl ? { fetch: fetchImpl } : {});
    void (async () => {
      try {
        await source.get();
      } catch {
        if (!cancelled) dispatch({ type: 'missing' });
        return;
      }
      try {
        await c.health();
      } catch (e) {
        if (cancelled) return;
        // Only "nothing answered" means missing; any answer proves a relay is there.
        if (e instanceof AdminApiError && (e.status === 401 || e.status === 403)) {
          dispatch({ type: 'auth_failed' });
          return;
        }
        if (!(e instanceof AdminApiError)) {
          // A refused origin looks the same as "nothing there" to the page. An opaque no-cors
          // request (no headers, so no token) resolves when something answered at that address
          // and rejects when nothing listens. The relay URL is already in connect-src.
          let answered = false;
          try {
            const info = await source.get();
            await (fetchImpl ?? fetch)(`${info.baseUrl}/admin/v1/health`, { mode: 'no-cors' });
            answered = true;
          } catch {
            /* nothing answered */
          }
          if (cancelled) return;
          dispatch(answered ? { type: 'missing', reason: 'origin' } : { type: 'missing' });
          return;
        }
      }
      try {
        const info = await source.get();
        if (cancelled) return;
        setClient(c);
        dispatch({ type: 'online', info });
      } catch {
        if (!cancelled) dispatch({ type: 'missing' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, epoch]);

  useEffect(() => {
    if (!client) return;
    const stream = openStream(
      source,
      {
        onEvent: (e) => listeners.current.forEach((l) => l.onEvent?.(e)),
        onStatus: (status) => {
          if (status.state === 'open') missedReads.current = 0; // any good sign breaks the run
          dispatch({ type: 'stream', status, now: Date.now() });
        },
        onResync: (r) => listeners.current.forEach((l) => l.onResync?.(r)),
      },
      fetchImpl ? { fetch: fetchImpl } : {},
    );
    streamRef.current = stream;
    return () => {
      stream.close();
      streamRef.current = null;
    };
  }, [client, source, streamEpoch]);

  const retry = useCallback(() => {
    if (state.kind === 'online' || state.kind === 'lost') {
      // Re-read the connection first: the relay may have restarted on another port or
      // with a new token. Then reopen the stream against whatever the source says now.
      // The data on screen stays (marked stale) until the new stream reports `open`.
      if (retrying.current) return; // one read at a time: a second click is not a second miss
      retrying.current = true;
      const mine = generation.current;
      const settle = (): boolean => {
        if (mine !== generation.current) return false; // another connection owns the state now
        retrying.current = false;
        return true;
      };
      void source.refresh().then(
        (info) => {
          if (!settle()) return;
          missedReads.current = 0;
          dispatch({ type: 'refreshed', info });
          setRotation((n) => n + 1);
          setStreamEpoch((n) => n + 1);
        },
        () => {
          if (!settle()) return;
          // Two retries in a row that find no relay: stop showing a picture that cannot
          // come back, and go to the gate (which closes the stream with the client).
          missedReads.current += 1;
          if (missedReads.current >= 2) {
            missedReads.current = 0;
            generation.current += 1;
            setClient(null);
            dispatch({ type: 'missing' });
          } else setStreamEpoch((n) => n + 1);
        },
      );
      return;
    }
    if (state.kind === 'discovering') return;
    void source
      .refresh()
      .catch(() => undefined)
      .then(() => setEpoch((n) => n + 1));
  }, [state.kind, source]);

  const connectManually = useCallback<ConnectionApi['connectManually']>(
    (url, token) => {
      if (!isManualSource(source)) return { ok: false, reason: 'unavailable' };
      const r = source.set(url, token);
      if (r.ok) {
        qc.clear(); // nothing cached for another relay may be shown for this one
        setEpoch((n) => n + 1);
      }
      return r;
    },
    [source, qc],
  );

  const subscribe = useCallback((l: BusListener) => {
    listeners.current.add(l);
    return () => {
      listeners.current.delete(l);
    };
  }, []);

  const assistant = useMemo<AssistantSession | undefined>(() => {
    if (!client) return undefined;
    // One redactor per connection. Every token this source has handed out stays registered.
    let redact: Redactor | undefined;
    return {
      epoch: {},
      redactor: async () => {
        redact ??= createRedactor([]);
        try {
          redact.add((await source.get()).token);
        } catch {
          throw new NetworkError('could not read the relay connection details');
        }
        return redact;
      },
      chatClient: createAdminClient(source, {
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
        timeoutMs: CHAT_TIMEOUT_MS,
      }),
    };
    // `rotation` makes a new session (and so a new epoch) when the token changed.
  }, [client, source, fetchImpl, rotation]);

  const value = useMemo<ConnectionApi>(() => {
    const lastUrl = isManualSource(source) ? source.lastUrl() : undefined;
    return {
      state,
      client,
      kind: source.kind,
      retry,
      connectManually,
      subscribe,
      ...(assistant ? { assistant } : {}),
      ...(lastUrl ? { lastUrl } : {}),
    };
  }, [state, client, source, retry, connectManually, subscribe, assistant]);
  return <ConnectionContext.Provider value={value}>{p.children}</ConnectionContext.Provider>;
}
