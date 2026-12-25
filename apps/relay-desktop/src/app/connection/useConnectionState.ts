// SPDX-License-Identifier: Apache-2.0
import type { AdminClient, RelayEvent, ResyncReason } from '@frapto/api-client';
import { createContext, useContext } from 'react';
import type { ManualResult } from './manualSource';
import { isStaleState, type ConnState } from './state';

export interface BusListener {
  onEvent?(e: RelayEvent): void;
  onResync?(reason: ResyncReason): void;
}

export interface ConnectionApi {
  state: ConnState;
  /** Present from the first healthy answer on, and kept while the connection is lost. */
  client: AdminClient | null;
  kind: 'tauri' | 'manual';
  /** relay_missing / auth_failed: look again. lost: reconnect the event stream now. */
  retry(): void;
  /** Web mode only. Returns why the details were refused (a fixed code, never the input). */
  connectManually(url: string, token: string): ManualResult;
  /** Web mode: the address entered last (not a secret), for forms shown again at a gate. */
  lastUrl?: string;
  /** Events and resyncs from the one shared event stream. Returns the unsubscribe. */
  subscribe(l: BusListener): () => void;
}

export const ConnectionContext = createContext<ConnectionApi | null>(null);

export function useConnection(): ConnectionApi {
  const c = useContext(ConnectionContext);
  if (!c) throw new Error('useConnection must be used inside <ConnectionProvider>');
  return c;
}

/** lost or reconnecting. Every control that changes something must be disabled while this is true. */
export function useIsStale(): boolean {
  return isStaleState(useConnection().state);
}
