// SPDX-License-Identifier: Apache-2.0
import { useSyncExternalStore } from 'react';

/** The window is 900px wide or less: the layout of the plan's second wireframe (the index folds). */
const QUERY = '(max-width: 900px)';

function query(): MediaQueryList | undefined {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(QUERY)
    : undefined;
}

function subscribe(onChange: () => void): () => void {
  const mq = query();
  mq?.addEventListener('change', onChange);
  return () => mq?.removeEventListener('change', onChange);
}

/** True while the window is narrow; follows a resize. Where it cannot be asked, the wide layout. */
export function useNarrow(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => query()?.matches ?? false,
    () => false,
  );
}
