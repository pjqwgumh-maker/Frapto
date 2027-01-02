// SPDX-License-Identifier: Apache-2.0
//
// Opening the conversation store, once, before the first list is read.
//
// The shell turns the `pending` entries of an earlier run into `unknown` when it starts; the page asks for it
// once more before anything is shown (it is a no-op when the shell has done it). It is never asked again for
// the same store: after a turn has begun, its own `pending` entry would be marked, and a later screen that
// read "unknown" would be lying about a line that is still running. So the answer is cached per store.
//
// Nothing of a failure is kept (a database error may hold a path): the result is the fixed state
// 'unavailable', which the page shows as the store gate, and asking again tries again.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConversationStore } from '../../store/types';

export interface StoreEnv {
  store: ConversationStore;
  /** Whether the shell could open the database (Tauri: readStoreStatus; the web build has nothing to fail). */
  status(): Promise<{ available: boolean; recovered: number }>;
}

export type StoreState = 'opening' | 'ready' | 'unavailable';

const opened = new WeakMap<ConversationStore, Promise<void>>();

export async function openStore(
  env: StoreEnv,
  now: () => number,
): Promise<'ready' | 'unavailable'> {
  try {
    const status = await env.status();
    if (!status.available) return 'unavailable';
    let done = opened.get(env.store);
    if (!done) {
      done = env.store.recoverPending(now()).then(() => undefined);
      opened.set(env.store, done);
      // A failure must not be remembered: the next ask starts again.
      done.catch(() => opened.delete(env.store));
    }
    await done;
    return 'ready';
  } catch {
    return 'unavailable';
  }
}

export function useStoreStartup(
  env: StoreEnv,
  now: () => number,
): { state: StoreState; recheck(): void } {
  const [state, setState] = useState<StoreState>('opening');
  const [round, setRound] = useState(0);
  // `now` is a clock, not a dependency: only a new store or an explicit ask opens again.
  const nowRef = useRef(now);
  nowRef.current = now;
  useEffect(() => {
    let live = true;
    void openStore(env, () => nowRef.current()).then((s) => {
      if (live) setState(s);
    });
    return () => {
      live = false;
    };
  }, [env, round]);
  const recheck = useCallback(() => {
    setState((s) => (s === 'unavailable' ? 'opening' : s));
    setRound((n) => n + 1);
  }, []);
  return { state, recheck };
}
