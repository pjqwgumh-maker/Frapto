// SPDX-License-Identifier: Apache-2.0
import { Secret, type ConnectionInfo } from '@frapto/api-client';
import { describe, expect, it, vi } from 'vitest';
import { manualSource, parseLoopbackUrl } from './manualSource';
import { connectionReducer, initialConnState, type ConnState } from './state';
import { tauriSource } from './tauriSource';

const info = (token = 'tok-AAA'): ConnectionInfo => ({
  baseUrl: 'http://127.0.0.1:4141',
  token: new Secret(token),
});

describe('connection reducer', () => {
  it('moves discovering → online on a healthy source', () => {
    expect(initialConnState).toEqual({ kind: 'discovering' });
    const s = connectionReducer(initialConnState, { type: 'online', info: info() });
    expect(s).toMatchObject({ kind: 'online', stream: { state: 'connecting' } });
  });

  it('discovering → relay_missing when no connection details exist', () => {
    expect(connectionReducer(initialConnState, { type: 'missing' })).toEqual({
      kind: 'relay_missing',
    });
  });

  it('online → lost when the stream reports relay_down, keeping lastGood', () => {
    const i = info();
    let s: ConnState = connectionReducer(initialConnState, { type: 'online', info: i });
    s = connectionReducer(s, { type: 'stream', status: { state: 'open' }, now: 1 });
    expect(s).toMatchObject({ kind: 'online', stream: { state: 'open' } });
    s = connectionReducer(s, { type: 'stream', status: { state: 'relay_down' }, now: 1000 });
    expect(s).toEqual({ kind: 'lost', since: 1000, lastGood: i });
    // a later relay_down does not move "since"
    s = connectionReducer(s, { type: 'stream', status: { state: 'relay_down' }, now: 9000 });
    expect(s).toMatchObject({ kind: 'lost', since: 1000 });
  });

  it('stays lost while reconnecting and returns to online on open', () => {
    const i = info();
    let s: ConnState = { kind: 'lost', since: 5, lastGood: i };
    s = connectionReducer(s, {
      type: 'stream',
      status: { state: 'reconnecting', attempt: 1, nextInMs: 250 },
      now: 6,
    });
    expect(s.kind).toBe('lost');
    s = connectionReducer(s, { type: 'stream', status: { state: 'open' }, now: 7 });
    expect(s).toMatchObject({ kind: 'online', info: i, stream: { state: 'open' } });
  });

  it('a reconnecting stream on an online connection is kept as online (stale, not lost)', () => {
    let s: ConnState = connectionReducer(initialConnState, { type: 'online', info: info() });
    s = connectionReducer(s, {
      type: 'stream',
      status: { state: 'reconnecting', attempt: 1, nextInMs: 250 },
      now: 1,
    });
    expect(s).toMatchObject({ kind: 'online', stream: { state: 'reconnecting' } });
  });

  it('refreshed swaps the connection details without leaving lost or online', () => {
    const a = { baseUrl: 'http://127.0.0.1:1', token: new Secret('a') };
    const b = { baseUrl: 'http://127.0.0.1:2', token: new Secret('b') };
    expect(
      connectionReducer({ kind: 'lost', since: 5, lastGood: a }, { type: 'refreshed', info: b }),
    ).toEqual({
      kind: 'lost',
      since: 5,
      lastGood: b,
    });
    const on: ConnState = { kind: 'online', info: a, stream: { state: 'open' } };
    expect(connectionReducer(on, { type: 'refreshed', info: b })).toEqual({ ...on, info: b });
    expect(connectionReducer({ kind: 'relay_missing' }, { type: 'refreshed', info: b })).toEqual({
      kind: 'relay_missing',
    });
  });

  it('auth_failed after a failed refresh', () => {
    let s: ConnState = connectionReducer(initialConnState, { type: 'online', info: info() });
    s = connectionReducer(s, { type: 'stream', status: { state: 'auth_failed' }, now: 1 });
    expect(s).toEqual({ kind: 'auth_failed' });
    // stream noise cannot leave auth_failed; only a new discovery can
    s = connectionReducer(s, { type: 'stream', status: { state: 'open' }, now: 2 });
    expect(s).toEqual({ kind: 'auth_failed' });
    expect(connectionReducer(s, { type: 'discovering' })).toEqual({ kind: 'discovering' });
  });

  it('protocol_error is treated as a lost connection', () => {
    const s = connectionReducer(
      { kind: 'online', info: info(), stream: { state: 'open' } },
      { type: 'stream', status: { state: 'protocol_error' }, now: 3 },
    );
    expect(s.kind).toBe('lost');
  });
});

