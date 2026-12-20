// SPDX-License-Identifier: Apache-2.0
import { createAdminClient, type AdminClient, type Schemas } from './client';
import type { ConnectionInfo, ConnectionSource } from './connection';
import { AdminApiError } from './errors';

export type EventType = Schemas['EventType'];

type Frame<T extends string, D> = { seq: number; ts: string; type: T; data: D };

/** A typed event from `/admin/v1/events` (the `hello` frame is not delivered). */
export type RelayEvent =
  | Frame<'request.completed', Schemas['EventRequestCompleted']['data']>
  | Frame<'key.state_changed', Schemas['EventKeyStateChanged']['data']>
  | Frame<'breaker.changed', Schemas['EventBreakerChanged']['data']>
  | Frame<'config.reloaded', Schemas['EventConfigReloaded']['data']>
  | Frame<'job.updated', Schemas['EventJobUpdated']['data']>;

export type StreamStatus =
  | { state: 'connecting' }
  | { state: 'open' }
  | { state: 'reconnecting'; attempt: number; nextInMs: number }
  /** The REST probe could not reach the relay. Reconnecting continues. */
  | { state: 'relay_down' }
  /** REST answered 401/403 even after a refresh. Retrying stopped; call `retry()`. */
  | { state: 'auth_failed' }
  /** The server did not select `frapto.v1` (it echoed the token). Retrying stopped. */
  | { state: 'protocol_error' };

export type ResyncReason = 'reconnect' | 'slow_consumer' | 'token_rotated';

export interface EventStream {
  /** Stops reconnecting, closes the socket and releases the timer. */
  close(): void;
  /** Reconnects now. Meant for `auth_failed` (after the token was fixed) and `protocol_error`. */
  retry(): void;
  readonly status: StreamStatus;
}

export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
  jitter: number;
}

export interface EventStreamOptions {
  types?: EventType[];
  WebSocketImpl?: typeof WebSocket;
  /** Injected for the REST probe (tests). */
  fetch?: typeof fetch;
  backoff?: BackoffOptions;
  random?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (id: unknown) => void;
}

const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 250, maxMs: 10_000, jitter: 0.2 };
const KNOWN: ReadonlySet<string> = new Set<EventType>([
  'request.completed',
  'key.state_changed',
  'breaker.changed',
  'config.reloaded',
  'job.updated',
]);

/** 250ms * 2^attempt, +-20% jitter, never above the cap. `random` returns [0, 1]. */
export function nextBackoff(
  attempt: number,
  random: () => number,
  cfg: BackoffOptions = DEFAULT_BACKOFF,
): number {
  const raw = cfg.baseMs * 2 ** Math.min(attempt, 30);
  const capped = Math.min(raw, cfg.maxMs);
  const jittered = capped * (1 + cfg.jitter * (2 * random() - 1));
  return Math.round(Math.min(jittered, cfg.maxMs));
}

function parseFrame(
  data: unknown,
): { seq: number; ts: string; type: string; data: unknown } | null {
  if (typeof data !== 'string') return null;
  let v: unknown;
  try {
    v = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.seq !== 'number' || typeof o.type !== 'string' || typeof o.ts !== 'string') {
    return null;
  }
  return { seq: o.seq, ts: o.ts, type: o.type, data: o.data };
}

function wsUrl(info: ConnectionInfo, types: EventType[] | undefined): string {
  const u = new URL(info.baseUrl);
  const scheme = u.protocol === 'https:' ? 'wss:' : 'ws:';
  const q = types && types.length > 0 ? `?types=${types.join(',')}` : '';
  // Never the token: it goes in the subprotocol list only.
  return `${scheme}//${u.host}/admin/v1/events${q}`;
}

