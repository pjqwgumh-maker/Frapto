// SPDX-License-Identifier: Apache-2.0
import type { ConnectionInfo, StreamStatus } from '@frapto/api-client';

// Copied from Relay Desktop's connection state and cut down (D13: nothing is shared with that app). The
// details keep the token inside `Secret`, which prints `[redacted]` through String(), JSON and util.inspect.

export type ConnState =
  | { kind: 'discovering' }
  /**
   * No relay. `origin`: something answered, but the WebView blocked the reply (this page's origin is not
   * allowed). `start_failed` / `timeout`: the person asked to start the bundled relay and that did not work.
   */
  | { kind: 'relay_missing'; reason?: MissingReason }
  | { kind: 'auth_failed' }
  | { kind: 'online'; info: ConnectionInfo; stream: StreamStatus }
  /** The relay stopped answering. What was on screen is kept and shown as stale. */
  | { kind: 'lost'; since: number; lastGood: ConnectionInfo };

export type MissingReason = 'origin' | 'start_failed' | 'timeout';

export type ConnAction =
  | { type: 'discovering' }
  | { type: 'missing'; reason?: MissingReason }
  | { type: 'auth_failed' }
  | { type: 'online'; info: ConnectionInfo }
  /** The source was re-read (retry). Keeps the kind, so stale data stays marked stale. */
  | { type: 'refreshed'; info: ConnectionInfo }
  | { type: 'stream'; status: StreamStatus; now: number };

export const initialConnState: ConnState = { kind: 'discovering' };

/** Pure. `now` is passed in so the reducer has no clock. */
export function connectionReducer(state: ConnState, a: ConnAction): ConnState {
  switch (a.type) {
    case 'discovering':
      return { kind: 'discovering' };
    case 'missing':
      return a.reason ? { kind: 'relay_missing', reason: a.reason } : { kind: 'relay_missing' };
    case 'auth_failed':
      return { kind: 'auth_failed' };
    case 'online':
      return { kind: 'online', info: a.info, stream: { state: 'connecting' } };
    case 'refreshed':
      if (state.kind === 'online') return { ...state, info: a.info };
      if (state.kind === 'lost') return { ...state, lastGood: a.info };
      return state;
    case 'stream': {
      // Stream noise only means something once a connection was established.
      if (state.kind !== 'online' && state.kind !== 'lost') return state;
      const s = a.status;
      if (s.state === 'auth_failed') return { kind: 'auth_failed' };
      if (s.state === 'relay_down' || s.state === 'protocol_error') {
        return state.kind === 'lost' ? state : { kind: 'lost', since: a.now, lastGood: state.info };
      }
      if (state.kind === 'lost') {
        return s.state === 'open' ? { kind: 'online', info: state.lastGood, stream: s } : state;
      }
      return { ...state, stream: s };
    }
  }
}

/** True while what is on screen may be out of date. Controls that change something must be disabled. */
export function isStaleState(s: ConnState): boolean {
  return s.kind === 'lost' || (s.kind === 'online' && s.stream.state === 'reconnecting');
}

/** The details of the connection, while there is one (online, or lost with the last good ones). */
export function connectionInfo(s: ConnState): ConnectionInfo | undefined {
  if (s.kind === 'online') return s.info;
  if (s.kind === 'lost') return s.lastGood;
  return undefined;
}
