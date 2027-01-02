// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every live region in the Desktop source, listed. A screen reader reads each region that changes, so a
 * second place that says "answer complete" reads it twice. Ambient sentences (the connection, the turn's
 * state, the conversation list) belong to the announcer: one region, one update, a fixed order.
 *
 * What may remain are regions beside the thing the person just did, and alerts for a failure that needs
 * them now; they never speak because of a background event. Adding one means adding a line here with the
 * reason, which is the point of the test. (Components of @frapto/ui, such as Banner, carry their own
 * roles; they live in another package and are not counted here.)
 */
const SRC = join(import.meta.dirname, '..', '..');

/** file (relative to src/) -> how many live-region markers it holds, and why. */
const ALLOWED: Record<string, { count: number; why: string }> = {
  'app/live/announcer.ts': {
    count: 2,
    why: 'the one ambient region itself (its role and its aria-live)',
  },
  'features/composer/Composer.tsx': {
    count: 1,
    why: 'the refusal of a message over the limit: beside the key the person just pressed, never from a background event',
  },
  'features/coding/Composer.tsx': {
    count: 1,
    why: 'the refusal of a request that was not sent (too long, broken characters, not started): beside the key the person just pressed, never from a background event',
  },
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !/testkit/.test(e.name))
      out.push(p);
  }
  return out;
}

const LIVE =
  /aria-live|role="(?:status|alert|log)"|role=\{[^}]*['"](?:status|alert|log)['"]|'role', '(?:status|alert|log)'/g;

function found(root: string = SRC, files: string[] = walk(root)): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of files) {
    const n = (readFileSync(f, 'utf8').match(LIVE) ?? []).length;
    if (n > 0) out[relative(root, f).split('\\').join('/')] = n;
  }
  return out;
}

describe('live regions', () => {
  it('every live region in the source is on the list, with its count', () => {
    expect(found()).toEqual(
      Object.fromEntries(Object.entries(ALLOWED).map(([k, v]) => [k, v.count])),
    );
  });

  it('the region is made in one place (one data-announcer, one createElement for it)', () => {
    const all = walk(SRC).map((f) => [f, readFileSync(f, 'utf8')] as const);
    expect(all.filter(([, s]) => /data-announcer/.test(s)).map(([f]) => relative(SRC, f))).toEqual([
      'app/live/announcer.ts',
    ]);
  });

  it('the scan sees each way of writing a live region (so an empty result is not an empty scan)', () => {
    const sample = (s: string) => (s.match(LIVE) ?? []).length;
    expect(sample('<p role="status">x</p>')).toBe(1);
    expect(sample('<p role="alert">x</p>')).toBe(1);
    expect(sample('<p aria-live="polite">x</p>')).toBe(1);
    expect(sample("<p role={ok ? 'alert' : undefined}>x</p>")).toBe(1);
    expect(sample("el.setAttribute('role', 'status')")).toBe(1);
    expect(sample('<p role="button">x</p>')).toBe(0);
    expect(found(SRC, walk(SRC))).toHaveProperty(['app/live/announcer.ts']);
  });
});
