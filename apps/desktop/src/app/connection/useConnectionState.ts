// SPDX-License-Identifier: Apache-2.0
import type { AdminClient } from '@frapto/api-client';
import { createContext, useContext } from 'react';
import type { ManualResult } from './source';
import { isStaleState, type ConnState } from './state';

export interface ConnectionApi {
  state: ConnState;
  /** Present from the first healthy answer on, and kept while the connection is lost. */
  client: AdminClient | null;
  kind: 'tauri' | 'manual' | 'none';
  /** The app may launch the bundled relay (Tauri only). Nothing is started until `start()` is called. */
  canStart: boolean;
  /** `start()` was called and has not finished. */
  starting: boolean;
  /** relay_missing / auth_failed: look again. online / lost: re-read the details and reconnect the stream. */
  retry(): void;
  /** At the relay_missing gate, when `canStart`: attach to a relay or start the bundled one. */
  start(): void;
  /** Web mode only. Returns why the details were refused (a fixed code, never the input). */
  connectManually(url: string, token: string): ManualResult;
  /** Web mode: the address entered last (not a secret), for forms shown again at a gate. */
  lastUrl?: string;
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
