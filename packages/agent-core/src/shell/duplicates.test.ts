// SPDX-License-Identifier: Apache-2.0
//
// `exec.ts` imports nothing from the package (a test loads it bare with node), so it keeps its own copies of two
// values. This reads its source so that a copy that drifts from the real one fails here.

import { MAX_TIMER_MS } from '@frapto/relay-client';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CHILD_MARK_VAR, isChildMark, newChildMark } from './marker.js';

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

describe('the copies in shell/serverProcess.ts', () => {
  const server = readFileSync(new URL('./serverProcess.ts', import.meta.url), 'utf8');

  it('MAX_TIMER_MS is the one of relay-client', () => {
    const m = /^const MAX_TIMER_MS = ([\d_]+);/m.exec(server);
    expect(m, 'the constant is no longer spelled as a plain number').not.toBeNull();
    expect(number(m![1]!)).toBe(MAX_TIMER_MS);
  });

  it('the name and the shape of the mark are the ones of marker.ts', () => {
    expect(/^const CHILD_MARK_NAME = '([A-Z_]+)';/m.exec(server)![1]).toBe(CHILD_MARK_VAR);
    const shape = /^const CHILD_MARK_SHAPE = (\/.*\/);/m.exec(server);
    expect(shape).not.toBeNull();
    const re = new RegExp(shape![1]!.slice(1, -1));
    for (const v of [
      newChildMark(),
      'a'.repeat(16),
      'a'.repeat(64),
      'a'.repeat(15),
      'a'.repeat(65),
      'A'.repeat(32),
      `${'a'.repeat(32)}\n`,
      '',
    ]) {
      expect(re.test(v)).toBe(isChildMark(v));
    }
  });
});
