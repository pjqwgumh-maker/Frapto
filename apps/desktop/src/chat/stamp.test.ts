// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { parseStamp, type FallbackReason } from './stamp';

describe('parseStamp', () => {
  it('keeps well-formed fields', () => {
    expect(
      parseStamp({
        route: 'frapto/auto',
        target: 'openai/gpt-4o-mini',
        attempts: 2,
        fallbackReason: 'openai:rate_limited',
        requestId: 'req_123-abc',
      }),
    ).toEqual({
      route: 'frapto/auto',
      target: 'openai/gpt-4o-mini',
      attempts: 2,
      fallbackReason: 'rate_limited',
      requestId: 'req_123-abc',
    });
  });

  it('rejects a route name that fails the name pattern', () => {
    for (const bad of ['a b', '<b>x</b>', 'x\u202Ey', 'x\ny', '', 'a'.repeat(81), 'é', 'a;b']) {
      expect(parseStamp({ route: bad, target: 'p/m' })).toEqual({ target: 'p/m' });
    }
  });

  it('rejects a target name that fails the name pattern', () => {
    expect(parseStamp({ route: 'r', target: 'p/m q' })).toEqual({ route: 'r' });
  });

  it('accepts the longest allowed name and nothing longer', () => {
    expect(parseStamp({ route: 'a'.repeat(80) }).route).toBe('a'.repeat(80));
    expect(parseStamp({ route: 'a'.repeat(81) }).route).toBeUndefined();
  });

  it('maps an unknown fallback reason to other', () => {
    expect(parseStamp({ fallbackReason: 'openai:martian_weather' }).fallbackReason).toBe('other');
    expect(parseStamp({ fallbackReason: '<script>' }).fallbackReason).toBe('other');
    expect(parseStamp({ fallbackReason: '' }).fallbackReason).toBe('other');
  });

  const reasons: Array<[string, FallbackReason]> = [
    ['rate_limited', 'rate_limited'],
    ['p1:rate_limited', 'rate_limited'],
    ['p1:timeout', 'timeout'],
    ['p1:server', 'upstream_error'],
    ['p1:upstream_error', 'upstream_error'],
    ['p1:key_unavailable', 'unavailable'],
    ['p1:unavailable', 'unavailable'],
    ['p1:auth', 'other'],
    ['p1:quota_exhausted', 'other'],
  ];
  it.each(reasons)('fallback reason %s maps to %s', (raw, expected) => {
    expect(parseStamp({ fallbackReason: raw }).fallbackReason).toBe(expected);
  });

  it('never returns the raw fallback text', () => {
    const s = parseStamp({ fallbackReason: 'evilprovider:Bearer sk-SECRET' });
    expect(JSON.stringify(s)).not.toContain('SECRET');
    expect(JSON.stringify(s)).not.toContain('evilprovider');
  });

  it('clamps attempts to 1..9', () => {
    expect(parseStamp({ attempts: 0 }).attempts).toBe(1);
    expect(parseStamp({ attempts: -4 }).attempts).toBe(1);
    expect(parseStamp({ attempts: 1 }).attempts).toBe(1);
    expect(parseStamp({ attempts: 9 }).attempts).toBe(9);
    expect(parseStamp({ attempts: 10 }).attempts).toBe(9);
    expect(parseStamp({ attempts: 1000 }).attempts).toBe(9);
    expect(parseStamp({ attempts: 2.9 }).attempts).toBe(2);
  });

  it('drops attempts that are not a finite number', () => {
    for (const bad of [NaN, Infinity, '3', null, {}]) {
      expect(parseStamp({ attempts: bad })).toEqual({});
    }
  });

  it('rejects a request id that fails the pattern', () => {
    expect(parseStamp({ requestId: 'a b' }).requestId).toBeUndefined();
    expect(parseStamp({ requestId: 'x'.repeat(65) }).requestId).toBeUndefined();
    expect(parseStamp({ requestId: '<i>' }).requestId).toBeUndefined();
  });

  it('returns an empty stamp for anything that is not an object', () => {
    for (const v of [null, undefined, 'x', 3, [], true]) expect(parseStamp(v)).toEqual({});
  });

  it('ignores unknown fields, getters and the prototype chain', () => {
    let ran = false;
    const meta = Object.create({ route: 'inherited' }) as Record<string, unknown>;
    Object.defineProperty(meta, 'target', {
      get() {
        ran = true;
        return 'p/m';
      },
      enumerable: true,
    });
    meta['extra'] = 'x';
    expect(parseStamp(meta)).toEqual({});
    expect(ran).toBe(false);
  });

  it('never throws on a hostile object', () => {
    const hostile = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('trap');
        },
      },
    );
    expect(parseStamp(hostile)).toEqual({});
  });
});
