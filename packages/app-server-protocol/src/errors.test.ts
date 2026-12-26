// SPDX-License-Identifier: Apache-2.0
// The error table: codes, the fixed messages that go on the wire, and the data an error may carry.
import { describe, expect, test } from 'vitest';
import {
  RPC_ERROR_MESSAGES,
  RPC_ERRORS,
  RpcClosedError,
  RpcError,
  RpcTimeoutError,
  sanitiseErrorData,
} from './errors';
import { MAX_ERROR_DATA_CHARS } from './limits';

const CANARY = 'CANARY-5c0de';

function nest(containers: number): unknown {
  let v: unknown = 1;
  for (let i = 0; i < containers; i++) v = { a: v };
  return v;
}

describe('the error table', () => {
  test('codes are the documented numbers and are unique', () => {
    expect(RPC_ERRORS).toEqual({
      parse: -32700,
      invalidRequest: -32600,
      methodNotFound: -32601,
      invalidParams: -32602,
      internal: -32603,
      notInitialized: -32001,
      unsupportedVersion: -32002,
      unknownSession: -32003,
      turnInProgress: -32004,
      tooManySessions: -32005,
      sessionClosed: -32006,
      overloaded: -32007,
      relayUnavailable: -32010,
      configError: -32011,
      sessionError: -32012,
      shuttingDown: -32013,
      staleOffer: -32014,
      unsupported: -32015,
    });
    const values = Object.values(RPC_ERRORS);
    expect(new Set(values).size).toBe(values.length);
  });

  test('every code has a fixed, plain, unique message and nothing else has one', () => {
    const codes = Object.values(RPC_ERRORS);
    expect(Object.keys(RPC_ERROR_MESSAGES).map(Number).sort()).toEqual([...codes].sort());
    const messages = codes.map((c) => RPC_ERROR_MESSAGES[c]);
    for (const m of messages) {
      expect(typeof m).toBe('string');
      expect(m).toMatch(/^[A-Z][A-Za-z ]{2,40}$/);
    }
    expect(new Set(messages).size).toBe(messages.length);
    expect(RPC_ERROR_MESSAGES[RPC_ERRORS.parse]).toBe('Parse error');
    expect(RPC_ERROR_MESSAGES[RPC_ERRORS.invalidRequest]).toBe('Invalid request');
    expect(RPC_ERROR_MESSAGES[RPC_ERRORS.methodNotFound]).toBe('Method not found');
    expect(RPC_ERROR_MESSAGES[RPC_ERRORS.invalidParams]).toBe('Invalid params');
    expect(RPC_ERROR_MESSAGES[RPC_ERRORS.internal]).toBe('Internal error');
    expect(RPC_ERROR_MESSAGES[RPC_ERRORS.overloaded]).toBe('Server busy');
  });

  test('the message table is frozen', () => {
    expect(Object.isFrozen(RPC_ERROR_MESSAGES)).toBe(true);
    expect(Object.isFrozen(RPC_ERRORS)).toBe(true);
  });
});

describe('RpcError', () => {
  test('keeps its code and data; its message is the fixed one, never something the caller wrote', () => {
    const e = new RpcError(RPC_ERRORS.sessionError, { code: 'session_locked', holder: 'other' });
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('RpcError');
    expect(e.code).toBe(-32012);
    expect(e.data).toEqual({ code: 'session_locked', holder: 'other' });
    expect(e.message).toBe('Session error');
  });

  test("the message is the table's even when the data tries to carry one", () => {
    const e = new RpcError(RPC_ERRORS.sessionError, {
      code: 'x',
      message: `${CANARY} /home/u/.ssh/id_rsa`,
    });
    expect(e.message).toBe('Session error');
    expect(String(e.stack)).not.toContain(CANARY);
  });

  test('an unknown code has a neutral message and no data when none is given', () => {
    const e = new RpcError(12345);
    expect(e.code).toBe(12345);
    expect(e.data).toBeUndefined();
    expect(e.message).toBe('Unknown error');
    expect('data' in e).toBe(false);
  });

  test('data is a copy: changing the caller object later changes nothing', () => {
    const data = { code: 'x_y', list: [1, 2] };
    const e = new RpcError(RPC_ERRORS.configError, data);
    data.list.push(3);
    data.code = 'changed';
    expect(e.data).toEqual({ code: 'x_y', list: [1, 2] });
  });

  test('RpcClosedError and RpcTimeoutError are typed and carry no free text', () => {
    const c = new RpcClosedError(`why ${CANARY}`);
    expect(c).toBeInstanceOf(Error);
    expect(c.name).toBe('RpcClosedError');
    expect(c.reason).toBe(`why ${CANARY}`);
    expect(c.message).toBe('The connection is closed');
    const t = new RpcTimeoutError(250);
    expect(t.name).toBe('RpcTimeoutError');
    expect(t.timeoutMs).toBe(250);
    expect(t.message).toBe('The request timed out');
  });
});

