// SPDX-License-Identifier: Apache-2.0
import { Secret } from '@frapto/api-client';
import { describe, expect, it } from 'vitest';
import { carriesToken, safeText } from './chat';

const PLAIN = 'zq-plain.token_0123456789abcdef'; // no frl_ prefix: no shape of its own
const SHAPED = 'frl_0123456789abcdefABCD';

describe('safeText', () => {
  const s = new Secret(PLAIN);

  it('removes the token, plain', () => {
    expect(safeText(`a ${PLAIN} b`, s, 200)).toBe('a [redacted] b');
  });

  it('removes a token that control characters split (they are stripped, THEN it is recognised)', () => {
    const split = 'zq-pla\x1bin.token_0123456789abcdef';
    const out = safeText(`a ${split} b`, s, 200);
    expect(out).not.toContain('token_0123456789abcdef');
    expect(out).toBe('a [redacted] b');
  });

  it('removes a frl_-shaped token that a control character splits', () => {
    const out = safeText(
      'x frl_0123456789\u202eabcdefABCD y',
      new Secret('unrelated-secret-value'),
      200,
    );
    expect(out).not.toContain('abcdefABCD');
  });
});

describe('carriesToken', () => {
  const s = new Secret(PLAIN);

  it('finds the exact value inside a longer string (includes, not equality)', () => {
    expect(carriesToken(`id-${PLAIN}-x`, s)).toBe(true);
    expect(carriesToken('something else entirely', s)).toBe(false);
  });

  it('finds another frl_ token by its shape', () => {
    expect(carriesToken(SHAPED, s)).toBe(true);
    expect(carriesToken('frl_short', s)).toBe(false);
  });

  it('ignores a configured value shorter than 8 characters (it would match everything)', () => {
    const short = new Secret('abc');
    expect(carriesToken('abcabc', short)).toBe(false);
    expect(carriesToken('1234567x', new Secret('1234567x'))).toBe(true);
    expect(carriesToken('1234567x'.slice(0, 7), new Secret('1234567x'))).toBe(false);
  });
});
