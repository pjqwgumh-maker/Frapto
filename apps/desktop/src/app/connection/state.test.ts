// SPDX-License-Identifier: Apache-2.0
import { Secret, type ConnectionInfo } from '@frapto/api-client';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { connectionReducer, connectionInfo, initialConnState, isStaleState } from './state';
import type { ConnState } from './state';

const TOKEN = 'frl_TOKEN_state_test_4711';
const info = (token = TOKEN, baseUrl = 'http://127.0.0.1:4141'): ConnectionInfo => ({
  baseUrl,
  token: new Secret(token),
  mode: 'attached',
  owned: false,
});

describe('connection reducer', () => {
  it('starts discovering and goes online with a connecting stream', () => {
    expect(initialConnState).toEqual({ kind: 'discovering' });
    expect(connectionReducer(initialConnState, { type: 'online', info: info() })).toMatchObject({
      kind: 'online',
      stream: { state: 'connecting' },
    });
  });

  it('discovering to relay_missing, with an optional fixed reason', () => {
    expect(connectionReducer(initialConnState, { type: 'missing' })).toEqual({
      kind: 'relay_missing',
    });
    for (const reason of ['origin', 'start_failed', 'timeout'] as const) {
      expect(connectionReducer(initialConnState, { type: 'missing', reason })).toEqual({
        kind: 'relay_missing',
        reason,
      });
    }
  });

  it('goes online to lost to online on stream status, keeping the last good details', () => {
    const i = info();
    let s: ConnState = connectionReducer(initialConnState, { type: 'online', info: i });
    s = connectionReducer(s, { type: 'stream', status: { state: 'open' }, now: 1 });
    expect(s).toMatchObject({ kind: 'online', stream: { state: 'open' } });
    s = connectionReducer(s, { type: 'stream', status: { state: 'relay_down' }, now: 1000 });
    expect(s).toEqual({ kind: 'lost', since: 1000, lastGood: i });
    // a later relay_down does not move "since"
    s = connectionReducer(s, { type: 'stream', status: { state: 'relay_down' }, now: 9000 });
    expect(s).toMatchObject({ kind: 'lost', since: 1000 });
    // reconnecting keeps it lost; only `open` brings it back
    s = connectionReducer(s, {
      type: 'stream',
      status: { state: 'reconnecting', attempt: 1, nextInMs: 250 },
      now: 9001,
    });
    expect(s.kind).toBe('lost');
    s = connectionReducer(s, { type: 'stream', status: { state: 'open' }, now: 9002 });
    expect(s).toMatchObject({ kind: 'online', info: i, stream: { state: 'open' } });
  });

  it('a reconnecting stream on an online connection is stale, not lost', () => {
    let s: ConnState = connectionReducer(initialConnState, { type: 'online', info: info() });
    s = connectionReducer(s, {
      type: 'stream',
      status: { state: 'reconnecting', attempt: 1, nextInMs: 250 },
      now: 1,
    });
    expect(s).toMatchObject({ kind: 'online', stream: { state: 'reconnecting' } });
    expect(isStaleState(s)).toBe(true);
    expect(isStaleState({ kind: 'lost', since: 1, lastGood: info() })).toBe(true);
    expect(isStaleState({ kind: 'online', info: info(), stream: { state: 'open' } })).toBe(false);
    expect(isStaleState(initialConnState)).toBe(false);
  });

  it('protocol_error is a lost connection; auth_failed from the stream is terminal until a new discovery', () => {
    expect(
      connectionReducer(
        { kind: 'online', info: info(), stream: { state: 'open' } },
        { type: 'stream', status: { state: 'protocol_error' }, now: 3 },
      ).kind,
    ).toBe('lost');
    let s: ConnState = connectionReducer(
      { kind: 'online', info: info(), stream: { state: 'open' } },
      { type: 'stream', status: { state: 'auth_failed' }, now: 1 },
    );
    expect(s).toEqual({ kind: 'auth_failed' });
    s = connectionReducer(s, { type: 'stream', status: { state: 'open' }, now: 2 });
    expect(s).toEqual({ kind: 'auth_failed' });
    expect(connectionReducer(s, { type: 'discovering' })).toEqual({ kind: 'discovering' });
  });

  it('stream noise before a connection exists changes nothing', () => {
    for (const s of [initialConnState, { kind: 'relay_missing' } as ConnState]) {
      expect(
        connectionReducer(s, { type: 'stream', status: { state: 'relay_down' }, now: 1 }),
      ).toBe(s);
    }
  });

  it('refreshed swaps the details without leaving lost or online', () => {
    const a = info('a');
    const b = info('b', 'http://127.0.0.1:2');
    expect(
      connectionReducer({ kind: 'lost', since: 5, lastGood: a }, { type: 'refreshed', info: b }),
    ).toEqual({ kind: 'lost', since: 5, lastGood: b });
    const on: ConnState = { kind: 'online', info: a, stream: { state: 'open' } };
    expect(connectionReducer(on, { type: 'refreshed', info: b })).toEqual({ ...on, info: b });
    expect(connectionReducer({ kind: 'relay_missing' }, { type: 'refreshed', info: b })).toEqual({
      kind: 'relay_missing',
    });
  });

  it('connectionInfo gives the details of an online or lost connection and nothing otherwise', () => {
    const i = info();
    expect(connectionInfo({ kind: 'online', info: i, stream: { state: 'open' } })).toBe(i);
    expect(connectionInfo({ kind: 'lost', since: 1, lastGood: i })).toBe(i);
    expect(connectionInfo({ kind: 'discovering' })).toBeUndefined();
    expect(connectionInfo({ kind: 'relay_missing' })).toBeUndefined();
    expect(connectionInfo({ kind: 'auth_failed' })).toBeUndefined();
  });
});

describe('the token inside a connection state', () => {
  const states: ConnState[] = [
    { kind: 'online', info: info(), stream: { state: 'open' } },
    { kind: 'lost', since: 1, lastGood: info() },
  ];

  it('the token is wrapped in Secret and masked by String(), JSON.stringify and util.inspect', () => {
    for (const s of states) {
      const i = connectionInfo(s)!;
      expect(i.token).toBeInstanceOf(Secret);
      expect(String(i.token)).toBe('[redacted]');
      expect(`${i.token}`).toBe('[redacted]');
      for (const text of [
        JSON.stringify(s),
        JSON.stringify(i),
        inspect(s, { depth: null }),
        inspect(i, { depth: null, showHidden: true }),
        String(JSON.stringify({ s })),
      ]) {
        expect(text).not.toContain(TOKEN);
      }
      // Not an own enumerable property either.
      expect(Object.values(i.token)).toEqual([]);
      expect(Object.keys(i.token)).toEqual([]);
    }
  });

  it('the reducer never copies the token out of its wrapper', () => {
    let s: ConnState = connectionReducer(initialConnState, { type: 'online', info: info() });
    s = connectionReducer(s, { type: 'stream', status: { state: 'relay_down' }, now: 1 });
    s = connectionReducer(s, { type: 'refreshed', info: info() });
    expect(JSON.stringify(s)).not.toContain(TOKEN);
    expect(inspect(s, { depth: null })).not.toContain(TOKEN);
  });
});
