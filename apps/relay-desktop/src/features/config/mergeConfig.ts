// SPDX-License-Identifier: Apache-2.0

type Json = unknown;
const isObj = (v: Json): v is Record<string, Json> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a: Json, b: Json): boolean => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
function sorted(v: Json): Json {
  if (Array.isArray(v)) return v.map(sorted);
  if (isObj(v)) {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sorted(v[k])]),
    );
  }
  return v;
}

const GONE = Symbol('gone');
type Merged = { ok: true; value: Json | typeof GONE } | { ok: false };

function merge(
  base: Json | typeof GONE,
  mine: Json | typeof GONE,
  theirs: Json | typeof GONE,
): Merged {
  const eq = (a: Json | typeof GONE, b: Json | typeof GONE) =>
    a === GONE || b === GONE ? a === b : same(a, b);
  if (eq(mine, theirs)) return { ok: true, value: mine };
  if (eq(mine, base)) return { ok: true, value: theirs };
  if (eq(theirs, base)) return { ok: true, value: mine };
  if (isObj(base) && isObj(mine) && isObj(theirs)) {
    const out: Record<string, Json> = {};
    for (const k of new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(theirs)])) {
      const m = merge(
        k in base ? base[k] : GONE,
        k in mine ? mine[k] : GONE,
        k in theirs ? theirs[k] : GONE,
      );
      if (!m.ok) return m;
      if (m.value !== GONE) out[k] = m.value;
    }
    return { ok: true, value: out };
  }
  // Two different edits of the same value (arrays count as one value): not for a program to choose.
  return { ok: false };
}

/**
 * Three-way merge of two edits of a config as data: what each side changed is
 * kept, and the same value changed differently on both sides is a conflict.
 */
export function mergeConfig(
  base: Json,
  mine: Json,
  theirs: Json,
): { ok: true; value: Json } | { ok: false } {
  const m = merge(base, mine, theirs);
  return m.ok && m.value !== GONE ? { ok: true, value: m.value } : { ok: false };
}
