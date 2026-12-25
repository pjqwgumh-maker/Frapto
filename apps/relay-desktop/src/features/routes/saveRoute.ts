// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError, type AdminClient, type Schemas } from '@frapto/api-client';
import { sortIds } from './reorder';

type Route = Schemas['Route'];
type Target = Schemas['Target'];
type Problem = Schemas['Problem'];

export type SaveOutcome =
  | { kind: 'saved'; route: Route; etag: string; warnings: Problem[] }
  | { kind: 'conflict' }
  | { kind: 'invalid'; problems: Problem[]; error: AdminApiError }
  /** The answer was lost (network, 504): the write may or may not have happened. */
  | { kind: 'unknown' }
  | { kind: 'error'; error: AdminApiError };

/**
 * PUT one route with the ETag it was read at. The ETag is a required string:
 * the client cannot send a write without If-Match, so a 428 is not reachable.
 */
export async function saveRoute(
  client: Pick<AdminClient, 'putRoute'>,
  name: string,
  route: Route,
  etag: string,
): Promise<SaveOutcome> {
  try {
    const r = await client.putRoute(name, route, etag);
    return { kind: 'saved', route: r.route, etag: r.etag, warnings: r.warnings };
  } catch (e) {
    if (e instanceof AdminApiError) {
      // 404: someone deleted the route since it was read. That is a conflict too, with nothing on the other side.
      if (e.status === 412 || e.status === 404) return { kind: 'conflict' };
      if (e.status === 504) return { kind: 'unknown' };
      if (e.status === 422) return { kind: 'invalid', problems: e.problems, error: e };
      return { kind: 'error', error: e };
    }
    if (e instanceof NetworkError) return { kind: 'unknown' };
    return { kind: 'unknown' };
  }
}

const TARGET_PATH = /^routes\[(\d+)\]\.targets\[(\d+)\]/;

/**
 * 422 problems of the whole config, filed under the target they name when
 * they name one of this route's. Everything else is general.
 */
export function problemsByTarget(
  problems: readonly Problem[],
  routeIndex: number,
): { byIndex: Map<number, string[]>; general: string[] } {
  const byIndex = new Map<number, string[]>();
  const general: string[] = [];
  for (const p of problems) {
    const m = TARGET_PATH.exec(p.path ?? '');
    if (m && Number(m[1]) === routeIndex) {
      const i = Number(m[2]);
      byIndex.set(i, [...(byIndex.get(i) ?? []), p.message]);
    } else general.push(p.message);
  }
  return { byIndex, general };
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((k, i) => k === b[i]);

/** What the user changed against the version they started from, in terms of keys. */
function userOps(draft: readonly Target[], base: readonly Target[], theirs: readonly Target[]) {
  const baseKeys = sortIds(base);
  const draftKeys = sortIds(draft);
  const theirKeys = sortIds(theirs);
  const inDraft = new Set(draftKeys);
  const inBase = new Set(baseKeys);
  const inTheirs = new Set(theirKeys);
  const removed = new Set(baseKeys.filter((k) => !inDraft.has(k)));
  // Targets the user kept, that both versions still have: the ones whose order can be compared.
  const common = new Set(draftKeys.filter((k) => inBase.has(k) && inTheirs.has(k)));
  const mineOrder = draftKeys.filter((k) => common.has(k));
  const baseOrder = baseKeys.filter((k) => common.has(k));
  const reordered = !sameList(mineOrder, baseOrder);
  // Did the user reorder at all, whether or not the other side still has the targets.
  const kept = draftKeys.filter((k) => inBase.has(k));
  const userReordered = !sameList(
    kept,
    baseKeys.filter((k) => inDraft.has(k)),
  );
  return {
    baseKeys,
    draftKeys,
    theirKeys,
    inBase,
    inTheirs,
    removed,
    common,
    mineOrder,
    baseOrder,
    reordered,
    userReordered,
  };
}

/**
 * "Keep mine": the user's edits (targets removed, targets added, a new relative
 * order) applied to the latest version. A target only the other side added
 * stays; one only the other side removed stays gone; what the user did not
 * touch (a daily cap) is the server's.
 */
export function rebaseDraft(
  draft: readonly Target[],
  base: readonly Target[],
  theirs: readonly Target[],
): Target[] {
  const o = userOps(draft, base, theirs);
  let out = theirs
    .map((t, i) => ({ k: o.theirKeys[i] as string, t }))
    .filter((x) => !o.removed.has(x.k));
  if (o.reordered) {
    // The user's order for the targets both versions have, laid into the slots they occupy there.
    const byKey = new Map(out.map((x) => [x.k, x]));
    const queue = o.mineOrder.map((k) => byKey.get(k)).filter((x) => x !== undefined);
    out = out.map((x) => (o.common.has(x.k) ? (queue.shift() as (typeof out)[number]) : x));
  }
  draft.forEach((t, i) => {
    const k = o.draftKeys[i] as string;
    if (o.inBase.has(k) || o.inTheirs.has(k)) return;
    // A target the user added goes after the one it followed in the draft.
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const p = out.findIndex((x) => x.k === o.draftKeys[j]);
      if (p >= 0) {
        at = p + 1;
        break;
      }
    }
    out.splice(at, 0, { k, t });
  });
  return out.map((x) => x.t);
}

/**
 * True when the merge made a choice the user should look at: they reordered, and
 * the other side also added, removed or reordered targets.
 */
export function rebaseAmbiguous(
  draft: readonly Target[],
  base: readonly Target[],
  theirs: readonly Target[],
): boolean {
  const o = userOps(draft, base, theirs);
  if (!o.userReordered) return false;
  const theirOrder = o.theirKeys.filter((k) => o.inBase.has(k));
  const sameSet =
    o.baseKeys.length === o.theirKeys.length && o.baseKeys.every((k) => o.inTheirs.has(k));
  return !sameSet || !sameList(theirOrder, o.baseKeys);
}

/** What Relay answered, as it said it: the type and the message, nothing the client made up. */
export const errorLine = (e: { type: string; message: string }): string =>
  [e.type, e.message].join(': ');
