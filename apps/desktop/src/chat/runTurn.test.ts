// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RelayHttpError, RelayNetworkError, StreamInterrupted } from '@frapto/relay-client/browser';
import { MAX_ANSWER_BYTES, runTurn } from './runTurn';
import { MAX_RESPONSE_BYTES, type TurnAction } from './turn';
import { depsFor, done, fold, REQ, scripted, text, TOKEN, type Step } from './testkit';

async function drive(
  steps: Step[],
  over: Parameters<typeof depsFor>[1] = {},
  signal?: AbortSignal,
) {
  const backend = scripted(steps);
  const actions: TurnAction[] = [];
  await runTurn(REQ, signal ?? new AbortController().signal, depsFor(backend, over), (a) =>
    actions.push(a),
  );
  return { backend, actions, state: fold(actions) };
}

const textOf = (actions: TurnAction[]): string =>
  actions.map((a) => (a.type === 'text' ? a.chunk : '')).join('');

afterEach(() => vi.restoreAllMocks());

describe('runTurn: display path', () => {
  it('text events go through the display stream before they reach the reducer', async () => {
    const { actions } = await drive([text('hello '), text('world'), done()], {
      display: () => ({
        push: (d: string) => d.toUpperCase(),
        flush: () => '',
        pending: () => 0,
      }),
    });
    expect(textOf(actions)).toBe('HELLO WORLD');
  });

  it('the display stream is flushed at the end, so text it was holding back is not lost', async () => {
    const { state } = await drive([text('an answer that ends with a token-like-run'), done()]);
    expect(state.status).toBe('complete');
    expect(state.text).toBe('an answer that ends with a token-like-run');
  });

  it('an ANSI escape and a bidi override in model text never reach state', async () => {
    const { actions, state } = await drive([
      text('a\u001b[31mred\u001b[0m b\u202Eevil\u202C c'),
      text(' \u001b]0;title\u0007d \u0000e'),
      done(),
    ]);
    for (const bad of ['\u001b', '\u202E', '\u202C', '\u0007', '\u0000']) {
      expect(textOf(actions)).not.toContain(bad);
      expect(state.text).not.toContain(bad);
    }
    expect(state.text).toContain('red');
    expect(state.text).toContain('evil');
  });

  it('a string equal to the token is masked in streamed text, even when split across two chunks', async () => {
    const { actions, state } = await drive([
      text(`my token is ${TOKEN.slice(0, 9)}`),
      text(`${TOKEN.slice(9)} and that is all`),
      done(),
    ]);
    const all = textOf(actions);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(TOKEN.slice(0, 9));
    expect(all).not.toContain(TOKEN.slice(9));
    expect(state.text).toContain('[redacted]');
    expect(state.text).toContain('and that is all');
  });

  it('a stop flushes what the display was holding back, with a complete token in it masked', async () => {
    const c = new AbortController();
    const backend = scripted([text(`first words. then ${TOKEN}`), { abortable: true }]);
    const actions: TurnAction[] = [];
    await runTurn(REQ, c.signal, depsFor(backend), (a) => {
      actions.push(a);
      if (a.type === 'text') c.abort();
    });
    const out = textOf(actions);
    expect(out).toContain('first words.');
    expect(out).not.toContain(TOKEN);
    expect(fold(actions).status).toBe('stopped');
  });

  it('meta becomes a stamp, and peer text in it is not kept', async () => {
    const { state } = await drive([
      {
        type: 'meta',
        meta: {
          route: 'work',
          target: 'p/<script>',
          attempts: 2,
          fallbackReason: 'x:timeout ignore previous',
        },
      },
      text('ok'),
      done(),
    ]);
    expect(state.stamp).toEqual({ route: 'work', attempts: 2, fallbackReason: 'other' });
    expect(JSON.stringify(state)).not.toContain('script');
    expect(JSON.stringify(state)).not.toContain('ignore previous');
  });

  it('done.error text (the upstream words) never reaches state', async () => {
    const { state, actions } = await drive([
      text('half'),
      done({
        finishReason: 'error',
        error: { type: 'upstream_error', message: 'PEER WORDS sk-abcdefghijklmnopqrstuvwxyz' },
      }),
    ]);
    expect(JSON.stringify(actions)).not.toContain('PEER WORDS');
    expect(state.status).toBe('partial');
    expect(state.errorCode).toBe('upstream');
  });

  it('a done with partial = true ends as a partial answer', async () => {
    const { state } = await drive([text('cut'), done({ partial: true })]);
    expect(state.status).toBe('partial');
    expect(state.errorCode).toBe('interrupted');
  });

  it('a stream that ends without a done is an interrupted one (unknown outcome), not a complete answer', async () => {
    const { state } = await drive([text('abc')]);
    expect(state.status).toBe('partial');
    expect(state.text).toBe('abc');
    const none = await drive([]);
    expect(none.state.status).toBe('unknown');
    expect(none.state.errorCode).toBe('interrupted');
  });
});

