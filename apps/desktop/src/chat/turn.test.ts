// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { RelayHttpError, RelayNetworkError, StreamInterrupted } from '@frapto/relay-client/browser';
import {
  IDLE_TURN,
  MAX_RESPONSE_BYTES,
  isTerminal,
  turnReducer,
  type TurnAction,
  type TurnState,
} from './turn';

const run = (actions: TurnAction[], from: TurnState = IDLE_TURN): TurnState =>
  actions.reduce(turnReducer, from);
const text = (chunk: string): TurnAction => ({ type: 'text', chunk });
const bytes = (s: string): number => new TextEncoder().encode(s).length;

describe('turnReducer: the normal path', () => {
  it('send moves idle to waiting and clears text', () => {
    const s = turnReducer(IDLE_TURN, { type: 'send' });
    expect(s).toEqual({ status: 'waiting', text: '', truncated: false });
    const after = run([
      { type: 'send' },
      text('old'),
      { type: 'done', finishReason: 'stop', partial: false },
      { type: 'send' },
    ]);
    expect(after).toEqual({ status: 'waiting', text: '', truncated: false });
    expect(after.stamp).toBeUndefined();
    expect(after.errorCode).toBeUndefined();
  });

  it('meta records the stamp and keeps the status', () => {
    const s = run([
      { type: 'send' },
      { type: 'meta', stamp: { route: 'frapto/auto', attempts: 2 } },
    ]);
    expect(s.status).toBe('waiting');
    expect(s.stamp).toEqual({ route: 'frapto/auto', attempts: 2 });
  });

  it('first text moves waiting to streaming', () => {
    const s = run([{ type: 'send' }, text('Hel')]);
    expect(s).toMatchObject({ status: 'streaming', text: 'Hel' });
    expect(turnReducer(s, text('lo')).text).toBe('Hello');
  });

  it('an empty chunk does not start streaming', () => {
    expect(run([{ type: 'send' }, text('')]).status).toBe('waiting');
  });

  it('done with a normal finish becomes complete and keeps the text and the stamp', () => {
    const s = run([
      { type: 'send' },
      { type: 'meta', stamp: { route: 'r' } },
      text('Hi'),
      { type: 'done', finishReason: 'stop', partial: false },
    ]);
    expect(s).toEqual({ status: 'complete', text: 'Hi', stamp: { route: 'r' }, truncated: false });
  });

  it('done before any text (an empty answer) is complete, not streaming', () => {
    const s = run([{ type: 'send' }, { type: 'done', finishReason: 'stop', partial: false }]);
    expect(s).toMatchObject({ status: 'complete', text: '' });
  });

  it('done with partial true becomes partial and keeps the text', () => {
    const s = run([
      { type: 'send' },
      text('Half an ans'),
      { type: 'done', finishReason: 'error', partial: true },
    ]);
    expect(s).toMatchObject({ status: 'partial', text: 'Half an ans', errorCode: 'interrupted' });
  });

  it('a non-partial done with finishReason error still is not complete', () => {
    const s = run([
      { type: 'send' },
      text('x'),
      { type: 'done', finishReason: 'error', partial: false },
    ]);
    expect(s.status).toBe('partial');
    const empty = run([{ type: 'send' }, { type: 'done', finishReason: 'error', partial: false }]);
    expect(empty).toMatchObject({ status: 'failed', errorCode: 'upstream' });
  });

  it('a done that ended for length or content_filter is complete', () => {
    for (const finishReason of ['length', 'content_filter', 'other']) {
      expect(
        run([{ type: 'send' }, text('x'), { type: 'done', finishReason, partial: false }]).status,
      ).toBe('complete');
    }
  });
});

describe('turnReducer: stop', () => {
  it('stop during streaming becomes stopped and keeps the text', () => {
    const s = run([{ type: 'send' }, text('abc'), { type: 'stop' }]);
    expect(s).toMatchObject({ status: 'stopped', text: 'abc' });
    expect(s.errorCode).toBeUndefined();
  });

  it('stop while waiting becomes stopped with no text', () => {
    expect(run([{ type: 'send' }, { type: 'stop' }])).toMatchObject({
      status: 'stopped',
      text: '',
    });
  });

  it('AbortError from the caller maps to stopped not failed', () => {
    const s = run([
      { type: 'send' },
      text('abc'),
      { type: 'error', error: new DOMException('aborted', 'AbortError') },
    ]);
    expect(s).toMatchObject({ status: 'stopped', text: 'abc' });
    expect(s.errorCode).toBeUndefined();
  });

  it('stop after the turn ended changes nothing', () => {
    const done = run([
      { type: 'send' },
      text('a'),
      { type: 'done', finishReason: 'stop', partial: false },
    ]);
    expect(turnReducer(done, { type: 'stop' })).toBe(done);
    expect(turnReducer(IDLE_TURN, { type: 'stop' })).toBe(IDLE_TURN);
  });
});

