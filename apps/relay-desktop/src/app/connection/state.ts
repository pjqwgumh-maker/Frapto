// SPDX-License-Identifier: Apache-2.0
import type { ConnectionInfo, StreamStatus } from '@frapto/api-client';

export type ConnState =
  | { kind: 'discovering' }
  /** `origin`: something answered, but the browser blocked the reply (this page's origin is not allowed). */
  | { kind: 'relay_missing'; reason?: 'origin' }
  | { kind: 'auth_failed' }
  | { kind: 'online'; info: ConnectionInfo; stream: StreamStatus }
  /** The relay stopped answering. The data is kept and shown as stale. */
  | { kind: 'lost'; since: number; lastGood: ConnectionInfo };

export type ConnAction =
  | { type: 'discovering' }
  | { type: 'missing'; reason?: 'origin' }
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

/** True while what is on screen may be out of date. Mutating controls must be disabled. */
export function isStaleState(s: ConnState): boolean {
  return s.kind === 'lost' || (s.kind === 'online' && s.stream.state === 'reconnecting');
}
