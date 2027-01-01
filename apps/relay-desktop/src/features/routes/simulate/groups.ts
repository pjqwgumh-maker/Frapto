// SPDX-License-Identifier: Apache-2.0
import type { Plan, StepVisual } from './plan';
import type { ReasonCode } from './reasons';

/**
 * One target as the replay shows it. The relay lists one step per (target, key); the board has one
 * jack per target, so the steps of a target are one attempt, numbered in the order the targets are
 * first met. Everything here is derived from a `Plan`: names already cleaned, reasons already a
 * closed code.
 */
export interface Attempt {
  /** Place in the try order, from 1. */
  n: number;
  target: string;
  /** Key names in the order they would be tried (no key values exist in the answer). */
  keys: string[];
  /** A request can go to it (`try`), or it is held back for `reason` (`skipped`). */
  visual: StepVisual;
  reason?: ReasonCode;
  /** The first attempt that is live: where a request would really go first. */
  first: boolean;
  /** The replay tick at which it lights (the index of its first step). */
  startStep: number;
}

/** Steps to attempts. Live wins if any step of the target is live; the first step's reason is kept otherwise. */
export function groupAttempts(plan: Plan): Attempt[] {
  const byTarget = new Map<string, Attempt>();
  for (const s of plan.steps) {
    const seen = byTarget.get(s.target);
    if (seen) {
      if (s.keyName !== undefined) seen.keys.push(s.keyName);
      if (s.visual === 'try') {
        seen.visual = 'try';
        delete seen.reason;
      }
      continue;
    }
    const a: Attempt = {
      n: byTarget.size + 1,
      target: s.target,
      keys: s.keyName === undefined ? [] : [s.keyName],
      visual: s.visual,
      first: false,
      startStep: s.index,
    };
    if (s.visual === 'skipped' && s.reason !== undefined) a.reason = s.reason;
    byTarget.set(s.target, a);
  }
  const all = [...byTarget.values()];
  const first = all.find((a) => a.visual === 'try');
  if (first) first.first = true;
  return all;
}

/**
 * The words on a row. `Tried last` is what the relay does with a target it moved to the end (its
 * circuit is open, no key is ready): it still gets the request if the ones before fail. Only a
 * provider with every key disabled is `Not tried`. Never "held back": that reads as "skipped".
 */
export function attemptLabelKey(a: Pick<Attempt, 'first' | 'visual' | 'reason'>): string {
  if (a.first) return 'routes.simulate.row.first';
  if (a.visual !== 'skipped') return 'routes.simulate.row.next';
  return a.reason === 'all_keys_disabled'
    ? 'routes.simulate.row.never'
    : 'routes.simulate.row.last';
}

/** Lit once the replay has reached the attempt's first step. `lit` is the last step lit so far. */
export const isLit = (a: Attempt, lit: number): boolean => a.startStep <= lit;

/** What the one sentence for a screen reader is about. */
export type Outcome =
  | { kind: 'empty' }
  | { kind: 'first'; target: string; held: Attempt[] }
  | { kind: 'none'; held: Attempt[] };

export function outcomeOf(attempts: readonly Attempt[]): Outcome {
  if (attempts.length === 0) return { kind: 'empty' };
  const held = attempts.filter((a) => a.visual === 'skipped');
  const first = attempts.find((a) => a.first);
  return first ? { kind: 'first', target: first.target, held } : { kind: 'none', held };
}
