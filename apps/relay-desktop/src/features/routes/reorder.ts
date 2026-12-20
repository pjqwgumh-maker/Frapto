// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { targetId } from './layout';

type Target = Schemas['Target'];

/** A copy of `items` with the one at `from` moved to `to`. Out of range: unchanged. */
export function reorder<T>(items: readonly T[], from: number, to: number): T[] {
  const n = items.length;
  if (from < 0 || from >= n || to < 0 || to >= n || from === to) return [...items];
  const out = [...items];
  const [moved] = out.splice(from, 1);
  out.splice(to, 0, moved as T);
  return out;
}

/** Same targets, same order, same caps. */
export function targetsEqual(a: readonly Target[], b: readonly Target[]): boolean {
  return (
    a.length === b.length &&
    a.every((t, i) => {
      const o = b[i] as Target;
      return (
        t.model === o.model && t.provider === o.provider && t.max_daily_usd === o.max_daily_usd
      );
    })
  );
}

/**
 * A stable handle for each target of one route. The target's own name, with
 * `#2`, `#3` for a name that appears again, so a drag keeps its identity while
 * the order changes.
 */
export function sortIds(targets: readonly Target[]): string[] {
  const seen = new Map<string, number>();
  return targets.map((t) => {
    const id = targetId(t);
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    return n === 1 ? id : `${id}#${n}`;
  });
}
