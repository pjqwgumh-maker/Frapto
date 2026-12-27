// SPDX-License-Identifier: Apache-2.0
//
// `exec.ts` imports nothing from the package (a test loads it bare with node), so it keeps its own copies of two
// values. This reads its source so that a copy that drifts from the real one fails here.

import { MAX_TIMER_MS } from '@frapto/relay-client';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CHILD_MARK_VAR } from './marker.js';

const source = readFileSync(new URL('./exec.ts', import.meta.url), 'utf8');
const number = (s: string): number => Number(s.replaceAll('_', ''));

describe('the copies in shell/exec.ts', () => {
  it('MAX_TIMER_MS is the one of relay-client', () => {
    const m = /^const MAX_TIMER_MS = ([\d_]+);/m.exec(source);
    expect(m, 'the constant is no longer spelled as a plain number').not.toBeNull();
    expect(number(m![1]!)).toBe(MAX_TIMER_MS);
  });

  it('the name of the mark is the one of marker.ts', () => {
    const m = /^const CHILD_MARK_NAME = '([A-Z_]+)';/m.exec(source);
    expect(m![1]).toBe(CHILD_MARK_VAR);
  });
});