describe('turnReducer: errors', () => {
  it('RelayHttpError 504 is unknown outcome and status unknown', () => {
    const s = run([
      { type: 'send' },
      { type: 'error', error: new RelayHttpError(504, 'http_error', 'x') },
    ]);
    expect(s).toMatchObject({ status: 'unknown', errorCode: 'timeout', text: '' });
  });

  it('RelayNetworkError is unknown outcome', () => {
    const s = run([
      { type: 'send' },
      { type: 'error', error: new RelayNetworkError('reset', 'ECONNRESET', true) },
    ]);
    expect(s).toMatchObject({ status: 'unknown', errorCode: 'interrupted' });
  });

  it('a refused connection is a failure with a known outcome', () => {
    const s = run([
      { type: 'send' },
      { type: 'error', error: new RelayNetworkError('refused', 'ECONNREFUSED', false) },
    ]);
    expect(s).toMatchObject({ status: 'failed', errorCode: 'unavailable' });
  });

  it('401 maps to auth and status failed', () => {
    const s = run([
      { type: 'send' },
      { type: 'error', error: new RelayHttpError(401, 'unauthorized', 'no') },
    ]);
    expect(s).toMatchObject({ status: 'failed', errorCode: 'auth' });
  });

  it('StreamInterrupted keeps partialText and becomes partial with interrupted', () => {
    const s = run([
      { type: 'send' },
      text('abc'),
      { type: 'error', error: new StreamInterrupted('dropped', 'm', 'abcdef') },
    ]);
    expect(s).toMatchObject({ status: 'partial', errorCode: 'interrupted', text: 'abcdef' });
  });

  it('StreamInterrupted never shortens text that already arrived', () => {
    const s = run([
      { type: 'send' },
      text('abcdef'),
      { type: 'error', error: new StreamInterrupted('idle', 'm', 'abc') },
    ]);
    expect(s).toMatchObject({ status: 'partial', errorCode: 'timeout', text: 'abcdef' });
  });

  it('StreamInterrupted with nothing received is an unknown outcome, not a partial answer', () => {
    const s = run([
      { type: 'send' },
      { type: 'error', error: new StreamInterrupted('first_byte', 'm') },
    ]);
    expect(s).toMatchObject({ status: 'unknown', errorCode: 'timeout', text: '' });
  });

  it('an unrecognised error maps to unexpected and never carries the message', () => {
    const s = run([{ type: 'send' }, { type: 'error', error: new Error('secret sk-LEAK') }]);
    expect(s).toMatchObject({ status: 'unknown', errorCode: 'unexpected' });
    expect(JSON.stringify(s)).not.toContain('LEAK');
  });

  it('error text from the peer is never copied into state', () => {
    const peer = 'PEER-TEXT <img src=x onerror=1> Bearer sk-ABC';
    const errs = [
      new RelayHttpError(503, 'all_targets_failed', peer, [{ target: peer, class: peer }]),
      new RelayHttpError(401, 'unauthorized', peer),
      new RelayNetworkError(peer, peer, true),
      Object.assign(new Error(peer), { cause: peer, stack: peer }),
    ];
    for (const error of errs) {
      const s = run([{ type: 'send' }, { type: 'error', error }]);
      const all = JSON.stringify(s) + Object.values(s).map(String).join('|');
      expect(all).not.toContain('PEER-TEXT');
      expect(all).not.toContain('sk-ABC');
      expect(Object.keys(s).sort()).toEqual(['errorCode', 'status', 'text', 'truncated']);
    }
  });

  it('an error keeps the stamp that the headers gave', () => {
    const s = run([
      { type: 'send' },
      { type: 'meta', stamp: { route: 'r', attempts: 3 } },
      { type: 'error', error: new RelayHttpError(504, 'http_error', 'x') },
    ]);
    expect(s.stamp).toEqual({ route: 'r', attempts: 3 });
  });
});

