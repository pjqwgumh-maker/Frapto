// SPDX-License-Identifier: Apache-2.0
import { useEffect, useId, useState } from 'react';

export interface Announcer {
  /** True when `owner` may say `text` now: nobody else said the same sentence within the window. */
  claim(text: string, owner: string): boolean;
}

/**
 * Several live regions can summarise the same event (the shell, the dashboard, the logs).
 * A screen reader then reads one sentence twice. The first region to say a sentence wins;
 * the same sentence from another region is held back for `windowMs`.
 */
export function createAnnouncer(o: { now?: () => number; windowMs?: number } = {}): Announcer {
  const now = o.now ?? Date.now;
  const windowMs = o.windowMs ?? 1000;
  const said = new Map<string, { at: number; owner: string }>();
  return {
    claim(text, owner) {
      const t = now();
      const prev = said.get(text);
      if (prev && prev.owner !== owner && t - prev.at < windowMs) return false;
      said.set(text, { at: prev && prev.owner === owner ? prev.at : t, owner });
      if (said.size > 32) for (const [k, v] of said) if (t - v.at >= windowMs) said.delete(k);
      return true;
    },
  };
}

let shared: Announcer = createAnnouncer();

/** Tests only: swap the shared announcer (and its clock). */
export function __setAnnouncerForTest(a: Announcer): void {
  shared = a;
}

/** The text for a live region, or '' when another region already said that sentence a moment ago. */
export function useDedupedLive(text: string): string {
  const owner = useId();
  const [out, setOut] = useState('');
  useEffect(() => {
    setOut(text !== '' && shared.claim(text, owner) ? text : '');
  }, [text, owner]);
  return out;
}
