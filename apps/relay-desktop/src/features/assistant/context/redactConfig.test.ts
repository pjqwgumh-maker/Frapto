// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { hasCredentialLiterals } from '../../config/literals';
import { redactConfigText } from './redactConfig';
import { SHAPES } from './testkit';

const L = '[redacted line]';

describe('redactConfigText', () => {
  const SK = SHAPES[0]!.value;
  const cases: { name: string; input: string; out: string; n: number }[] = [
    { name: 'api_key literal', input: `api_key = "${SK}"`, out: L, n: 1 },
    { name: 'single-quoted token', input: `token = '${SK}'`, out: L, n: 1 },
    {
      name: 'authorization header literal',
      input: 'Authorization = "Bearer abcdEFGH1234ijklMNOP5678"',
      out: L,
      n: 1,
    },
    { name: 'password', input: 'password = "hunter2hunter2"', out: L, n: 1 },
    { name: 'quoted name', input: '"x-api-key" = "abcd1234efgh"', out: L, n: 1 },
    { name: 'inline table', input: 'a = { api_key = "abcd1234efgh", b = 1 }', out: L, n: 1 },
    { name: 'token shape in a comment', input: `# old key: ${SK}`, out: L, n: 1 },
    { name: 'frk shape in a comment', input: '# frk_' + 'Ab12'.repeat(6), out: L, n: 1 },
    {
      name: 'commented-out credential assignment',
      input: '# api_key = "abcd1234efgh"',
      out: L,
      n: 1,
    },
    { name: 'literal key in keys', input: 'keys = ["keychain:a", "abcd1234efgh"]', out: L, n: 1 },
    {
      name: 'user:password url',
      input: 'base_url = "https://bob:pw1234@host.example/v1"',
      out: L,
      n: 1,
    },
    {
      name: 'long base64 value under a neutral name',
      input: 'note = "' + 'aGVsbG8gd29ybGQ'.repeat(3) + 'Zm9v1"',
      out: L,
      n: 1,
    },
    {
      name: 'non-credential header value',
      input: '[providers.headers]\nX-Org = "acme-internal"',
      out: '[providers.headers]\n' + L,
      n: 1,
    },
    { name: 'inline headers', input: 'headers = { X-Org = "acme" }', out: L, n: 1 },
    {
      name: 'env reference kept',
      input: 'api_key = "env:OPENAI_API_KEY"',
      out: 'api_key = "env:OPENAI_API_KEY"',
      n: 0,
    },
    {
      name: 'keychain and file refs kept',
      input: 'keys = ["keychain:a", "env:B", "file:/k"]',
      out: 'keys = ["keychain:a", "env:B", "file:/k"]',
      n: 0,
    },
    {
      name: 'header env ref kept',
      input: 'headers = { Authorization = "env:AUTH" }',
      out: 'headers = { Authorization = "env:AUTH" }',
      n: 0,
    },
    {
      name: 'plain comments kept',
      input: '# route for fast models\nversion = 1',
      out: '# route for fast models\nversion = 1',
      n: 0,
    },
  ];
  it.each(cases)('$name', ({ input, out, n }) => {
    expect(redactConfigText(input)).toEqual({ text: out, redactions: n });
  });

  it('replaces every line of a multi-line string, and of a multiline keys array', () => {
    const r = redactConfigText(
      ['a = 1', 'cert = """', 'line one secret', 'line two secret', '"""', 'b = 2'].join('\n'),
    );
    expect(r.text).toBe(['a = 1', L, L, L, L, 'b = 2'].join('\n'));
    expect(r.redactions).toBe(4);
    const k = redactConfigText(
      ['keys = [', '  "keychain:ok",', '  "abcd1234efgh",', ']', 'x = 1'].join('\n'),
    );
    expect(k.text).toBe(['keys = [', '  "keychain:ok",', L, ']', 'x = 1'].join('\n'));
  });

  it('also takes a multi-line literal string', () => {
    const r = redactConfigText(['a = 1', "cert = '''", 'inner secret', "'''", 'b = 2'].join('\n'));
    expect(r.text).toBe(['a = 1', L, L, L, 'b = 2'].join('\n'));
  });

  it('removes a PEM block that is split over lines, also when never closed', () => {
    const closed = redactConfigText(
      [
        'a = 1',
        '# -----BEGIN PRIVATE KEY-----',
        '# MIIEvQIBADANBgkqhkiG9w0',
        '# -----END PRIVATE KEY-----',
        'b = 2',
      ].join('\n'),
    );
    expect(closed.text).toBe(['a = 1', L, L, L, 'b = 2'].join('\n'));
    const open = redactConfigText(
      ['-----BEGIN RSA PRIVATE KEY-----', 'MIIE', 'tail = 1'].join('\n'),
    );
    expect(open.text).toBe([L, L, L].join('\n'));
  });

  it('leaves a config without literals unchanged', () => {
    const t = '[server]\nlisten = "127.0.0.1:4141"\n\n[[providers]]\nid = "g"\nkeys = ["env:G"]\n';
    expect(redactConfigText(t)).toEqual({ text: t, redactions: 0 });
  });

  it('its output never trips hasCredentialLiterals, for any case above', () => {
    for (const c of cases)
      expect(hasCredentialLiterals(redactConfigText(c.input).text), c.name).toBe(false);
  });

  it('survives hostile text: CRLF, huge lines, control characters, odd quotes', () => {
    const t =
      `a = "x"\r\napi_key = "abcd1234efgh"\r\n` + 'z'.repeat(200_000) + '\n"""\n\u0000\u202e\n';
    const r = redactConfigText(t);
    expect(r.text).not.toContain('abcd1234efgh');
    expect(r.redactions).toBeGreaterThanOrEqual(2);
  });

  const J = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'abcDEF123456ghiJKL'].join('.');
  const more: { name: string; input: string }[] = [
    { name: 'a token shape after a dash in a comment', input: '# note-' + J },
    { name: 'a token shape after an underscore in a value', input: 'name = "x_' + J + '"' },
    { name: 'a short non-reference in keys', input: 'keys = ["sk-short1"]' },
    {
      name: 'a long hex value under a neutral name',
      input: 'note = "' + 'a1b2c3d4'.repeat(5) + '"',
    },
  ];
  it.each(more)('$name', ({ input }) => {
    expect(redactConfigText(input)).toEqual({ text: L, redactions: 1 });
  });
});
