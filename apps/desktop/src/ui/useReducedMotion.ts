// SPDX-License-Identifier: Apache-2.0
import { useSyncExternalStore } from 'react';

const QUERY = '(prefers-reduced-motion: reduce)';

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

// When the preference cannot be read, nothing moves: motion is only ever something a person can switch off.
const read = (): boolean => query()?.matches ?? true;

/** True while the person asks the system for less motion. Follows a change made while the window is open. */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, read, () => true);
}
