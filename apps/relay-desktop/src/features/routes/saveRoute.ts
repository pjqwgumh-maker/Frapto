// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError, type AdminClient, type Schemas } from '@frapto/api-client';
import { targetId } from './layout';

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

/**
 * "Keep mine": the order and the set of targets are the user's; everything
 * else a target carries (its daily cap) comes from the latest version, which
 * the user did not touch here. A target the latest no longer has stays as drawn.
 */
export function rebaseDraft(
  draft: readonly Target[],
  base: readonly Target[],
  theirs: readonly Target[],
): Target[] {
  const baseIds = new Set(base.map(targetId));
  const pool = [...theirs];
  return draft.map((t) => {
    const id = targetId(t);
    if (!baseIds.has(id)) return t;
    const at = pool.findIndex((x) => targetId(x) === id);
    if (at < 0) return t;
    return pool.splice(at, 1)[0] as Target;
  });
}

/** What Relay answered, as it said it: the type and the message, nothing the client made up. */
export const errorLine = (e: { type: string; message: string }): string =>
  [e.type, e.message].join(': ');
