// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from 'react';

/** The whole start-up sequence, first lamp to last, fits in this. */
export const BOOT_BUDGET_MS = 600;
/** How long one lamp takes to come on (the CSS animation uses the same). */
export const BOOT_LAMP_MS = 160;

/**
 * Start delays, in order, for `count` lamps. The last lamp finishes by
 * BOOT_BUDGET_MS. With reduced motion every delay is 0 (the caller then
 * skips the animation altogether).
 */
export function bootDelays(count: number, reducedMotion: boolean): number[] {
  if (count <= 0) return [];
  if (reducedMotion || count === 1) return Array.from({ length: count }, () => 0);
  const span = BOOT_BUDGET_MS - BOOT_LAMP_MS;
  return Array.from({ length: count }, (_, i) => Math.floor((i * span) / (count - 1)));
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

let played = false;

/** For tests: the next mount plays the sequence again. */
export function resetLampBoot(): void {
  played = false;
}

/**
 * Plays once per app launch: the first time the lamps are shown with real
 * state they come on in order. Returns the start delay of each lamp (by its
 * position), or null when nothing should animate (already played, reduced
 * motion, nothing to light). Mount this where the data already exists: the
 * plan is made on the first render, so the lamps never flash lit first.
 */
export function useLampBoot(count: number): number[] | null {
  const [plan, setPlan] = useState<number[] | null>(() => {
    if (played || count === 0) return null;
    return prefersReducedMotion() ? null : bootDelays(count, false);
  });
  useEffect(() => {
    played = true;
    if (plan === null) return undefined;
    const id = setTimeout(() => setPlan(null), BOOT_BUDGET_MS + 100);
    return () => clearTimeout(id);
  }, [plan]);
  return plan;
}
