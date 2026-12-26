// SPDX-License-Identifier: Apache-2.0
//
// isContextOverflow: "the history is too big for the model" is read from the relay's own structured answer
// (`type`, `attempts[].class`), never from the wording of a message.
import { Secret } from '@frapto/api-client';
import { describe, expect, it } from 'vitest';
import { createRelayBackend } from './chat';
import type { RelayConnection } from './discovery';
import { isContextOverflow, RelayHttpError, RelayNetworkError, StreamInterrupted } from './errors';

const ctx = (cls: string) => ({ target: 'up/m', class: cls });

describe('isContextOverflow', () => {
  it('isContextOverflow is true for type context_length, for request_too_large and for all-attempts context_length', () => {
    expect(isContextOverflow(new RelayHttpError(400, 'context_length', 'x'))).toBe(true);
    expect(isContextOverflow(new RelayHttpError(413, 'request_too_large', 'x'))).toBe(true);
    expect(
      isContextOverflow(
        new RelayHttpError(503, 'all_targets_failed', 'x', [
          ctx('context_length'),
          ctx('context_length'),
        ]),
      ),
    ).toBe(true);
    // one attempt is enough when it is the only one
    expect(
      isContextOverflow(
        new RelayHttpError(503, 'all_targets_failed', 'x', [ctx('context_length')]),
      ),
    ).toBe(true);
  });

  it('isContextOverflow is false for a mixed attempts list, for a 401, and for an Error that only mentions context in its message', () => {
    expect(
      isContextOverflow(
        new RelayHttpError(503, 'all_targets_failed', 'x', [
          ctx('context_length'),
          ctx('rate_limited'),
        ]),
      ),
    ).toBe(false);
    expect(
      isContextOverflow(
        new RelayHttpError(503, 'all_targets_failed', 'x', [
          ctx('rate_limited'),
          ctx('context_length'),
        ]),
      ),
    ).toBe(false);
    expect(isContextOverflow(new RelayHttpError(401, 'unauthorized', 'no'))).toBe(false);
    // the wording is never read: not in a plain Error, and not in a relay error of another type
    expect(isContextOverflow(new Error('context length exceeded, request too large'))).toBe(false);
    expect(
      isContextOverflow(
        new RelayHttpError(400, 'bad_request', 'maximum context length is 8192 tokens'),
      ),
    ).toBe(false);
    expect(isContextOverflow(new RelayHttpError(400, 'bad_request', 'context_length'))).toBe(false);
  });

  it('isContextOverflow is false for no attempts, an empty list, other relay errors and non-errors', () => {
    expect(isContextOverflow(new RelayHttpError(503, 'all_targets_failed', 'x', []))).toBe(false);
    expect(isContextOverflow(new RelayHttpError(503, 'all_targets_failed', 'x'))).toBe(false);
    expect(isContextOverflow(new StreamInterrupted('too_large', 'x'))).toBe(false);
    expect(isContextOverflow(new RelayNetworkError('x', 'ECONNRESET', true))).toBe(false);
    for (const v of [undefined, null, 0, 'context_length', 'request_too_large', [], {}, () => 1]) {
      expect(isContextOverflow(v)).toBe(false);
    }
  });

  it('isContextOverflow reads the shape, so a second copy of the package is recognised, a look-alike with the wrong shape is not', () => {
    class OtherCopyHttpError extends Error {
      status = 400;
      type = 'context_length';
      attempts: { target: string; class: string }[] | undefined = undefined;
      constructor() {
        super('x');
        this.name = 'RelayHttpError';
      }
    }
    expect(new OtherCopyHttpError() instanceof RelayHttpError).toBe(false);
    expect(isContextOverflow(new OtherCopyHttpError())).toBe(true);

    // no name, no status, a status that is not a number: not a relay error
    expect(isContextOverflow({ type: 'context_length', status: 400 })).toBe(false);
    expect(isContextOverflow({ name: 'RelayHttpError', type: 'context_length' })).toBe(false);
    expect(
      isContextOverflow({ name: 'RelayHttpError', type: 'context_length', status: '400' }),
    ).toBe(false);
    expect(isContextOverflow({ name: 'RelayHttpError', status: 400, type: 7 })).toBe(false);
    // malformed attempts never count as context_length
    for (const attempts of [
      [{ target: 'a' }],
      [{ class: 'context_length' }],
      [null],
      ['context_length'],
      [ctx('context_length'), { target: 'b', class: 5 }],
      'context_length',
      { length: 1, 0: ctx('context_length') },
    ]) {
      expect(
        isContextOverflow({
          name: 'RelayHttpError',
          status: 503,
          type: 'all_targets_failed',
          attempts,
        }),
        JSON.stringify(attempts),
      ).toBe(false);
    }
  });

  it('isContextOverflow never runs a getter, ignores the prototype chain, and never throws on a hostile object', () => {
    let ran = 0;
    const getter = {
      name: 'RelayHttpError',
      status: 400,
      get type(): string {
        ran++;
        return 'context_length';
      },
    };
    expect(isContextOverflow(getter)).toBe(false);
    const getterAttempts = {
      name: 'RelayHttpError',
      status: 503,
      type: 'all_targets_failed',
      attempts: [
        {
          target: 'a',
          get class(): string {
            ran++;
            return 'context_length';
          },
        },
      ],
    };
    expect(isContextOverflow(getterAttempts)).toBe(false);
    expect(ran).toBe(0);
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
    expect(isContextOverflow(hostile)).toBe(false);
    const hostileAttempts = {
      name: 'RelayHttpError',
      status: 503,
      type: 'all_targets_failed',
      attempts: new Proxy([ctx('context_length')], {
        get() {
          throw new Error('trap');
        },
        getOwnPropertyDescriptor() {
          throw new Error('trap');
        },
      }),
    };
    expect(isContextOverflow(hostileAttempts)).toBe(false);
    const proto = Object.create({ name: 'RelayHttpError', status: 400, type: 'context_length' });
    expect(isContextOverflow(proto)).toBe(false);
  });

  it('a real answer from the relay is classified: 503 with all-context_length attempts, and 400 bad_request is not', async () => {
    const conn: RelayConnection = {
      baseUrl: 'http://127.0.0.1:9',
      token: new Secret('frl_unit_secret_token'),
      source: 'env',
      warnings: [],
    };
    const answer = (status: number, error: object) =>
      (async () =>
        new Response(JSON.stringify({ error }), {
          status,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;
    const fail = async (f: typeof fetch): Promise<unknown> => {
      try {
        for await (const e of createRelayBackend(conn, { fetch: f }).stream(
          { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
          new AbortController().signal,
        ))
          void e;
      } catch (e) {
        return e;
      }
      return undefined;
    };
    const overflow = await fail(
      answer(503, {
        type: 'all_targets_failed',
        message: 'all failed',
        attempts: [ctx('context_length'), ctx('context_length')],
      }),
    );
    expect(overflow).toBeInstanceOf(RelayHttpError);
    expect(isContextOverflow(overflow)).toBe(true);
    const mixed = await fail(
      answer(503, {
        type: 'all_targets_failed',
        message: 'all failed',
        attempts: [ctx('context_length'), ctx('quota')],
      }),
    );
    expect(isContextOverflow(mixed)).toBe(false);
    const bad = await fail(
      answer(400, { type: 'bad_request', message: 'maximum context length exceeded' }),
    );
    expect(isContextOverflow(bad)).toBe(false);
    const big = await fail(answer(413, { type: 'request_too_large', message: 'too big' }));
    expect(isContextOverflow(big)).toBe(true);
  });

  it('reads only own data properties of `name`, and refuses an attempts list of more than 1000 entries', () => {
    const base = () => new RelayHttpError(400, 'context_length', 'x');
    // an inherited `name` (a subclass or a prototype) is not the relay's error
    const inherited = Object.assign(Object.create({ name: 'RelayHttpError' }), {
      status: 400,
      type: 'context_length',
    });
    expect(isContextOverflow(inherited)).toBe(false);
    const viaProto = Object.create(base());
    expect(isContextOverflow(viaProto)).toBe(false);
    // a getter is never run
    let ran = false;
    const getter = { status: 400, type: 'context_length' } as Record<string, unknown>;
    Object.defineProperty(getter, 'name', {
      get() {
        ran = true;
        return 'RelayHttpError';
      },
      enumerable: true,
    });
    expect(isContextOverflow(getter)).toBe(false);
    expect(ran).toBe(false);
    // the cap: 1000 attempts are read, 1001 are not
    const many = (n: number) =>
      new RelayHttpError(
        503,
        'all_targets_failed',
        'x',
        Array.from({ length: n }, () => ctx('context_length')),
      );
    expect(isContextOverflow(many(1000))).toBe(true);
    expect(isContextOverflow(many(1001))).toBe(false);
  });
});