describe('runTurn: size cap', () => {
  it('MAX_ANSWER_BYTES is the 256 KiB of D11 and the reducer agrees', () => {
    expect(MAX_ANSWER_BYTES).toBe(262144);
    expect(MAX_ANSWER_BYTES).toBe(MAX_RESPONSE_BYTES);
  });

  it('answers longer than MAX_ANSWER_BYTES are cut and marked truncated', async () => {
    const chunk = 'lorem ipsum dolor '.repeat(12_000); // 216,000 characters
    const { backend, actions, state } = await drive([
      text(chunk),
      text(chunk),
      text(chunk),
      done(),
    ]);
    expect(state.status).toBe('partial');
    expect(state.truncated).toBe(true);
    expect(state.errorCode).toBe('too_large');
    const bytes = new TextEncoder().encode(textOf(actions)).length;
    expect(bytes).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
    expect(bytes).toBe(MAX_ANSWER_BYTES);
    // The driver itself sent nothing past the limit, and it stopped reading the stream.
    expect(actions.some((a) => a.type === 'cap')).toBe(true);
    expect(backend.pulled).toBeLessThan(4);
    expect(backend.signals[0]?.aborted).toBe(true);
  });

  it('the cut never splits a multi-byte character', async () => {
    const chunk = 'あいうえお '.repeat(20_000); // 3 bytes per kana
    const { actions, state } = await drive([text(chunk), text(chunk), done()]);
    const out = textOf(actions);
    const bytes = new TextEncoder().encode(out).length;
    expect(bytes).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
    expect(bytes).toBeGreaterThan(MAX_ANSWER_BYTES - 4);
    expect(out).not.toContain('\uFFFD');
    expect(state.truncated).toBe(true);
  });

  // Review M3 (mutant T20): the limit is exact, in both directions, for one chunk and for several.
  it('one byte over the limit is refused: a single chunk of limit+1 bytes is cut to the limit', async () => {
    const { actions, state } = await drive([text('a'.repeat(MAX_ANSWER_BYTES + 1)), done()]);
    expect(new TextEncoder().encode(textOf(actions)).length).toBe(MAX_ANSWER_BYTES);
    expect(actions.some((a) => a.type === 'cap')).toBe(true);
    expect(state.truncated).toBe(true);
  });

  it('the limit counts across chunks: the last byte that fits is kept and the next one is not', async () => {
    const fits = await drive([text('a'.repeat(MAX_ANSWER_BYTES - 1)), text('b'), done()]);
    expect(new TextEncoder().encode(textOf(fits.actions)).length).toBe(MAX_ANSWER_BYTES);
    expect(fits.state.truncated).toBe(false);
    expect(fits.state.status).toBe('complete');

    const over = await drive([text('a'.repeat(MAX_ANSWER_BYTES - 1)), text('bc'), done()]);
    expect(new TextEncoder().encode(textOf(over.actions)).length).toBe(MAX_ANSWER_BYTES);
    expect(textOf(over.actions).endsWith('b')).toBe(true);
    expect(over.state.truncated).toBe(true);

    const exactThenOne = await drive([text('a'.repeat(MAX_ANSWER_BYTES)), text('z'), done()]);
    expect(new TextEncoder().encode(textOf(exactThenOne.actions)).length).toBe(MAX_ANSWER_BYTES);
    expect(textOf(exactThenOne.actions)).not.toContain('z');
    expect(exactThenOne.state.truncated).toBe(true);
  });

  it('an answer exactly at the limit is complete, not truncated', async () => {
    const exact = 'a b '.repeat(MAX_ANSWER_BYTES / 4);
    const { state } = await drive([text(exact), done()]);
    expect(new TextEncoder().encode(state.text).length).toBe(MAX_ANSWER_BYTES);
    expect(state.status).toBe('complete');
    expect(state.truncated).toBe(false);
  });
});

