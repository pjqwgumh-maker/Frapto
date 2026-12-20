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
  /** The socket must stay open this long after `hello` before the backoff resets (default 5000). */
  stableMs?: number;
  /** Minimum gap between an immediate 1008 reconnect and the next one, and between resyncs (default 5000). */
  windowMs?: number;
  /** Timeout of each REST probe request (default 5000). */
  probeTimeoutMs?: number;
  now?: () => number;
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
  const q = types && types.length > 0 ? `?types=${types.map(encodeURIComponent).join(',')}` : '';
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
  const stableMs = opts.stableMs ?? 5000;
  const windowMs = opts.windowMs ?? 5000;
  const now = opts.now ?? (() => Date.now());
  const setT = opts.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearT =
    opts.clearTimeout ?? ((id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>));
  const probe: AdminClient = createAdminClient(src, {
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    timeoutMs: opts.probeTimeoutMs ?? 5000,
  });

  let status: StreamStatus = { state: 'connecting' };
  let closed = false;
  let socket: WebSocket | undefined;
  let timer: unknown; // reconnect timer
  let stableTimer: unknown; // resets the backoff / flushes a deferred resync
  let failures = 0; // consecutive failures; reset only after a stable connection
  let epoch = 0; // bumped for every socket; stale socket callbacks are dropped
  let openGen = 0; // bumped on every hello, retry and close; stale probe results are dropped
  let scheduleId = 0;
  let probing: Promise<void> | undefined;
  let lastReconnect: StreamStatus = { state: 'connecting' };
  // Set by any failure; the next hello then asks the caller to re-read REST state.
  let pending: ResyncReason | undefined;
  let lastResyncAt: number | undefined;
  let lastRotateAt: number | undefined;

  const PRIORITY: Record<ResyncReason, number> = {
    reconnect: 0,
    slow_consumer: 1,
    token_rotated: 2,
  };
  const mark = (r: ResyncReason) => {
    if (pending === undefined || PRIORITY[r] > PRIORITY[pending]) pending = r;
  };

  const setStatus = (s: StreamStatus) => {
    status = s;
    handlers.onStatus(s);
  };

  const clearTimer = () => {
    scheduleId++;
    if (timer !== undefined) {
      clearT(timer);
      timer = undefined;
    }
  };
  const clearStable = () => {
    if (stableTimer !== undefined) {
      clearT(stableTimer);
      stableTimer = undefined;
    }
  };

  const detach = () => {
    const ws = socket;
    socket = undefined;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      ws.close(1000);
    }
  };

  const scheduleReconnect = () => {
    clearTimer();
    clearStable();
    const ms = nextBackoff(failures, random, backoff);
    failures++;
    lastReconnect = { state: 'reconnecting', attempt: failures, nextInMs: ms };
    // Stay on relay_down while the probe keeps failing: no flicker back and forth.
    if (status.state !== 'relay_down' && status.state !== 'auth_failed') setStatus(lastReconnect);
    const id = scheduleId;
    timer = setT(() => {
      timer = undefined;
      // Do not send the token again before a running probe has said whether it is still good.
      void (probing ?? Promise.resolve()).then(() => {
        if (closed || id !== scheduleId || status.state === 'auth_failed') return;
        void connect();
      });
    }, ms);
  };

  /** After a handshake failure the browser says nothing, so ask REST why. One probe at a time. */
  const diagnose = () => {
    if (probing) return;
    const gen = openGen;
    probing = (async () => {
      let next: StreamStatus | undefined = lastReconnect;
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
      probing = undefined;
      // Valid until a hello, retry() or close() happened: a late answer still counts when
      // the backoff timer has already started another attempt.
      if (closed || gen !== openGen) return;
      if (next.state === 'auth_failed') {
        clearTimer();
        clearStable();
        epoch++;
        detach();
      } else if (next.state === 'reconnecting' && status.state !== 'relay_down') {
        return;
      }
      if (status.state !== next.state || next.state === 'reconnecting') setStatus(next);
    })();
  };

  const onFailure = (hadHello: boolean) => {
    scheduleReconnect();
    if (!hadHello) diagnose();
  };

  const flushResync = () => {
    const r = pending;
    if (r === undefined) return;
    pending = undefined;
    lastResyncAt = now();
    handlers.onResync(r);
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
      if (!closed && myEpoch === epoch) onFailure(false);
      return;
    }
    if (closed || myEpoch !== epoch) return;

    let ws: WebSocket;
    try {
      ws = new WS(wsUrl(info, opts.types), ['frapto.v1', `frapto.token.${info.token.reveal()}`]);
    } catch {
      onFailure(false);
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
        clearTimer();
        socket = undefined;
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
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
        openGen++;
        setStatus({ state: 'open' });
        // The backoff resets only if the socket stays up; a flapping server keeps backing off.
        clearStable();
        stableTimer = setT(() => {
          stableTimer = undefined;
          if (!live()) return;
          failures = 0;
          flushResync(); // a resync that was held back by the rate limit
        }, stableMs);
        if (pending !== undefined) {
          // Rate limit: a server that drops us right after hello must not make the UI
          // refetch everything every few hundred ms. The held reason fires once stable.
          if (lastResyncAt === undefined || now() - lastResyncAt >= windowMs) flushResync();
        }
        return;
      }
      if (!helloSeen || !KNOWN.has(f.type)) return;
      handlers.onEvent(f as RelayEvent);
    };

    ws.onclose = (ev) => {
      if (!live()) return;
      socket = undefined;
      clearStable();
      if (ev.code === 1008) {
        // Token rotated: re-read the connection details. Reconnect at once only when this
        // socket had been admitted (hello) and the last immediate retry is old enough;
        // otherwise (rejected handshake, flapping) back off like any other failure.
        mark('token_rotated');
        epoch++;
        const immediate =
          helloSeen && (lastRotateAt === undefined || now() - lastRotateAt >= windowMs);
        if (immediate) lastRotateAt = now();
        setStatus({ state: 'reconnecting', attempt: failures + 1, nextInMs: 0 });
        const myNext = epoch;
        void (async () => {
          try {
            await src.refresh();
          } catch {
            if (!closed && myNext === epoch) onFailure(false);
            return;
          }
          if (closed || myNext !== epoch) return;
          if (immediate) void connect();
          else onFailure(helloSeen);
        })();
        return;
      }
      mark(ev.code === 1013 ? 'slow_consumer' : 'reconnect');
      onFailure(helloSeen);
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
      openGen++;
      clearTimer();
      clearStable();
      detach();
    },
    retry() {
      if (closed) return;
      epoch++;
      openGen++;
      clearTimer();
      clearStable();
      detach();
      failures = 0;
      void connect();
    },
  };
}
