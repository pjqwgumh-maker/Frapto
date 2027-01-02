// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { MANUAL_SOURCE_MARK, manualSource } from './manualSource';
import { isManualSource, SourceError } from './source';

describe('manualSource (web mode only)', () => {
  it('manualSource accepts only loopback urls', async () => {
    const src = manualSource();
    for (const bad of [
      'http://example.com:4141',
      'http://192.168.0.5:4141',
      'https://127.0.0.1:4141',
      'http://[::1]:4141',
      'http://user:pw@127.0.0.1:4141',
      'http://127.0.0.1:1/?token=x',
      'nonsense',
    ]) {
      expect(src.set(bad, 'tok').ok, bad).toBe(false);
    }
    await expect(src.read()).rejects.toBeInstanceOf(SourceError);
    expect(src.set('http://127.0.0.1:4141', 'tok')).toEqual({ ok: true });
    expect((await src.read()).baseUrl).toBe('http://127.0.0.1:4141');
    expect(src.set('http://localhost:9/', 'tok').ok).toBe(true);
  });

  it('a refusal is a fixed code that never echoes the address or the token', () => {
    const r = manualSource().set('http://secret-host.example/?a=SECRETQ', 'SECRETTOKEN');
    expect(r).toEqual({ ok: false, reason: 'host' });
    expect(JSON.stringify(r)).not.toContain('secret');
    expect(JSON.stringify(r)).not.toContain('SECRET');
    expect(manualSource().set('http://127.0.0.1:1', '   ')).toEqual({ ok: false, reason: 'token' });
  });

  it('keeps the token in memory only, wrapped in Secret', async () => {
    const token = 'tok-SECRET-memory-only';
    const src = manualSource();
    expect(src.set('http://127.0.0.1:4141', ` ${token} `).ok).toBe(true);
    const got = await src.read();
    expect(got.token.reveal()).toBe(token);
    expect(String(got.token)).toBe('[redacted]');
    expect(JSON.stringify(got)).not.toContain(token);
    expect(JSON.stringify(src)).not.toContain(token);
    const jar = [
      ...Object.entries(localStorage),
      ...Object.entries(sessionStorage),
      document.cookie,
      location.href,
      location.hash,
    ].join('|');
    expect(jar).not.toContain(token);
  });

  it('a refused set() leaves the previous details untouched, and lastUrl never holds the token', async () => {
    const src = manualSource();
    expect(src.lastUrl()).toBeUndefined();
    src.set('http://127.0.0.1:1/', 't1');
    expect(src.set('http://evil.example', 't2').ok).toBe(false);
    expect((await src.read()).baseUrl).toBe('http://127.0.0.1:1');
    expect((await src.read()).token.reveal()).toBe('t1');
    expect(src.lastUrl()).toBe('http://127.0.0.1:1');
  });

  it('has no start (nothing is launched from a web page) and is recognised by isManualSource', () => {
    const src = manualSource();
    expect(src.start).toBeUndefined();
    expect(src.kind).toBe('manual');
    expect(isManualSource(src)).toBe(true);
    expect(MANUAL_SOURCE_MARK).toBe(src.mark);
    expect(isManualSource({ kind: 'manual', read: () => Promise.reject(new Error('x')) })).toBe(
      false,
    );
  });
});