describe('sanitiseErrorData', () => {
  test('a named code with small JSON extras passes, as a copy', () => {
    const src = {
      code: 'session_locked',
      n: 3,
      ok: true,
      none: null,
      list: ['a', 'b'],
      deep: { k: 'v' },
    };
    const out = sanitiseErrorData(src);
    expect(out).toEqual(src);
    expect(out).not.toBe(src);
  });

  test.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'session_locked'],
    ['an array', [{ code: 'x' }]],
    ['no code', { n: 1 }],
    ['a numeric code', { code: 5 }],
    ['an upper-case code', { code: 'SessionLocked' }],
    ['a code with a space', { code: 'a b' }],
    ['an empty code', { code: '' }],
    ['a code of 49 characters', { code: 'a'.repeat(49) }],
    ['a code with a path in it', { code: '/home/user/.config' }],
  ])('%s gives no data', (_n, v) => {
    expect(sanitiseErrorData(v)).toBeUndefined();
  });

  test('a code of 48 characters is the longest', () => {
    expect(sanitiseErrorData({ code: 'a'.repeat(48) })).toEqual({ code: 'a'.repeat(48) });
  });

  test('a getter is never run and the data is refused', () => {
    let ran = false;
    const d = {
      code: 'x',
      get leak(): string {
        ran = true;
        return CANARY;
      },
    };
    const out = sanitiseErrorData(d);
    expect(ran).toBe(false);
    expect(JSON.stringify(out)).not.toContain(CANARY);
    expect(out).toEqual({ code: 'x' });
    const g = {
      get code(): string {
        ran = true;
        return 'x';
      },
    };
    expect(sanitiseErrorData(g)).toBeUndefined();
    expect(ran).toBe(false);
  });

  test('a class instance, a function, a BigInt, undefined or a cycle keeps the code and drops the rest', () => {
    class Holder {
      code = 'held';
      secret = CANARY;
    }
    expect(sanitiseErrorData(new Holder())).toEqual({ code: 'held' });
    expect(sanitiseErrorData({ code: 'f', fn: () => CANARY })).toEqual({ code: 'f' });
    expect(sanitiseErrorData({ code: 'b', n: 1n })).toEqual({ code: 'b' });
    expect(sanitiseErrorData({ code: 'u', v: undefined })).toEqual({ code: 'u' });
    const cyc: Record<string, unknown> = { code: 'c' };
    cyc['self'] = cyc;
    expect(sanitiseErrorData(cyc)).toEqual({ code: 'c' });
  });

  test('data larger than the cap keeps only the code', () => {
    const big = { code: 'big', text: 'x'.repeat(MAX_ERROR_DATA_CHARS) };
    expect(sanitiseErrorData(big)).toEqual({ code: 'big' });
    const justFits = { code: 'ok', text: 'x'.repeat(MAX_ERROR_DATA_CHARS - 40) };
    expect(sanitiseErrorData(justFits)).toEqual(justFits);
  });

  test('data that would pass the receiver depth limit keeps only the code', () => {
    // wire depth = the envelope + the error object + the data object + its own containers; the limit is 32
    expect(sanitiseErrorData({ code: 'd', n: nest(29) })).toEqual({ code: 'd', n: nest(29) });
    expect(sanitiseErrorData({ code: 'd', n: nest(30) })).toEqual({ code: 'd' });
  });

  test('__proto__ is data, not a prototype', () => {
    const d = JSON.parse('{"code":"p","__proto__":{"polluted":true}}') as unknown;
    const out = sanitiseErrorData(d);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(out).toBeDefined();
  });
});
