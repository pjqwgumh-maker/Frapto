// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { hasCredentialLiterals } from './literals';

describe('hasCredentialLiterals', () => {
  it('is false for references and plain settings', () => {
    expect(
      hasCredentialLiterals('version = 1\nkeys = ["keychain:g", "env:G_KEY", "file:/k"]\n'),
    ).toBe(false);
    expect(hasCredentialLiterals('[server]\nlisten = "127.0.0.1:4141"\n')).toBe(false);
    expect(hasCredentialLiterals('base_url = "https://api.groq.com/openai/v1"\n')).toBe(false);
    expect(hasCredentialLiterals('# keys = ["sk-abcdef"]\n')).toBe(false);
    expect(hasCredentialLiterals('headers = { Authorization = "env:AUTH" }\n')).toBe(false);
  });
  it('finds a key typed into keys, on one line or many', () => {
    expect(hasCredentialLiterals('keys = ["sk-abcdefabcdef"]\n')).toBe(true);
    expect(hasCredentialLiterals('keys = [\n  "keychain:a",\n  "gsk_abcdef",\n]\n')).toBe(true);
  });
  it('finds credential-looking header and secret values', () => {
    expect(hasCredentialLiterals('headers = { Authorization = "Bearer abc123" }\n')).toBe(true);
    expect(hasCredentialLiterals('headers = { "X-Api-Key" = "abc123" }\n')).toBe(true);
    expect(hasCredentialLiterals('[providers.headers]\nx-api-key = "abc"\n')).toBe(true);
    expect(hasCredentialLiterals('password = "hunter2"\n')).toBe(true);
  });
  it('finds user:password in a base_url', () => {
    expect(hasCredentialLiterals('base_url = "https://user:pw@host.example/v1"\n')).toBe(true);
  });
  it('stays quick on a large file', () => {
    const big = 'k = "v"\n'.repeat(120000);
    const t0 = performance.now();
    hasCredentialLiterals(big);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