describe('manual source', () => {
  it.each([
    ['http://127.0.0.1:4141', 'http://127.0.0.1:4141'],
    ['http://localhost:8080/', 'http://localhost:8080'],
  ])('accepts loopback %s', (input, base) => {
    expect(parseLoopbackUrl(input)).toEqual({ ok: true, baseUrl: base });
  });

  it.each([
    ['http://example.com:4141', 'host'],
    ['http://192.168.0.5:4141', 'host'],
    ['http://127.0.0.1.evil.com', 'host'],
    ['http://0.0.0.0:4141', 'host'],
    ['https://localhost', 'scheme'],
    ['https://127.0.0.1:4141', 'scheme'],
    ['http://[::1]:4141', 'ipv6'],
    ['ftp://127.0.0.1', 'scheme'],
    ['file:///etc/passwd', 'scheme'],
    ['http://user:pw@127.0.0.1:4141', 'credentials'],
    ['http://127.0.0.1:4141/?token=abc', 'query'],
    ['http://127.0.0.1:4141/#abc', 'query'],
    ['not a url', 'invalid'],
    ['', 'invalid'],
  ])('manual source rejects non-loopback URLs: %s (%s)', (input, reason) => {
    expect(parseLoopbackUrl(input)).toEqual({ ok: false, reason });
  });

  it('the rejection never echoes the input', () => {
    const r = parseLoopbackUrl('http://secret-host.example/?token=xyz');
    expect(JSON.stringify(r)).not.toContain('secret');
    expect(JSON.stringify(r)).not.toContain('xyz');
  });

  it('keeps the token in memory only', async () => {
    const token = 'tok-SECRET-memory-only';
    const src = manualSource();
    await expect(src.get()).rejects.toThrow();
    const r = src.set('http://127.0.0.1:4141', token);
    expect(r.ok).toBe(true);
    const got = await src.get();
    expect(got.token.reveal()).toBe(token);
    expect(String(got.token)).toBe('[redacted]');
    expect(JSON.stringify(got)).not.toContain(token);
    const jar = [
      ...Object.entries(localStorage),
      ...Object.entries(sessionStorage),
      document.cookie,
      location.href,
      location.hash,
    ].join('|');
    expect(jar).not.toContain(token);
  });

  it('set() with a bad URL leaves the previous details untouched', async () => {
    const src = manualSource();
    src.set('http://127.0.0.1:1', 't1');
    expect(src.set('http://evil.example', 't2').ok).toBe(false);
    expect((await src.get()).baseUrl).toBe('http://127.0.0.1:1');
  });

  it('remembers the last accepted address (not the token) so a gate can offer it again', () => {
    const src = manualSource();
    expect(src.lastUrl()).toBeUndefined();
    src.set('http://127.0.0.1:5555/', 'tok-1');
    expect(src.lastUrl()).toBe('http://127.0.0.1:5555');
    src.set('http://evil.example', 'tok-2');
    expect(src.lastUrl()).toBe('http://127.0.0.1:5555');
    expect(JSON.stringify(src.lastUrl())).not.toContain('tok-');
  });

  it('an empty token is rejected', () => {
    expect(manualSource().set('http://127.0.0.1:1', '  ')).toEqual({ ok: false, reason: 'token' });
  });
});

describe('tauri source', () => {
  it('reads relay_connection once and wraps the token in Secret', async () => {
    const invoke = vi.fn().mockResolvedValue({
      base_url: 'http://127.0.0.1:4141',
      token: 'tok-from-relay-json',
      mode: 'daemon',
      owned: true,
    });
    const src = tauriSource(invoke);
    const a = await src.get();
    await src.get();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('relay_connection');
    expect(a).toMatchObject({ baseUrl: 'http://127.0.0.1:4141', mode: 'daemon', owned: true });
    expect(String(a.token)).toBe('[redacted]');
  });

  it('refresh() calls relay_reconnect and replaces the cached details', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({
        base_url: 'http://127.0.0.1:1',
        token: 'old',
        mode: 'daemon',
        owned: false,
      })
      .mockResolvedValueOnce({
        base_url: 'http://127.0.0.1:2',
        token: 'new',
        mode: 'daemon',
        owned: false,
      });
    const src = tauriSource(invoke);
    await src.get();
    const r = await src.refresh();
    expect(invoke).toHaveBeenLastCalledWith('relay_reconnect');
    expect(r.token.reveal()).toBe('new');
    expect((await src.get()).baseUrl).toBe('http://127.0.0.1:2');
  });

  it('a failed read is not cached and a malformed answer is rejected', async () => {
    const invoke = vi
      .fn()
      .mockRejectedValueOnce(new Error('C:\\Users\\x\\relay.json missing'))
      .mockResolvedValueOnce({ base_url: 'http://127.0.0.1:1', token: 't' });
    const src = tauriSource(invoke);
    await expect(src.get()).rejects.toThrow();
    await expect(src.get()).resolves.toBeTruthy();
    const bad = tauriSource(
      vi.fn().mockResolvedValue({ base_url: 'http://example.com', token: 't' }),
    );
    await expect(bad.get()).rejects.toThrow();
  });

  it('the error from a failed invoke does not carry the underlying detail', async () => {
    const src = tauriSource(vi.fn().mockRejectedValue(new Error('/home/u/.frapto/relay.json')));
    await expect(src.get()).rejects.toThrow(/^(?!.*relay\.json).*$/);
  });
});