describe('turnReducer: the response cap', () => {
  it('cap action truncates and marks partial with truncated true', () => {
    const s = run([{ type: 'send' }, text('a'.repeat(MAX_RESPONSE_BYTES + 100)), { type: 'cap' }]);
    expect(s).toMatchObject({ status: 'partial', truncated: true, errorCode: 'too_large' });
    expect(bytes(s.text)).toBe(MAX_RESPONSE_BYTES);
  });

  it('cap never splits a multi-byte character', () => {
    // 3-byte characters: the limit is not a multiple of 3, so the last character has to go.
    const s = run([{ type: 'send' }, text('あ'.repeat(MAX_RESPONSE_BYTES)), { type: 'cap' }]);
    expect(bytes(s.text)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(bytes(s.text)).toBe(Math.floor(MAX_RESPONSE_BYTES / 3) * 3);
    expect(s.text).toBe('あ'.repeat(Math.floor(MAX_RESPONSE_BYTES / 3)));
    // an astral character is a surrogate pair: never cut between the halves
    const emoji = run([
      { type: 'send' },
      text('x'.repeat(MAX_RESPONSE_BYTES - 2) + '😀😀'),
      { type: 'cap' },
    ]);
    expect(emoji.text).toBe('x'.repeat(MAX_RESPONSE_BYTES - 2));
    expect(/[\uD800-\uDBFF]$/.test(emoji.text)).toBe(false);
  });

  it('text that would pass the cap is cut at the cap by the reducer itself', () => {
    const big = 'a'.repeat(MAX_RESPONSE_BYTES - 1);
    const s = run([{ type: 'send' }, text(big), text('bcd')]);
    expect(s).toMatchObject({ status: 'partial', truncated: true, errorCode: 'too_large' });
    expect(s.text).toBe(big + 'b');
  });

  it('text exactly at the cap is kept whole and keeps streaming', () => {
    const s = run([{ type: 'send' }, text('a'.repeat(MAX_RESPONSE_BYTES))]);
    expect(s).toMatchObject({ status: 'streaming', truncated: false });
    expect(bytes(s.text)).toBe(MAX_RESPONSE_BYTES);
  });

  it('once truncated, later text, done and error do not change the result', () => {
    const capped = run([{ type: 'send' }, text('a'.repeat(MAX_RESPONSE_BYTES + 1))]);
    expect(capped.status).toBe('partial');
    expect(turnReducer(capped, text('more'))).toBe(capped);
    expect(turnReducer(capped, { type: 'done', finishReason: 'stop', partial: false })).toBe(
      capped,
    );
    expect(turnReducer(capped, { type: 'error', error: new Error('x') })).toBe(capped);
  });

  it('a cap with nothing to cut still marks the turn partial and truncated', () => {
    const s = run([{ type: 'send' }, text('short'), { type: 'cap' }]);
    expect(s).toMatchObject({ status: 'partial', truncated: true, text: 'short' });
  });
});

describe('turnReducer: sequencing guards', () => {
  it('ignores actions that make no sense in the current state', () => {
    expect(turnReducer(IDLE_TURN, text('x'))).toBe(IDLE_TURN);
    expect(turnReducer(IDLE_TURN, { type: 'meta', stamp: {} })).toBe(IDLE_TURN);
    expect(turnReducer(IDLE_TURN, { type: 'done', finishReason: 'stop', partial: false })).toBe(
      IDLE_TURN,
    );
    expect(turnReducer(IDLE_TURN, { type: 'error', error: new Error('x') })).toBe(IDLE_TURN);
    expect(turnReducer(IDLE_TURN, { type: 'cap' })).toBe(IDLE_TURN);
  });

  it('a second send while a turn is running does not reset it', () => {
    const running = run([{ type: 'send' }, text('abc')]);
    expect(turnReducer(running, { type: 'send' })).toBe(running);
    const waiting = turnReducer(IDLE_TURN, { type: 'send' });
    expect(turnReducer(waiting, { type: 'send' })).toBe(waiting);
  });

  it('a late chunk after the turn ended is dropped', () => {
    const stopped = run([{ type: 'send' }, text('a'), { type: 'stop' }]);
    expect(turnReducer(stopped, text('late'))).toBe(stopped);
    expect(turnReducer(stopped, { type: 'done', finishReason: 'stop', partial: false })).toBe(
      stopped,
    );
    expect(turnReducer(stopped, { type: 'error', error: new Error('x') })).toBe(stopped);
  });

  it('a new send is allowed after any end state', () => {
    const ends: TurnAction[][] = [
      [{ type: 'done', finishReason: 'stop', partial: false }],
      [{ type: 'done', finishReason: 'error', partial: true }],
      [{ type: 'stop' }],
      [{ type: 'error', error: new RelayHttpError(504, 'http_error', 'x') }],
      [{ type: 'error', error: new RelayHttpError(401, 'unauthorized', 'x') }],
    ];
    for (const end of ends) {
      const ended = run([{ type: 'send' }, text('x'), ...end]);
      expect(isTerminal(ended.status)).toBe(true);
      expect(turnReducer(ended, { type: 'send' })).toEqual({
        status: 'waiting',
        text: '',
        truncated: false,
      });
    }
  });

  it('does not mutate its input and is deterministic', () => {
    const before = Object.freeze({ ...run([{ type: 'send' }, text('a')]) });
    const a = turnReducer(before, text('b'));
    const b = turnReducer(before, text('b'));
    expect(a).toEqual(b);
    expect(before.text).toBe('a');
  });
});
