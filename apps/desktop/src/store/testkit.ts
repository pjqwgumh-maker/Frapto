// SPDX-License-Identifier: Apache-2.0
//
// Runs the shared contract vectors (vectors/store-vectors.json) against any ConversationStore. The Rust
// crate `desktop-store` runs the same file with the same rules, so the two cannot drift apart.
//
// File format: an array of { name, note, steps, expect }.
//
// step   = { op, args, repeat?, returns?, returnsCount?, error? }
//   op       create | rename | setRoute | remove | removeAll | entries | append | finish | recoverPending | list
//   args     named arguments (create: id, title, route, now; rename: id, title, now; setRoute: id, route,
//            now; remove: id; entries: conversationId; append: entry, now; finish: id, patch, now;
//            recoverPending: now). Values of any type reach the store unchanged: a bad type is a test input.
//   repeat   run the step N times; `{n}` in any string of `args` becomes the 1-based counter as 12 lowercase hex digits
//   returns  the value the call must return (deep, strict); absent = not checked
//   returnsCount  the length the returned array must have
//   error    the StoreError code the call must fail with; absent = the call must succeed
// expect = the state after the last step. Any of these keys may be present, and each one present is checked:
//   conversations (exactly list()), entries (exactly entries(id) for every id listed; its keys must be the ids
//   of `conversations`), conversationCount (list().length), entryCounts ({id: entries(id).length})
//
// String templates inside any JSON value (args, returns, expect):
//   { "$fill": "a", "count": 3 }  -> "aaa"   (count copies of a string)
//   { "$cat": [part, ...] }       -> the parts joined (each a string or another template)
// Lengths: the input limit and the title limit count Unicode code points; the answer limit counts UTF-8 bytes.
//
// Order of checks inside one call (first failure wins): shape of every argument (invalid), sizes
// (too_large), the conversation or entry exists (not_found), duplicates and state (invalid), count limits
// (limit), the soft size limit (store_full). `finish` checks: shape, exists, is pending, then size (the size
// limit depends on the role of the stored entry).

import { expect } from 'vitest';
import { StoreError, type Conversation, type ConversationStore, type Entry } from './types';
import type { StoreErrorCode } from './types';

export interface Step {
  op: string;
  args: Record<string, unknown>;
  repeat?: number;
  returns?: unknown;
  returnsCount?: number;
  error?: StoreErrorCode;
}

export interface Vector {
  name: string;
  note: string;
  steps: Step[];
  expect: {
    conversations?: Conversation[];
    entries?: Record<string, Entry[]>;
    conversationCount?: number;
    entryCounts?: Record<string, number>;
  };
}

export const OPS = [
  'create',
  'rename',
  'setRoute',
  'remove',
  'removeAll',
  'entries',
  'append',
  'finish',
  'recoverPending',
  'list',
] as const;

const hex12 = (n: number): string => n.toString(16).padStart(12, '0');

/** Resolves `$fill` / `$cat` templates and (when `n` is given) the `{n}` counter in every string. */
export function expand(v: unknown, n?: number): unknown {
  if (typeof v === 'string') return n === undefined ? v : v.split('{n}').join(hex12(n));
  if (Array.isArray(v)) return v.map((x) => expand(x, n));
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    if (typeof o['$fill'] === 'string' && typeof o['count'] === 'number') {
      return o['$fill'].repeat(o['count']);
    }
    if (Array.isArray(o['$cat'])) return o['$cat'].map((p) => expand(p, n) as string).join('');
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, expand(x, n)]));
  }
  return v;
}

function call(store: ConversationStore, op: string, a: Record<string, unknown>): Promise<unknown> {
  switch (op) {
    case 'create':
      return store.create(
        { id: a['id'], title: a['title'], route: a['route'] } as never,
        a['now'] as never,
      );
    case 'rename':
      return store.rename(a['id'] as never, a['title'] as never, a['now'] as never);
    case 'setRoute':
      return store.setRoute(a['id'] as never, a['route'] as never, a['now'] as never);
    case 'remove':
      return store.remove(a['id'] as never);
    case 'removeAll':
      return store.removeAll();
    case 'entries':
      return store.entries(a['conversationId'] as never);
    case 'append':
      return store.append(a['entry'] as never, a['now'] as never);
    case 'finish':
      return store.finish(a['id'] as never, a['patch'] as never, a['now'] as never);
    case 'recoverPending':
      return store.recoverPending(a['now'] as never);
    case 'list':
      return store.list();
    default:
      throw new Error(`unknown op in vector: ${op}`);
  }
}

export async function runVector(store: ConversationStore, vector: Vector): Promise<void> {
  for (const [i, step] of vector.steps.entries()) {
    const times = step.repeat ?? 1;
    for (let k = 1; k <= times; k++) {
      const where = `${vector.name} step ${i} (${step.op})${times > 1 ? ` #${k}` : ''}`;
      const args = expand(step.args, step.repeat === undefined ? undefined : k) as Record<
        string,
        unknown
      >;
      if (step.error !== undefined) {
        const failure = await call(store, step.op, args).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(failure, `${where} should fail with ${step.error}`).toBeInstanceOf(StoreError);
        expect((failure as StoreError).code, where).toBe(step.error);
        continue;
      }
      const got = await call(store, step.op, args);
      if (step.returns !== undefined) {
        expect(got, where).toStrictEqual(expand(step.returns));
      }
      if (step.returnsCount !== undefined) {
        expect((got as unknown[]).length, where).toBe(step.returnsCount);
      }
    }
  }
  const want = vector.expect;
  const list = await store.list();
  if (want.conversations !== undefined) {
    expect(list, `${vector.name} final conversations`).toStrictEqual(expand(want.conversations));
  }
  if (want.conversationCount !== undefined) {
    expect(list.length, `${vector.name} final conversation count`).toBe(want.conversationCount);
  }
  if (want.entries !== undefined) {
    expect(Object.keys(want.entries).sort(), `${vector.name} entries keys`).toStrictEqual(
      list.map((c) => c.id).sort(),
    );
    for (const [id, entries] of Object.entries(want.entries)) {
      expect(await store.entries(id), `${vector.name} final entries of ${id}`).toStrictEqual(
        expand(entries),
      );
    }
  }
  if (want.entryCounts !== undefined) {
    for (const [id, count] of Object.entries(want.entryCounts)) {
      expect((await store.entries(id)).length, `${vector.name} entry count of ${id}`).toBe(count);
    }
  }
}

/**
 * Stamps that JSON cannot carry faithfully: a key whose value is `undefined` (JSON.stringify drops it, so the
 * shell would see an empty stamp). Not expressible in the JSON vectors, so both store tests run this list
 * instead (review M2): every implementation refuses them with `invalid`, and none is a silent "no stamp".
 */
export const UNDEFINED_VALUED_STAMPS: readonly unknown[] = [
  { route: undefined },
  { target: undefined },
  { attempts: undefined },
  { route: 'frapto/auto', fallbackReason: undefined },
  { requestId: undefined, attempts: 2 },
];