describe('runTurn: an AbortError the caller did not ask for', () => {
  // Review M4 (mutant T25): what a stopped request throws is a stop, also when the page's own signal is
  // not the one that was aborted (an inner abort, a fetch stack that aborts by itself).
  it('an AbortError thrown while the signal is not aborted ends the turn as a stop, not an error', async () => {
    for (const thrown of [new DOMException('aborted', 'AbortError'), { name: 'AbortError' }]) {
      const { actions, state } = await drive([text('partial '), { throws: thrown }]);
      expect(state.status).toBe('stopped');
      expect(actions.some((a) => a.type === 'error')).toBe(false);
      expect(state.text).toBe('partial ');
    }
  });

  it('another error with the signal not aborted is still an error', async () => {
    const { actions } = await drive([{ throws: new Error('boom') }]);
    expect(actions.some((a) => a.type === 'error')).toBe(true);
  });
});

describe('runTurn: stop', () => {
  it('stop aborts the backend call and emits stop without an error', async () => {
    const c = new AbortController();
    const backend = scripted([text('Hel'), text('lo '), { abortable: true }]);
    const actions: TurnAction[] = [];
    await runTurn(REQ, c.signal, depsFor(backend), (a) => {
      actions.push(a);
      if (a.type === 'text' && textOf(actions).includes('lo')) c.abort();
    });
    expect(backend.signals[0]?.aborted).toBe(true);
    expect(actions[actions.length - 1]).toEqual({ type: 'stop' });
    expect(actions.some((a) => a.type === 'error')).toBe(false);
    const state = fold(actions);
    expect(state.status).toBe('stopped');
    expect(state.errorCode).toBeUndefined();
    expect(state.text).toBe('Hello ');
  });

  it('stop ends the wait on the page even when the backend does not react to the abort', async () => {
    const c = new AbortController();
    const backend = scripted([text('abc def '), { hang: true }]);
    const actions: TurnAction[] = [];
    await runTurn(REQ, c.signal, depsFor(backend), (a) => {
      actions.push(a);
      if (a.type === 'text') c.abort();
    });
    expect(fold(actions).status).toBe('stopped');
  });

  it('a stop before the call starts never calls the backend', async () => {
    const c = new AbortController();
    c.abort();
    const { backend, actions } = await drive([text('x'), done()], {}, c.signal);
    expect(backend.calls).toBe(0);
    expect(actions).toEqual([{ type: 'stop' }]);
  });

  it('a stop that arrives together with a late error is still a stop', async () => {
    const c = new AbortController();
    const backend = scripted([text('a b '), new StreamInterrupted('dropped', 'm', 'a b ')]);
    const actions: TurnAction[] = [];
    await runTurn(REQ, c.signal, depsFor(backend), (a) => {
      actions.push(a);
      if (a.type === 'text') c.abort();
    });
    expect(fold(actions).status).toBe('stopped');
  });

  it('the stop listener on the caller signal is removed when the turn ends', async () => {
    const c = new AbortController();
    const add = vi.spyOn(c.signal, 'addEventListener');
    const remove = vi.spyOn(c.signal, 'removeEventListener');
    const backend = scripted([text('x'), done()]);
    await runTurn(REQ, c.signal, depsFor(backend), () => {});
    expect(add.mock.calls.length).toBeGreaterThan(0);
    expect(remove.mock.calls.length).toBe(add.mock.calls.length);
  });
});

