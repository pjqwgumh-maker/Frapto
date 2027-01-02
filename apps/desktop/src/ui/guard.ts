// SPDX-License-Identifier: Apache-2.0
// How the buttons that can allow something are pressed (the approval slip and its "every time" confirmation).
import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type MutableRefObject,
} from 'react';

/** The time the slip runs on. Tests hand in a clock that moves by hand; the page uses the real one. */
export interface SlipClock {
  now(): number;
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}

export const realClock: SlipClock = {
  now: () => Date.now(),
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** A key that was seen going up with no matching press on the button is "stale" for this long (a click right after it is not the person's). */
const STALE_MS = 100;

type SpaceState = 'none' | 'down' | 'up' | 'bad';

/**
 * How a button may be pressed from the keyboard. A key that was already down when the slip appeared (the person was typing),
 * a key that repeats, a key pressed before the slip was armed, and a key up with no key down on this button are never an
 * answer. Space is a whole press (down, up, click on this button); Enter is never an answer on Allow, and on Reject only when armed.
 */
export function useKeys(
  armed: MutableRefObject<boolean>,
  clock: SlipClock,
  enter: 'never' | 'armed',
) {
  const st = useRef<{ s: SpaceState; at: number }>({ s: 'none', at: 0 });
  return {
    onKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
      if (e.key === 'Enter') {
        if (enter === 'never' || e.repeat || !armed.current) e.preventDefault();
      } else if (e.key === ' ') {
        if (e.repeat || !armed.current) {
          st.current = { s: 'bad', at: clock.now() };
          e.preventDefault();
        } else st.current = { s: 'down', at: clock.now() };
      }
    },
    onKeyUp(e: KeyboardEvent<HTMLButtonElement>) {
      if (e.key !== ' ') return;
      if (st.current.s === 'down') st.current = { s: 'up', at: clock.now() };
      else {
        st.current = { s: 'bad', at: clock.now() };
        e.preventDefault(); // no click may follow a key that did not go down here
      }
    },
    onBlur() {
      st.current = { s: 'none', at: 0 };
    },
    /** May this click count as the person's press? A click from the pointer always may; a keyboard one only as a whole Space press. */
    take(e: MouseEvent<HTMLButtonElement>): boolean {
      const { s, at } = st.current;
      st.current = { s: 'none', at: 0 };
      if (e.detail > 0) return true;
      if (s === 'bad') return clock.now() - at >= STALE_MS;
      return true; // a Space press as a whole, or an assistive technology's own "press"
    },
  };
}

/**
 * Whether the buttons have waited long enough (`armMs`, by the given clock) since they appeared (`active`). Each time they
 * appear again they wait again.
 */
export function useArm(clock: SlipClock, armMs: number, active: boolean) {
  const [armed, setArmed] = useState(armMs <= 0);
  const armedRef = useRef(armMs <= 0);
  // before the first paint: there is no moment in which the buttons can be pressed and are not yet waiting
  useLayoutEffect(() => {
    if (!active) return;
    if (armMs <= 0) {
      armedRef.current = true;
      setArmed(true);
      return;
    }
    armedRef.current = false;
    setArmed(false);
    const h = clock.setTimeout(() => {
      armedRef.current = true;
      setArmed(true);
    }, armMs);
    return () => clock.clearTimeout(h);
  }, [active, armMs, clock]);
  return { armed, armedRef };
}