export function openEventStream(
  src: ConnectionSource,
  handlers: {
    onEvent(e: RelayEvent): void;
    onStatus(s: StreamStatus): void;
    onResync(reason: ResyncReason): void;
  },
  opts: EventStreamOptions = {},
): EventStream {
  const WS = opts.WebSocketImpl ?? WebSocket;
  const random = opts.random ?? Math.random;
  const backoff = opts.backoff ?? DEFAULT_BACKOFF;
  const setT = opts.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearT =
    opts.clearTimeout ?? ((id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>));
  const probe: AdminClient = createAdminClient(src, opts.fetch ? { fetch: opts.fetch } : {});

  let status: StreamStatus = { state: 'connecting' };
  let closed = false;
  let socket: WebSocket | undefined;
  let timer: unknown;
  let failures = 0; // consecutive failed attempts since the last hello
  let epoch = 0; // bumped for every socket; stale async results are dropped
  // Set by any failure; the next hello then asks the caller to re-read REST state.
  let pending: ResyncReason | undefined;

  const setStatus = (s: StreamStatus) => {
    status = s;
    handlers.onStatus(s);
  };

  const clearTimer = () => {
    if (timer !== undefined) {
      clearT(timer);
      timer = undefined;
    }
  };

  const scheduleReconnect = () => {
    clearTimer();
    const ms = nextBackoff(failures, random, backoff);
    failures++;
    setStatus({ state: 'reconnecting', attempt: failures, nextInMs: ms });
    timer = setT(() => {
      timer = undefined;
      void connect();
    }, ms);
  };

  /** After a handshake failure the browser says nothing, so ask REST why. */
  const diagnose = async (myEpoch: number) => {
    let next: StreamStatus | undefined;
    try {
      await probe.health();
      try {
        await probe.healthDeep(); // the REST layer refreshes once on 401
      } catch (e) {
        if (e instanceof AdminApiError && (e.status === 401 || e.status === 403)) {
          next = { state: 'auth_failed' };
        }
      }
    } catch {
      next = { state: 'relay_down' };
    }
    if (closed || myEpoch !== epoch || !next) return;
    if (next.state === 'auth_failed') clearTimer();
    setStatus(next);
  };

  const onFailure = (wasOpen: boolean, myEpoch: number) => {
    pending ??= 'reconnect';
    scheduleReconnect();
    if (!wasOpen) void diagnose(myEpoch);
  };

  async function connect(): Promise<void> {
    if (closed) return;
    const myEpoch = ++epoch;
    clearTimer();
    if (status.state !== 'reconnecting' && status.state !== 'relay_down') {
      setStatus({ state: 'connecting' });
    }
    let info: ConnectionInfo;
    try {
      info = await src.get();
    } catch {
      if (!closed && myEpoch === epoch) onFailure(false, myEpoch);
      return;
    }
    if (closed || myEpoch !== epoch) return;

    let ws: WebSocket;
    try {
      ws = new WS(wsUrl(info, opts.types), ['frapto.v1', `frapto.token.${info.token.reveal()}`]);
    } catch {
      onFailure(false, myEpoch);
      return;
    }
    socket = ws;
    let helloSeen = false;
    const live = () => !closed && myEpoch === epoch;

    ws.onopen = () => {
      if (!live()) return;
      if (ws.protocol !== 'frapto.v1') {
        // A server that selects the token subprotocol echoed it: stop for good.
        epoch++;
        ws.close(1002, 'unexpected subprotocol');
        setStatus({ state: 'protocol_error' });
      }
    };

    ws.onmessage = (ev) => {
      if (!live()) return;
      const f = parseFrame(ev.data);
      if (!f) return;
      if (f.type === 'hello') {
        if (helloSeen) return;
        helloSeen = true;
        failures = 0;
        const resync = pending;
        pending = undefined;
        setStatus({ state: 'open' });
        if (resync) handlers.onResync(resync);
        return;
      }
      if (!helloSeen || !KNOWN.has(f.type)) return;
      handlers.onEvent(f as RelayEvent);
    };

    ws.onclose = (ev) => {
      if (!live()) return;
      socket = undefined;
      if (ev.code === 1008) {
        // Token rotated: re-read the connection details and reconnect at once.
        pending = 'token_rotated';
        epoch++;
        void (async () => {
          const myNext = epoch;
          try {
            await src.refresh();
          } catch {
            if (!closed && myNext === epoch) onFailure(false, myNext);
            return;
          }
          if (!closed && myNext === epoch) {
            failures = 0;
            void connect();
          }
        })();
        return;
      }
      if (ev.code === 1013) pending = 'slow_consumer';
      else pending ??= 'reconnect';
      onFailure(helloSeen, myEpoch);
    };

    ws.onerror = () => {
      // Details are not available to the page; `close` follows.
    };
  }

  void connect();

  return {
    get status() {
      return status;
    },
    close() {
      if (closed) return;
      closed = true;
      epoch++;
      clearTimer();
      const ws = socket;
      socket = undefined;
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        ws.close(1000);
      }
    },
    retry() {
      if (closed) return;
      const ws = socket;
      socket = undefined;
      epoch++;
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        ws.close(1000);
      }
      failures = 0;
      void connect();
    },
  };
}
