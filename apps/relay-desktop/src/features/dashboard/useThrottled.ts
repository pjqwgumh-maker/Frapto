// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef, useState } from 'react';

/**
 * The latest value, but changing at most once every `ms`. The first value is
 * immediate; the first change after a quiet spell is immediate, a burst after it yields one trailing update. Used so a live
 * region never reads out more than once a second.
 */
export function useThrottled<T>(value: T, ms: number): T {
  const [shown, setShown] = useState(value);
  const last = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(value);
  latest.current = value;

  useEffect(() => {
    if (Object.is(shown, value)) return undefined;
    if (timer.current !== undefined) return undefined; // a trailing update is already due
    const now = Date.now();
    if (now - last.current >= ms) {
      last.current = now;
      setShown(value);
      return undefined;
    }
    timer.current = setTimeout(
      () => {
        timer.current = undefined;
        last.current = Date.now();
        setShown(latest.current);
      },
      last.current + ms - now,
    );
    return undefined;
  }, [value, shown, ms]);

  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
    },
    [],
  );
  return shown;
}
