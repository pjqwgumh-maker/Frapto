// SPDX-License-Identifier: Apache-2.0
import { act } from '@testing-library/react';
import { currentAnnouncer } from '../../app/live/announcer';
import { i18n } from '../../i18n';
import type { MemoryStore } from '../../store/memoryStore';

/** 2027-01-02 12:00 UTC: the clock every index test runs on. */
export const NOW = Date.UTC(2027, 0, 2, 12, 0, 0);
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** A valid conversation id (the store only takes lower-case hex and dashes, 36 characters). */
export const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

export interface Seed {
  n: number;
  title: string;
  /** The conversation's `updatedAt`. */
  at: number;
  route?: string;
}

/** Creates the conversations at their own times; the store then lists them newest first. */
export async function seed(store: MemoryStore, specs: Seed[]) {
  for (const s of specs)
    await store.create({ id: uuid(s.n), title: s.title, route: s.route ?? 'frapto/auto' }, s.at);
}

export async function setLang(lang: 'en' | 'ja') {
  await act(async () => {
    await i18n.changeLanguage(lang);
  });
}

/** What the announcer has said, after the current task. */
export async function spoken() {
  await act(async () => {
    await Promise.resolve();
  });
  currentAnnouncer().flush();
  return currentAnnouncer().spoken();
}

export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A window.matchMedia the test holds by hand: `set(true)` is "the window is 900px wide or less". */
export function fakeNarrowWindow(initial: boolean) {
  const original = window.matchMedia;
  let matches = initial;
  const listeners = new Set<() => void>();
  window.matchMedia = ((query: string) => ({
    get matches() {
      return query.includes('max-width') ? matches : false;
    },
    media: query,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  })) as unknown as typeof window.matchMedia;
  return {
    set(v: boolean) {
      matches = v;
      for (const l of [...listeners]) l();
    },
    restore() {
      if (original) window.matchMedia = original;
      else delete (window as { matchMedia?: unknown }).matchMedia;
    },
  };
}
