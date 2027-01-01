// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  cleanStamp,
  cleanText,
  codePointLength,
  normalizeTitle,
  readId,
  readNow,
  readRoute,
  readStatus,
  toWellFormed,
} from './validate';
import { StoreError, type StoreErrorCode } from './types';

function codeOf(fn: () => unknown): StoreErrorCode | 'no error' {
  try {
    fn();
    return 'no error';
  } catch (e) {
    if (!(e instanceof StoreError)) throw e;
    return e.code;
  }
}

describe('readId', () => {
  it('accepts 36 characters of lowercase hex and dashes', () => {
    expect(readId('a0000000-0000-4000-8000-000000000001')).toBe(
      'a0000000-0000-4000-8000-000000000001',
    );
    expect(readId('0'.repeat(36))).toBe('0'.repeat(36));
  });
  it.each([
    '',
    'x',
    'A0000000-0000-4000-8000-000000000001',
    'g0000000-0000-4000-8000-000000000001',
    'a0000000-0000-4000-8000-0000000000011',
    'a0000000-0000-4000-8000-00000000000',
    ' a0000000-0000-4000-8000-000000000001',
    'a0000000-0000-4000-8000-000000000001\n',
    5,
    null,
    undefined,
    {},
  ])('refuses %j', (v) => {
    expect(codeOf(() => readId(v))).toBe('invalid');
  });
});

