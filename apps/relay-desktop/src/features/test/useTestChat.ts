// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError, type Schemas } from '@frapto/api-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useConnection } from '../../app/connection/useConnectionState';

type RequestLog = Schemas['RequestLog'];

export interface TestResult {
  /** The reply text (empty when there is none). Memory only: never put in a cache, a key or a log. */
  content: string;
  status: number;
  requestId: string;
  target?: string;
  fallbackReason?: string;
  /** The relay's own error words for a non-2xx answer. */
  failure?: { type: string; message: string };
  log?: RequestLog;
  /** `loading` while the attempt record is being read; `unreadable` when it never came. */
  logState: 'none' | 'loading' | 'ready' | 'unreadable';
}

export interface TestChat {
  send(route: string, text: string): Promise<void>;
  result: TestResult | null;
  busy: boolean;
  error?: AdminApiError | NetworkError;
}

/** The record is written as the request ends; it can lag the reply by a moment. */
const LOG_TRIES = 3;
const LOG_GAP_MS = 200;
/** Resolves after `ms`, or at once when the signal aborts (the caller then sees `aborted`). */
const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

function contentOf(body: unknown): string {
  const choices = (body as { choices?: { message?: { content?: unknown } }[] } | null)?.choices;
  const c = choices?.[0]?.message?.content;
  return typeof c === 'string' ? c : '';
}

function failureOf(body: unknown): TestResult['failure'] | undefined {
  const e = (body as { error?: { type?: unknown; message?: unknown } } | null)?.error;
  if (!e || typeof e.type !== 'string') return undefined;
  return { type: e.type, message: typeof e.message === 'string' ? e.message : '' };
}

/**
 * One non-streaming round trip. Plain state, not a mutation and not a query: the message and
 * the reply live here and nowhere else, so nothing of them can be cached, keyed or replayed.
 * Any status but 401 comes back as a result (the relay's own answer); 504 and a lost
 * connection are "outcome unknown", for the screen to word honestly.
 */
export function useTestChat(): TestChat {
  const { client } = useConnection();
  const [result, setResult] = useState<TestResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AdminApiError | NetworkError | undefined>();
  const turn = useRef(0);
  const inFlight = useRef(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      // Leaving the screen cancels the request itself (and the record poll), not just its answer.
      turn.current += 1;
      abort.current?.abort();
    },
    [],
  );

  const send = useCallback(
    async (route: string, text: string) => {
      if (!client || inFlight.current) return;
      inFlight.current = true;
      const mine = ++turn.current;
      const ctl = new AbortController();
      abort.current = ctl;
      setBusy(true);
      setError(undefined);
      setResult(null);
      try {
        const r = await client.chat(
          { model: route, messages: [{ role: 'user', content: text }] },
          { signal: ctl.signal },
        );
        if (mine !== turn.current) return;
        const base: TestResult = {
          content: r.status >= 200 && r.status < 300 ? contentOf(r.body) : '',
          status: r.status,
          requestId: r.requestId,
          logState: r.requestId && r.status !== 504 ? 'loading' : 'none',
        };
        if (r.target !== undefined) base.target = r.target;
        if (r.fallbackReason !== undefined) base.fallbackReason = r.fallbackReason;
        if (r.status >= 400) {
          const f = failureOf(r.body);
          if (f) base.failure = f;
        }
        setResult(base);
        setBusy(false);
        inFlight.current = false; // the record is read in the background
        if (base.logState !== 'loading') return;
        for (let i = 0; i < LOG_TRIES; i++) {
          try {
            const log = await client.getLog(r.requestId, { signal: ctl.signal });
            if (mine !== turn.current) return;
            setResult((cur) => (cur ? { ...cur, log, logState: 'ready' } : cur));
            return;
          } catch (e) {
            if (mine !== turn.current) return;
            const retry = e instanceof AdminApiError && e.status === 404 && i < LOG_TRIES - 1;
            if (!retry) break;
            await wait(LOG_GAP_MS, ctl.signal);
            if (mine !== turn.current) return;
          }
        }
        setResult((cur) => (cur ? { ...cur, logState: 'unreadable' } : cur));
      } catch (e) {
        if (mine !== turn.current) return;
        setError(
          e instanceof AdminApiError || e instanceof NetworkError ? e : new NetworkError('failed'),
        );
      } finally {
        if (mine === turn.current) {
          inFlight.current = false;
          setBusy(false);
        }
      }
    },
    [client],
  );

  return { send, result, busy, ...(error ? { error } : {}) };
}