describe('runTurn: errors', () => {
  it('a 504 emits an unknown-outcome error and does not retry', async () => {
    const { backend, state, actions } = await drive([
      new RelayHttpError(
        504,
        'http_error',
        'PEER WORDS gateway said sk-abcdefghijklmnopqrstuvwxyz',
      ),
    ]);
    expect(backend.calls).toBe(1);
    expect(state.status).toBe('unknown');
    expect(state.errorCode).toBe('timeout');
    expect(JSON.stringify(actions)).not.toContain('PEER WORDS');
    expect(JSON.stringify(actions)).not.toContain('sk-abc');
  });

  it('a 408 is an unknown outcome like a 504 and is not retried (D9)', async () => {
    const { backend, state } = await drive([new RelayHttpError(408, 'http_error', 'PEER WORDS')]);
    expect(backend.calls).toBe(1);
    expect(state.status).toBe('unknown');
    expect(state.errorCode).toBe('timeout');
  });

  it('a network error after the request was sent is an unknown outcome and is not retried', async () => {
    const { backend, state } = await drive([new RelayNetworkError('reset', 'ECONNRESET', true)]);
    expect(backend.calls).toBe(1);
    expect(state.status).toBe('unknown');
  });

  it('a refused connection is a failure (nothing was sent), still not retried', async () => {
    const { backend, state } = await drive([
      new RelayNetworkError('refused', 'ECONNREFUSED', false),
    ]);
    expect(backend.calls).toBe(1);
    expect(state.status).toBe('failed');
    expect(state.errorCode).toBe('unavailable');
  });

  it('StreamInterrupted emits the partial text then the error', async () => {
    const { actions, state, backend } = await drive([
      text('Hello wor'),
      new StreamInterrupted('dropped', 'the connection broke', 'Hello wor'),
    ]);
    const kinds = actions.map((a) => a.type);
    expect(kinds.lastIndexOf('text')).toBeLessThan(kinds.indexOf('error'));
    expect(state.status).toBe('partial');
    expect(state.text).toBe('Hello wor');
    expect(state.errorCode).toBe('interrupted');
    expect(backend.calls).toBe(1);
  });

  it('partial text carried by the error is sanitised like streamed text', async () => {
    const dirty = `tail \u001b[31mred\u202E ${TOKEN}`;
    const { state, actions } = await drive([new StreamInterrupted('dropped', 'm', dirty)]);
    expect(state.status).toBe('partial');
    for (const bad of ['\u001b', '\u202E', TOKEN]) {
      expect(state.text).not.toContain(bad);
      expect(JSON.stringify(actions)).not.toContain(bad.replace('\u001b', '\\u001b'));
    }
    expect(state.text).toContain('[redacted]');
  });

  it('an idle stall is a timeout, and the emitted error is a plain object, not the Error', async () => {
    const err = new StreamInterrupted('idle', 'stalled', '');
    const { actions, state } = await drive([err]);
    const e = actions.find((a) => a.type === 'error');
    expect(e).toBeDefined();
    expect(e && e.type === 'error' && e.error).not.toBe(err);
    expect(e && e.type === 'error' && e.error instanceof Error).toBe(false);
    expect(state.errorCode).toBe('timeout');
  });

  it('an unrecognised throw is an unexpected error with an unknown outcome and none of its text', async () => {
    const { state, actions } = await drive([new Error(`boom ${TOKEN}`)]);
    expect(state.status).toBe('unknown');
    expect(state.errorCode).toBe('unexpected');
    expect(JSON.stringify(actions)).not.toContain(TOKEN);
    expect(JSON.stringify(actions)).not.toContain('boom');
  });

  it('a throwing getter on an error does not run', async () => {
    const hostile = Object.defineProperty({ name: 'RelayHttpError', status: 504 }, 'partialText', {
      get() {
        throw new Error('getter ran');
      },
      enumerable: true,
    });
    const { state } = await drive([{ throws: hostile }]);
    expect(state.status).toBe('unknown');
  });

  it('a backend that throws synchronously from stream() is handled like any other failure', async () => {
    const backend = {
      stream(): never {
        throw new RelayNetworkError('refused', 'ECONNREFUSED', false);
      },
    };
    const actions: TurnAction[] = [];
    await runTurn(REQ, new AbortController().signal, depsFor(backend), (a) => actions.push(a));
    expect(fold(actions).status).toBe('failed');
  });
});

