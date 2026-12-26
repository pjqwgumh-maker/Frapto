// SPDX-License-Identifier: Apache-2.0
//
// The offers the interactive mode keeps for /trust: the callbacks say no at once, and remember what was offered.
import { describe, expect, it } from 'vitest';
import { createTrustOffers } from './trust-offers.ts';

describe('trust offers', () => {
  it('the callbacks answer false (never true) and keep what was offered', async () => {
    const o = createTrustOffers();
    expect(await o.callbacks.project?.('allow x', { key: '/p', sha256: 'aa' })).toBe(false);
    expect(
      await o.callbacks.instructions?.({
        key: 'instructions:/p',
        sha256: 'bb',
        files: [
          { label: 'project:FRAPTO.md', bytes: 1, truncated: false, preview: 'x', hidden: 0 },
        ],
      }),
    ).toBe(false);
    expect(o.list().map((x) => [x.kind, x.key, x.sha256])).toEqual([
      ['project', '/p', 'aa'],
      ['instructions', 'instructions:/p', 'bb'],
    ]);
  });

  it('a later offer for the same thing replaces the earlier one; clear forgets all', async () => {
    const o = createTrustOffers();
    await o.callbacks.project?.('v1', { key: '/p', sha256: '11' });
    await o.callbacks.project?.('v2', { key: '/p', sha256: '22' });
    expect(o.list()).toHaveLength(1);
    expect(o.list()[0]?.sha256).toBe('22');
    o.clear();
    expect(o.list()).toEqual([]);
  });
});
