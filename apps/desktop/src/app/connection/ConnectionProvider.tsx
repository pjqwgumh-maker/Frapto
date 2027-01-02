// SPDX-License-Identifier: Apache-2.0
import {
  AdminApiError,
  createAdminClient,
  openEventStream,
  type AdminClient,
  type ConnectionInfo,
  type ConnectionSource as AdminSource,
  type EventStream,
} from '@frapto/api-client';
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { defaultSource } from './defaultSource';
import { isManualSource, SourceError, type ConnectionSource } from './source';
import { connectionReducer, initialConnState, type ConnAction } from './state';
import { ConnectionContext, type ConnectionApi } from './useConnectionState';

export interface ConnectionProviderProps {
  /** Tests inject one. Otherwise: Tauri when present, the typed-in form in web mode, else nothing. */
  source?: ConnectionSource;
  fetch?: typeof fetch;
  openStream?: typeof openEventStream;
  children: ReactNode;
}

/**
 * The Admin API client wants `get()` (cached) and `refresh()` (read again, after a 401). The source only
 * knows `read()`, which asks Rust every time. The cache lives here, per source, and holds a promise of the
 * details, whose token is a `Secret`.
 */
function adminSourceOf(source: ConnectionSource): AdminSource {
  let cached: Promise<ConnectionInfo> | undefined;
  const fresh = (): Promise<ConnectionInfo> => {
    const p = source.read();
    cached = p;
    p.catch(() => {
      if (cached === p) cached = undefined;
    });
    return p;
  };
  return {
    kind: source.kind === 'tauri' ? 'tauri' : 'manual',
    get: () => cached ?? fresh(),
    refresh: fresh,
  };
}

/** Only `auth` from the source means "relay found, token not accepted"; every other failure is "no relay". */
function missingFor(e: unknown): ConnAction {
  return e instanceof SourceError && e.code === 'auth'
    ? { type: 'auth_failed' }
    : { type: 'missing' };
}

/** A failed start keeps its fixed reason; any other failure is a plain "no relay" (its text is never used). */
function startFailure(e: unknown): ConnAction {
  if (e instanceof SourceError && (e.code === 'start_failed' || e.code === 'timeout')) {
    return { type: 'missing', reason: e.code };
  }
  return missingFor(e);
}

/**
 * Owns the connection: finds the relay through the source, checks the token with one REST call, then keeps
 * one event stream open and folds its status into ConnState. Nothing is started unless `start()` is called.
 */
export function ConnectionProvider(p: ConnectionProviderProps) {
  const source = useMemo(() => p.source ?? defaultSource(), [p.source]);
  const admin = useMemo(() => adminSourceOf(source), [source]);
  const openStream = p.openStream ?? openEventStream;
  const fetchImpl = p.fetch;
  const [state, dispatch] = useReducer(connectionReducer, initialConnState);
  const [client, setClient] = useState<AdminClient | null>(null);
  const [epoch, setEpoch] = useState(0);
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const mounted = useRef(true);
  const streamRef = useRef<EventStream | null>(null);
  // Retries in a row where re-reading the source found no relay at all.
  const missedReads = useRef(0);
  // Bumped whenever the connection is (re)made or given up; a retry that settles after that belongs to an
  // older connection and must not touch this one.
  const generation = useRef(0);
  const retrying = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    generation.current += 1;
    missedReads.current = 0;
    retrying.current = false;
    setClient(null);
    dispatch({ type: 'discovering' });
    const c = createAdminClient(admin, fetchImpl ? { fetch: fetchImpl } : {});
    void (async () => {
      let first: ConnectionInfo;
      try {
        first = await admin.refresh(); // ask Rust afresh: the relay may have restarted
      } catch (e) {
        if (!cancelled) dispatch(missingFor(e));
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
          // A refused origin looks the same as "nothing there" to the page. An opaque no-cors request
          // (no headers, so no token) resolves when something answered at that address and rejects when
          // nothing listens. The relay address is already in connect-src.
          let answered = false;
          try {
            await (fetchImpl ?? fetch)(`${first.baseUrl}/admin/v1/health`, { mode: 'no-cors' });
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
        // The details as they are now: a 401 above may have re-read a rotated token.
        const info = await admin.get();
        if (cancelled) return;
        setClient(c);
        dispatch({ type: 'online', info });
      } catch (e) {
        if (!cancelled) dispatch(missingFor(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [admin, epoch, fetchImpl]);

  useEffect(() => {
    if (!client) return;
    const stream = openStream(
      admin,
      {
        // Desktop reads the stream only for its status; it has no cached data to invalidate.
        onEvent: () => undefined,
        onStatus: (status) => {
          if (status.state === 'open') missedReads.current = 0; // any good sign breaks the run
          dispatch({ type: 'stream', status, now: Date.now() });
        },
        onResync: () => undefined,
      },
      fetchImpl ? { fetch: fetchImpl } : {},
    );
    streamRef.current = stream;
    return () => {
      stream.close();
      streamRef.current = null;
    };
  }, [client, admin, streamEpoch, openStream, fetchImpl]);

  const retry = useCallback(() => {
    if (state.kind === 'online' || state.kind === 'lost') {
      // Re-read the details first: the relay may have restarted on another port or with a new token. Then
      // reopen the stream. What is on screen stays (marked stale) until the new stream reports `open`.
      if (retrying.current) return; // one read at a time: a second click is not a second miss
      retrying.current = true;
      const mine = generation.current;
      const settle = (): boolean => {
        if (mine !== generation.current) return false; // another connection owns the state now
        retrying.current = false;
        return true;
      };
      void admin.refresh().then(
        (info) => {
          if (!settle()) return;
          missedReads.current = 0;
          dispatch({ type: 'refreshed', info });
          setStreamEpoch((n) => n + 1);
        },
        () => {
          if (!settle()) return;
          // Two retries in a row that find no relay: stop showing a picture that cannot come back and go
          // to the gate (which closes the stream with the client).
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
    setEpoch((n) => n + 1);
  }, [state.kind, admin]);

  const start = useCallback(() => {
    if (!source.start || state.kind !== 'relay_missing' || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    const done = (): boolean => {
      startingRef.current = false;
      if (mounted.current) setStarting(false);
      return mounted.current;
    };
    void source.start().then(
      () => {
        // The relay is up: discover it the normal way (which also checks the token).
        if (done()) setEpoch((n) => n + 1);
      },
      (e: unknown) => {
        if (done()) dispatch(startFailure(e));
      },
    );
  }, [source, state.kind]);

  const connectManually = useCallback<ConnectionApi['connectManually']>(
    (url, token) => {
      if (!isManualSource(source)) return { ok: false, reason: 'unavailable' };
      const r = source.set(url, token);
      if (r.ok) setEpoch((n) => n + 1);
      return r;
    },
    [source],
  );

  const value = useMemo<ConnectionApi>(() => {
    const lastUrl = isManualSource(source) ? source.lastUrl() : undefined;
    return {
      state,
      client,
      kind: source.kind,
      canStart: source.start !== undefined,
      starting,
      retry,
      start,
      connectManually,
      ...(lastUrl ? { lastUrl } : {}),
    };
  }, [state, client, source, starting, retry, start, connectManually]);
  return <ConnectionContext.Provider value={value}>{p.children}</ConnectionContext.Provider>;
}