describe('readNow', () => {
  it('accepts non-negative safe integers', () => {
    expect(readNow(0)).toBe(0);
    expect(readNow(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(readNow(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });
  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '5', null, undefined])(
    'refuses %j',
    (v) => {
      expect(codeOf(() => readNow(v))).toBe('invalid');
    },
  );
});

describe('normalizeTitle', () => {
  it('trims space, no-break space and ideographic space only', () => {
    expect(normalizeTitle(' \u00a0\u3000x y\u3000\u00a0 ')).toBe('x y');
    expect(normalizeTitle('')).toBe('');
    expect(normalizeTitle('   ')).toBe('');
  });
  it('caps at 120 code points and trims the end again', () => {
    expect(codePointLength(normalizeTitle('\u{1F600}'.repeat(500)))).toBe(120);
    expect(normalizeTitle('x'.repeat(119) + ' yyy')).toBe('x'.repeat(119));
    expect(normalizeTitle('x'.repeat(120))).toBe('x'.repeat(120));
  });
  it('never cuts a surrogate pair in half', () => {
    const cut = normalizeTitle('a' + '\u{1F600}'.repeat(200));
    expect(cut).toBe('a' + '\u{1F600}'.repeat(119));
    expect(toWellFormed(cut)).toBe(cut);
  });
  it.each([
    '\u0000',
    '\n',
    '\r',
    '\t',
    '\u001b',
    '\u007f',
    '\u0080',
    '\u0085',
    '\u009f',
    '\u2028',
    '\u2029',
    '\u061c',
    '\u200e',
    '\u200f',
    '\u202a',
    '\u202e',
    '\u2066',
    '\u2069',
  ])('refuses %j anywhere in the title', (c) => {
    expect(codeOf(() => normalizeTitle(`ab${c}cd`))).toBe('invalid');
    expect(codeOf(() => normalizeTitle(`${c}abc`))).toBe('invalid');
    expect(codeOf(() => normalizeTitle(`abc${c}`))).toBe('invalid');
  });
  it('keeps what is not a control: joiners, emoji, CJK, U+00A0 inside', () => {
    const t = '\u{1F468}\u200d\u{1F469} \u65e5\u672c\u8a9e a\u00a0b';
    expect(normalizeTitle(t)).toBe(t);
  });
  it('turns lone surrogates into U+FFFD', () => {
    expect(normalizeTitle('a\ud800b')).toBe('a\ufffdb');
  });
  it.each([5, null, undefined, {}, ['x']])('refuses a title that is %j', (v) => {
    expect(codeOf(() => normalizeTitle(v))).toBe('invalid');
  });
});

describe('readRoute', () => {
  it('accepts the D7 form', () => {
    expect(readRoute('frapto/auto')).toBe('frapto/auto');
    expect(readRoute('route:work-1.a@b')).toBe('route:work-1.a@b');
    expect(readRoute('r'.repeat(80))).toHaveLength(80);
  });
  it.each(['', 'has space', 'r'.repeat(81), '<b>', 'a\nb', '\u65e5\u672c', 7, null, undefined])(
    'refuses %j',
    (v) => {
      expect(codeOf(() => readRoute(v))).toBe('invalid');
    },
  );
});

describe('readStatus', () => {
  it.each(['pending', 'complete', 'partial', 'stopped', 'unknown', 'failed'])('accepts %s', (s) => {
    expect(readStatus(s)).toBe(s);
  });
  it.each(['', 'done', 'Complete', 'idle', 'waiting', 'streaming', 1, null, undefined])(
    'refuses %j',
    (s) => {
      expect(codeOf(() => readStatus(s))).toBe('invalid');
    },
  );
});

describe('cleanStamp', () => {
  it('returns undefined for no stamp or an empty one', () => {
    expect(cleanStamp(undefined)).toBeUndefined();
    expect(cleanStamp({})).toBeUndefined();
  });
  it('returns a copy with exactly the known fields', () => {
    const input = {
      route: 'work',
      target: 'anthropic/claude-x',
      attempts: 3,
      fallbackReason: 'unavailable',
      requestId: 'req_1.2-3',
    };
    const out = cleanStamp(input);
    expect(out).toStrictEqual(input);
    expect(out).not.toBe(input);
  });
  it.each([
    { route: 'has space' },
    { route: 5 },
    { target: '<b>' },
    { attempts: 0 },
    { attempts: 10 },
    { attempts: 1.5 },
    { attempts: '2' },
    { fallbackReason: 'weird' },
    { fallbackReason: 'other:server' },
    { requestId: 'bad id' },
    { requestId: 'r'.repeat(65) },
    { route: 'ok', extra: 'no' },
    { route: undefined },
    'text',
    5,
    null,
    [],
  ])('refuses %j', (v) => {
    expect(codeOf(() => cleanStamp(v))).toBe('invalid');
  });
});

describe('cleanText', () => {
  it('counts user text in code points', () => {
    expect(cleanText('user', '\u{1F600}'.repeat(32_000))).toHaveLength(64_000);
    expect(codeOf(() => cleanText('user', '\u{1F600}'.repeat(32_001)))).toBe('too_large');
    expect(codeOf(() => cleanText('user', 'a'.repeat(32_001)))).toBe('too_large');
  });
  it('counts answer text in UTF-8 bytes', () => {
    expect(cleanText('answer', 'a'.repeat(262_144))).toHaveLength(262_144);
    expect(codeOf(() => cleanText('answer', 'a'.repeat(262_145)))).toBe('too_large');
    expect(codeOf(() => cleanText('answer', '\u00e9'.repeat(131_073)))).toBe('too_large');
    expect(codeOf(() => cleanText('answer', '\u{1F600}'.repeat(65_537)))).toBe('too_large');
    expect(codeOf(() => cleanText('answer', '\u3042'.repeat(87_382)))).toBe('too_large'); // 262146 bytes
    expect(codeOf(() => cleanText('answer', '\u3042'.repeat(87_381)))).toBe('no error'); // 262143 bytes
  });
  it('keeps newlines and control characters in text (it is not a title)', () => {
    expect(cleanText('answer', 'a\nb\tc')).toBe('a\nb\tc');
  });
  it('refuses non-strings', () => {
    for (const v of [5, null, undefined, {}]) {
      expect(codeOf(() => cleanText('user', v))).toBe('invalid');
    }
  });
});

describe('toWellFormed / codePointLength', () => {
  it('replaces only unpaired surrogates', () => {
    expect(toWellFormed('a\ud800')).toBe('a\ufffd');
    expect(toWellFormed('\udc00a')).toBe('\ufffda');
    expect(toWellFormed('\ud800\ud800')).toBe('\ufffd\ufffd');
    expect(toWellFormed('\u{1F600}')).toBe('\u{1F600}');
    expect(toWellFormed('plain')).toBe('plain');
  });
  it('counts code points', () => {
    expect(codePointLength('')).toBe(0);
    expect(codePointLength('abc')).toBe(3);
    expect(codePointLength('\u{1F600}a')).toBe(2);
    expect(codePointLength('\ud800')).toBe(1);
  });
});
