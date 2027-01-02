// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { RelayHttpError, RelayNetworkError, StreamInterrupted } from '@frapto/relay-client/browser';
import { errorCodeOf, isAbortError, partialTextOf, type ErrorCode } from './errors';

const http = (status: number, type: string, message = 'server text') =>
  new RelayHttpError(status, type, message);

describe('errorCodeOf: RelayHttpError', () => {
  const cases: Array<[number, string, ErrorCode, boolean]> = [
    [401, 'unauthorized', 'auth', false],
    [403, 'insufficient_scope', 'auth', false],
    [403, 'forbidden_host', 'auth', false],
    [401, 'something_new', 'auth', false],
    [404, 'model_not_found', 'no_route', false],
    [429, 'rate_limited', 'rate_limited', false],
    [429, 'daily_budget_exceeded', 'rate_limited', false],
    [413, 'request_too_large', 'too_large', false],
    [400, 'context_length', 'too_large', false],
    [503, 'all_targets_failed', 'unavailable', false],
    [503, 'not_available', 'unavailable', false],
    [502, 'upstream_error', 'upstream', true],
    [502, 'upstream_invalid_response', 'upstream', true],
    [504, 'http_error', 'timeout', true],
    [408, 'http_error', 'timeout', true],
    [500, 'internal_error', 'upstream', false],
    [400, 'bad_request', 'unexpected', false],
    [418, 'teapot', 'unexpected', false],
  ];
  it.each(cases)('%i %s maps to %s (outcomeUnknown %s)', (status, type, code, unknown) => {
    expect(errorCodeOf(http(status, type))).toEqual({ code, outcomeUnknown: unknown });
  });

  it('a 504 is an unknown outcome even when the type is one of the known ones', () => {
    expect(errorCodeOf(http(504, 'upstream_error')).outcomeUnknown).toBe(true);
  });

  it('a relay error from a second copy of the package (no instanceof) is still recognised', () => {
    const foreign = { name: 'RelayHttpError', status: 401, type: 'unauthorized', message: 'x' };
    expect(errorCodeOf(foreign)).toEqual({ code: 'auth', outcomeUnknown: false });
  });

  it('a gateway timeout or a request timeout (408) from a foreign copy is an unknown outcome even without the flag', () => {
    for (const status of [502, 504, 408]) {
      const foreign = { name: 'RelayHttpError', status, type: 'http_error' };
      expect(errorCodeOf(foreign).outcomeUnknown).toBe(true);
    }
    expect(errorCodeOf({ name: 'RelayHttpError', status: 503, type: 'x' }).outcomeUnknown).toBe(
      false,
    );
  });

  it('a status that is not a whole number is unexpected', () => {
    expect(errorCodeOf({ name: 'RelayHttpError', status: 401.5, type: 'unauthorized' })).toEqual({
      code: 'unexpected',
      outcomeUnknown: true,
    });
  });

  it('honours an outcomeUnknown flag set by the client', () => {
    const e = new RelayHttpError(500, 'internal_error', 'm', undefined, true);
    expect(errorCodeOf(e).outcomeUnknown).toBe(true);
  });
});

describe('errorCodeOf: transport errors', () => {
  it('a network error that may have reached the relay is an unknown outcome', () => {
    expect(errorCodeOf(new RelayNetworkError('reset', 'ECONNRESET', true))).toEqual({
      code: 'interrupted',
      outcomeUnknown: true,
    });
  });

  it('a refused connection certainly sent nothing: unavailable, outcome known', () => {
    expect(errorCodeOf(new RelayNetworkError('refused', 'ECONNREFUSED', false))).toEqual({
      code: 'unavailable',
      outcomeUnknown: false,
    });
  });

  const reasons: Array<[StreamInterrupted['reason'], ErrorCode]> = [
    ['dropped', 'interrupted'],
    ['invalid_data', 'interrupted'],
    ['too_large', 'interrupted'],
    ['idle', 'timeout'],
    ['first_byte', 'timeout'],
    ['total_timeout', 'timeout'],
  ];
  it.each(reasons)('StreamInterrupted %s maps to %s and is an unknown outcome', (reason, code) => {
    expect(errorCodeOf(new StreamInterrupted(reason, 'm', 'abc'))).toEqual({
      code,
      outcomeUnknown: true,
    });
  });
});

describe('errorCodeOf: anything else', () => {
  it('an unrecognised error maps to unexpected and is treated as an unknown outcome', () => {
    expect(errorCodeOf(new Error('boom'))).toEqual({ code: 'unexpected', outcomeUnknown: true });
    expect(errorCodeOf(new TypeError('Failed to fetch'))).toEqual({
      code: 'unexpected',
      outcomeUnknown: true,
    });
  });

  it.each([null, undefined, 'text', 42, {}, [], Symbol('s')])('non-error %s', (v) => {
    expect(errorCodeOf(v)).toEqual({ code: 'unexpected', outcomeUnknown: true });
  });

  it('the result never carries the error message', () => {
    const r = errorCodeOf(new RelayHttpError(401, 'unauthorized', 'Bearer sk-SECRET-123 is wrong'));
    expect(JSON.stringify(r)).not.toContain('SECRET');
    expect(Object.keys(r).sort()).toEqual(['code', 'outcomeUnknown']);
  });

  it('a hostile object whose property reads throw is unexpected, and nothing throws', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('trap');
        },
        getOwnPropertyDescriptor() {
          throw new Error('trap');
        },
      },
    );
    expect(errorCodeOf(hostile)).toEqual({ code: 'unexpected', outcomeUnknown: true });
    expect(isAbortError(hostile)).toBe(false);
    expect(partialTextOf(hostile)).toBe('');
  });

  it('a getter is never run', () => {
    let ran = false;
    const e = {
      name: 'RelayHttpError',
      get status(): number {
        ran = true;
        return 401;
      },
      type: 'unauthorized',
    };
    expect(errorCodeOf(e)).toEqual({ code: 'unexpected', outcomeUnknown: true });
    expect(ran).toBe(false);
  });
});

describe('isAbortError', () => {
  it('is true for the AbortError the caller causes', () => {
    expect(isAbortError(new DOMException('aborted', 'AbortError'))).toBe(true);
    const e = new Error('x');
    e.name = 'AbortError';
    expect(isAbortError(e)).toBe(true);
  });

  it('is false for a timeout, a stream interruption and plain values', () => {
    expect(isAbortError(new DOMException('t', 'TimeoutError'))).toBe(false);
    expect(isAbortError(new StreamInterrupted('idle', 'm'))).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
  });
});

describe('partialTextOf', () => {
  it('returns what a StreamInterrupted carries', () => {
    expect(partialTextOf(new StreamInterrupted('dropped', 'm', 'hello'))).toBe('hello');
  });

  it('is empty for errors without partial text', () => {
    expect(partialTextOf(http(504, 'http_error'))).toBe('');
    expect(partialTextOf(new Error('x'))).toBe('');
    expect(partialTextOf({ name: 'StreamInterrupted', partialText: 5 })).toBe('');
  });
});
