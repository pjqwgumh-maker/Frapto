// SPDX-License-Identifier: Apache-2.0
//
// Where the conversations live. Inside the Tauri shell they are in the database behind the shell's store
// commands (nothing is kept in the WebView's own storage); in a plain browser (a development build, the
// screenshots) they are in memory and gone when the page closes.

import { isTauri } from '../../app/connection/tauriSource';
import { MemoryStore } from '../../store/memoryStore';
import { createTauriStore, readStoreStatus, type Invoke } from '../../store/tauriStore';
import type { StoreEnv } from './startup';

// UNVERIFIED: not run against a real shell in the authoring environment (no window).
const realInvoke: Invoke = async (cmd, args) => {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(cmd, args as Record<string, unknown>);
};

export function defaultStoreEnv(): StoreEnv {
  if (isTauri()) {
    return { store: createTauriStore(realInvoke), status: () => readStoreStatus(realInvoke) };
  }
  return {
    store: new MemoryStore(),
    status: () => Promise.resolve({ available: true, recovered: 0 }),
  };
}