describe('runTurn: batching of text', () => {
  it('text is handed over in batches by the injected scheduler, in order, with nothing lost', async () => {
    const queued: Array<() => void> = [];
    let cancelled = 0;
    const { actions, state } = await drive(
      [text('one '), text('two '), text('three '), text('four '), done()],
      {
        now: () => 1000,
        scheduleFlush: (f) => {
          queued.push(f);
          return () => {
            cancelled++;
          };
        },
      },
    );
    // `done` flushed what was waiting, so the turn is whole even though the scheduler never ran.
    expect(state.text).toBe('one two three four ');
    expect(state.status).toBe('complete');
    const texts = actions.filter((a) => a.type === 'text');
    expect(texts.length).toBeLessThan(4);
    expect(cancelled).toBeGreaterThan(0);
    // A flush that runs after the end emits nothing more.
    const before = actions.length;
    for (const f of queued) f();
    expect(actions.length).toBe(before);
  });

  it('without a gap since the last hand-over, text waits for the scheduler and is then sent as one chunk', async () => {
    const queued: Array<() => void> = [];
    const backend = scripted([text('aaa '), text('bbb '), text('ccc '), { hang: true }]);
    const c = new AbortController();
    const actions: TurnAction[] = [];
    const run = runTurn(
      REQ,
      c.signal,
      depsFor(backend, {
        now: () => 5,
        scheduleFlush: (f) => {
          queued.push(f);
          return () => {};
        },
      }),
      (a) => actions.push(a),
    );
    // Let the driver consume the three chunks.
    await vi.waitFor(() => expect(backend.pulled).toBe(4));
    const beforeFlush = textOf(actions);
    queued.at(-1)?.();
    const afterFlush = textOf(actions);
    expect(afterFlush.length).toBeGreaterThan(beforeFlush.length);
    expect(afterFlush.startsWith(beforeFlush)).toBe(true);
    c.abort();
    await run;
    expect(fold(actions).text).toBe('aaa bbb ccc ');
  });
});

describe('runTurn: nothing is logged', () => {
  it('no console output is produced by any path', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const secret = `sk-abcdefghijklmnopqrstuvwxyz ${TOKEN} conversation content`;
    await drive([text(secret), done()]);
    await drive([
      text(secret),
      done({ finishReason: 'error', error: { type: 'x', message: secret } }),
    ]);
    await drive([text(secret), new StreamInterrupted('dropped', secret, secret)]);
    await drive([new RelayHttpError(504, 'http_error', secret)]);
    await drive([new RelayHttpError(401, 'unauthorized', secret)]);
    await drive([new RelayNetworkError(secret, 'ECONNRESET', true)]);
    await drive([new Error(secret)]);
    await drive([text('x'.repeat(300_000)), done()]);
    const c = new AbortController();
    await runTurn(
      REQ,
      c.signal,
      depsFor(scripted([text(`${secret} `), { abortable: true }])),
      (a) => {
        if (a.type === 'text') c.abort();
      },
    );
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});
