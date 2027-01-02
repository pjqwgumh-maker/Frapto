// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { parseLoopbackUrl, SOURCE_ERROR_CODES, SourceError } from './source';

describe('parseLoopbackUrl', () => {
  it.each([
    ['http://127.0.0.1:4141', 'http://127.0.0.1:4141'],
    ['http://localhost:8080/', 'http://localhost:8080'],
    ['  http://127.0.0.1:1  ', 'http://127.0.0.1:1'],
  ])('accepts %s', (input, base) => {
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
  ])('refuses %s (%s)', (input, reason) => {
    expect(parseLoopbackUrl(input)).toEqual({ ok: false, reason });
  });

  it('a refusal is a fixed code and never echoes the input', () => {
    const r = parseLoopbackUrl('http://secret-host.example/?token=xyz');
    expect(JSON.stringify(r)).not.toContain('secret');
    expect(JSON.stringify(r)).not.toContain('xyz');
  });
});

describe('SourceError', () => {
  it('carries a code from the closed list and a fixed message, and nothing else', () => {
    expect([...SOURCE_ERROR_CODES]).toEqual([
      'not_found',
      'auth',
      'start_failed',
      'timeout',
      'invalid',
      'unavailable',
    ]);
    for (const code of SOURCE_ERROR_CODES) {
      const e = new SourceError(code);
      expect(e).toBeInstanceOf(Error);
      expect(e.code).toBe(code);
      expect(e.message).toBe(`relay connection: ${code}`);
      expect(e.cause).toBeUndefined();
    }
  });
});
