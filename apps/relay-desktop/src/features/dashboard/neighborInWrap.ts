// SPDX-License-Identifier: Apache-2.0

/** Where one item of a wrapping row sits: `offsetTop`, `offsetLeft`, `offsetWidth`. */
export interface WrapRect {
  top: number;
  left: number;
  width: number;
}

const SAME_ROW = 1; // px: sub-pixel layout noise is not a new row

/**
 * The item on the visually adjacent row, nearest in horizontal centre, so Up and
 * Down follow what the eye sees when a strip wraps. `from` itself at the first or
 * last row, for an empty list, or for an index that is not in `rects`.
 */
export function neighborInWrap(
  rects: readonly WrapRect[],
  from: number,
  dir: 'up' | 'down',
): number {
  const me = rects[from];
  if (!me) return from;
  const want = dir === 'down' ? 1 : -1;
  // The nearest other row in that direction.
  let rowTop: number | undefined;
  for (const r of rects) {
    const d = (r.top - me.top) * want;
    if (d > SAME_ROW && (rowTop === undefined || d < (rowTop - me.top) * want - SAME_ROW)) {
      rowTop = r.top;
    }
  }
  if (rowTop === undefined) return from;
  const centre = me.left + me.width / 2;
  let best = from;
  let bestDist = Infinity;
  rects.forEach((r, i) => {
    if (Math.abs(r.top - rowTop!) > SAME_ROW) return;
    const dist = Math.abs(r.left + r.width / 2 - centre);
    if (dist < bestDist) {
      best = i;
      bestDist = dist;
    }
  });
  return best;
}
