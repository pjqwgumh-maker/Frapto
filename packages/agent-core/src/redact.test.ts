// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Secret } from '@frapto/api-client';
import { createRedactor } from './redact.js';

const R = '[redacted]';
// A token shaped like the Relay's own (frl_ + 43 base62 characters). Built at
// run time so no secret-looking literal sits in the source.
const relayToken = 'frl_' + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fG3hJ5kL7mN9p';

describe('createRedactor: registered values', () => {
  it('redacts a registered value inside JSON strings, URLs and error text', () => {
    const secret = 'hunter2-not-a-pattern';
    const redact = createRedactor([secret]);
    const json = JSON.stringify({ error: `upstream said no to ${secret}`, n: 1 });
    const url = `http://127.0.0.1:9/v1/chat?token=${secret}&x=1`;
    const err = `Error: 401 Unauthorized (credential ${secret}) at fetch`;
    for (const out of [redact(json), redact(url), redact(err)]) {
      expect(out).not.toContain(secret);
      expect(out).toContain(R);
    }
    expect(redact(json)).toBe(JSON.stringify({ error: `upstream said no to ${R}`, n: 1 }));
    expect(JSON.parse(redact(json))).toEqual({ error: `upstream said no to ${R}`, n: 1 });
  });

  it('redacts the JSON-escaped and URL-encoded forms of a registered value', () => {
    const secret = 'pa"ss\\wo rd/9+x=';
    const redact = createRedactor([secret]);
    const asJson = JSON.stringify({ k: secret });
    expect(asJson).not.toContain(secret); // the raw form is not even present
    expect(redact(asJson)).not.toContain('pa\\"ss');
    expect(redact(asJson)).toBe(`{"k":"${R}"}`);
    const asUrl = `?p=${encodeURIComponent(secret)}&q=1`;
    expect(redact(asUrl)).toBe(`?p=${R}&q=1`);
  });

  it('redacts every occurrence; touching hits keep their own marks', () => {
    const redact = createRedactor(['sEcReT-value']);
    expect(redact('sEcReT-valuesEcReT-value and sEcReT-value')).toBe(`${R}${R} and ${R}`);
  });

  it('handles a value that contains regex metacharacters literally', () => {
    const secret = 'a.b*c+d?e(f)[g]{h}|i^j$k\\l';
    const redact = createRedactor([secret]);
    expect(redact(`x ${secret} y`)).toBe(`x ${R} y`);
    expect(redact('a.b*c+d?e(f)[g]{h}|i^j$k_l')).toBe('a.b*c+d?e(f)[g]{h}|i^j$k_l');
  });

  it('redacts a registered value that spans several lines', () => {
    const secret = 'line one of secret\nline two of secret';
    expect(createRedactor([secret])(`before\n${secret}\nafter`)).toBe(`before\n${R}\nafter`);
  });

  it('also redacts the trimmed form of a registered value (file-read secrets)', () => {
    const redact = createRedactor(['file-secret-123\n']);
    expect(redact('got file-secret-123 here')).toBe(`got ${R} here`);
  });

  it('leaves no remainder when one registered value contains another', () => {
    const redact = createRedactor(['secretvalue', 'secretvalue-extended-tail']);
    expect(redact('x secretvalue-extended-tail y')).toBe(`x ${R} y`);
    expect(redact('x secretvalue y')).toBe(`x ${R} y`);
  });

  it('merges partially overlapping registered values into one redaction', () => {
    const redact = createRedactor(['abcdWXYZ', 'WXYZ1234']);
    expect(redact('..abcdWXYZ1234..')).toBe(`..${R}..`);
  });

  it('does not register values of three characters or fewer', () => {
    const redact = createRedactor(['', 'a', 'ab', 'abc']);
    const text = 'a ab abc abcd, the cat sat';
    expect(redact(text)).toBe(text);
  });

  it('registers a four character value', () => {
    expect(createRedactor(['wxyz'])('a wxyz b')).toBe(`a ${R} b`);
  });

  it('accepts duplicates and Secret-like objects with reveal()', () => {
    const secret = { reveal: () => 'registered-secret-123' };
    const redact = createRedactor(['dup-secret-1', 'dup-secret-1', secret]);
    expect(redact('dup-secret-1 and registered-secret-123')).toBe(`${R} and ${R}`);
  });

  it('works with the real Secret class from api-client', () => {
    const redact = createRedactor([new Secret('real-secret-class-value')]);
    expect(redact('x real-secret-class-value y')).toBe(`x ${R} y`);
  });

  it('throws a TypeError on anything that is not a string or a Secret-like (no silent skip)', () => {
    const bad: unknown[] = [
      undefined,
      null,
      42,
      {},
      { reveal: 'x' },
      { reveal: () => 7 },
      ['a'],
      Symbol('s'),
    ];
    for (const b of bad) {
      expect(() => createRedactor([b as string]), String(typeof b)).toThrow(TypeError);
    }
    const redact = createRedactor([]);
    expect(() => redact.add(undefined as unknown as string)).toThrow(TypeError);
  });

  it('does not put the rejected value into the error message', () => {
    try {
      createRedactor([{ reveal: () => 123 } as never]);
    } catch (e) {
      expect(String(e)).not.toContain('123');
    }
  });

  it('registers a secret later with add() (token rotation) for plain and Secret values', () => {
    const redact = createRedactor(['first-secret-value']);
    const rotated = 'rotated-secret-value';
    expect(redact(`k=${rotated}`)).toBe(`k=${rotated}`); // not known yet
    redact.add(rotated);
    expect(redact(`k=${rotated} old=first-secret-value`)).toBe(`k=${R} old=${R}`);
    redact.add(new Secret('third-secret-value'));
    expect(redact('third-secret-value')).toBe(R);
    redact.add('ab'); // too short: ignored, not an error
    expect(redact('ab')).toBe('ab');
  });

  it('is not affected by later mutation of the input array', () => {
    const list = ['mutable-secret-1'];
    const redact = createRedactor(list);
    list.length = 0;
    list.push('other-thing-99');
    expect(redact('mutable-secret-1')).toBe(R);
  });

  it('returns the same text when there is nothing to redact', () => {
    const redact = createRedactor(['hunter2-not-a-pattern']);
    expect(redact('plain text, nothing here')).toBe('plain text, nothing here');
    expect(redact('')).toBe('');
  });

  it('is idempotent', () => {
    const redact = createRedactor(['hunter2-not-a-pattern']);
    const text = `a hunter2-not-a-pattern b ${relayToken} Bearer abcdefghijklmnopqrstuvwxyz`;
    const once = redact(text);
    expect(redact(once)).toBe(once);
  });
});

describe('createRedactor: known patterns', () => {
  const redact = createRedactor([]);

  it('redacts an unregistered relay token by its frl_ pattern', () => {
    expect(redact(`token=${relayToken}`)).toBe(`token=${R}`);
    expect(redact(`{"token":"${relayToken}"}`)).toBe(`{"token":"${R}"}`);
    expect(redact(`${relayToken}${relayToken}`)).not.toContain('frl_');
  });

  it('redacts frk_ keys and keeps a following word', () => {
    const key = 'frk_' + 'Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Jj1Hh0Gg';
    expect(redact(`key ${key} used`)).toBe(`key ${R} used`);
  });

  it('redacts sk-, gsk_ and AIza provider keys', () => {
    const sk = 'sk-' + 'proj-AbCdEf0123456789xyzXYZ_-';
    const gsk = 'gsk_' + 'AbCdEf0123456789xyzXYZ';
    const aiza = 'AIza' + 'SyAbCdEf0123456789xyzXYZ_-01234567';
    expect(redact(`OPENAI=${sk}`)).toBe(`OPENAI=${R}`);
    expect(redact(`k: ${gsk}!`)).toBe(`k: ${R}!`);
    expect(redact(`?key=${aiza}&x=1`)).toBe(`?key=${R}&x=1`);
  });

  it('redacts Bearer credentials in any letter case and keeps the scheme word', () => {
    const cred = 'abcdefghijklmnop.QRSTUV-wxyz_0123=';
    expect(redact(`Authorization: Bearer ${cred}`)).toBe(`Authorization: Bearer ${R}`);
    expect(redact(`authorization: bearer   ${cred}`)).not.toContain(cred);
    expect(redact(`BEARER\t${cred}`)).not.toContain(cred);
  });

  it('redacts multi-line private key blocks completely', () => {
    const body = [
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
      'KcwggSjAgEAAoIBAQC7VJTUt9Us8cKj',
      'abcdef==',
    ];
    const key = ['-----BEGIN PRIVATE KEY-----', ...body, '-----END PRIVATE KEY-----'].join('\n');
    const out = redact(`before\n${key}\nafter`);
    expect(out).toBe(`before\n${R}\nafter`);
    for (const line of body) expect(out).not.toContain(line);
  });

  it('redacts RSA, EC, OPENSSH and PGP private key blocks and keeps text between two blocks', () => {
    const mk = (kind: string, tail = '') =>
      `-----BEGIN ${kind} PRIVATE KEY${tail}-----\nAAAA1111BBBB2222\n-----END ${kind} PRIVATE KEY${tail}-----`;
    const text = `${mk('RSA')} middle ${mk('EC')} and ${mk('OPENSSH')} then ${mk('PGP', ' BLOCK')}`;
    expect(redact(text)).toBe(`${R} middle ${R} and ${R} then ${R}`);
  });

  it('redacts an unterminated (truncated) private key block to the end of the text', () => {
    const out = redact('log\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nMore secret lines');
    expect(out).toBe(`log\n${R}`);
  });

  it('does not treat an END marker or a public key as a private key', () => {
    const pub = '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0C\n-----END PUBLIC KEY-----';
    expect(redact(pub)).toBe(pub);
  });

  it('leaves short words and ordinary identifiers alone', () => {
    const samples = [
      'task-runner-configuration-service',
      'risk-assessment-of-everything-here',
      'sk-learn is a library',
      'frl_short',
      'frk_',
      'AIzaShort',
      'gsk_x',
      'Bearer',
      'Bearer token',
      'bearer of bad news',
      'const apiKeyName = "OPENAI_API_KEY";',
      '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
      'https://example.com/a/b?c=d#e',
      '日本語のテキストと sk の話',
    ];
    for (const s of samples) expect(redact(s)).toBe(s);
  });

  it('runs known values before patterns so a registered token is removed whole', () => {
    // Contains characters outside the pattern alphabet; the pattern alone would
    // leave the tail behind.
    const secret = 'frl_' + 'abcdefghij0123456789klmn' + '.!tail-with-dot-9';
    const out = createRedactor([secret])(`x ${secret} y`);
    expect(out).toBe(`x ${R} y`);
  });
});

describe('createRedactor: adversarial inputs', () => {
  const redact = createRedactor(['hunter2-not-a-pattern', 'second-secret-value']);
  // No wall-clock assertion: a quadratic matcher on 400k characters needs minutes and hits the
  // test timeout, a linear one needs milliseconds.
  const N = 400_000;
  const inputs: Record<string, string> = {
    'plain a*100k': 'a'.repeat(N),
    'frl_ repeated': 'frl_'.repeat(N / 4),
    'frl_ + long tail': 'frl_' + 'a'.repeat(N),
    'sk- repeated': 'sk-'.repeat(N / 3),
    'sk- + short runs': 'sk-aaaaaaaaaaaaaaa '.repeat(N / 19),
    'AIza repeated': 'AIza'.repeat(N / 4),
    'Bearer repeated': 'Bearer '.repeat(N / 7),
    'Bearer + spaces': 'Bearer' + ' '.repeat(N),
    'Bearer + spaces + near miss': ('Bearer' + ' '.repeat(50) + 'short ').repeat(N / 62),
    'BEGIN repeated, never closed': '-----BEGIN PRIVATE KEY-----'.repeat(N / 27),
    'BEGIN/END mismatch': '-----BEGIN RSA PRIVATE KEY-----\n-----END PUBLIC KEY-----\n'.repeat(
      N / 58,
    ),
    'END marker repeated': '-----END PRIVATE KEY-----'.repeat(N / 25),
    'BEGIN + spaces': '-----BEGIN ' + 'A '.repeat(N / 2),
    'secret prefix repeated': 'hunter2-not-a-patter'.repeat(N / 20),
    'many registered hits': 'hunter2-not-a-pattern '.repeat(N / 22),
  };
  for (const [name, input] of Object.entries(inputs)) {
    it(`finishes on ${name}`, () => {
      expect(typeof redact(input)).toBe('string');
    });
  }

  it('never leaves any part of a token after redaction, whatever surrounds it', () => {
    const wrappers = ['', '"', "'", '`', '(', '=', ':', '/', '\\"', '\n'];
    for (const w of wrappers) {
      const out = redact(`${w}${relayToken}${w}`);
      expect(out).not.toContain('frl_');
      expect(out).not.toContain(relayToken.slice(4, 14));
    }
  });
});

describe('createRedactor: more encodings of a registered value', () => {
  const secret = 'Zq9Xw8Er7Ty6Ui5Op4Aa3Ss2Dd1Ff0Gg-secret';
  const redact = createRedactor([secret]);

  it('redacts base64 (standard, url-safe, unpadded) inside a larger encoded blob', () => {
    const std = Buffer.from(secret).toString('base64');
    expect(redact(`Authorization: Basic ${std}`)).not.toContain(std.slice(4, 30));
    const url = std.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(redact(`t=${url}`)).not.toContain(url.slice(4, 30));
    // the secret preceded by 1 and 2 bytes of other data: different alignment
    for (const pre of ['a', 'ab', 'abc']) {
      const blob = Buffer.from(`${pre}${secret}tail!`).toString('base64');
      const out = redact(`blob ${blob} end`);
      expect(out, pre).toContain(R);
      expect(out, pre).not.toContain(blob.slice(5, 25));
    }
  });

  it('redacts hex', () => {
    const hex = Buffer.from(secret).toString('hex');
    expect(redact(`h=${hex}!`)).toBe(`h=${R}!`);
  });

  it('redacts the upper-case hex of a registered value too', () => {
    const hex = Buffer.from(secret).toString('hex').toUpperCase();
    expect(redact(`h=${hex}!`)).toBe(`h=${R}!`);
    expect(redact(`h=${hex.toLowerCase()}!`)).toBe(`h=${R}!`);
  });

  it('redacts the hex of a value that holds bytes below 0x10 (each byte is two digits)', () => {
    const odd = 'ab\u0001cd\u0002efgh\u000fij';
    const r = createRedactor([odd]);
    const lower = [...new TextEncoder().encode(odd)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    expect(lower).toContain('6162016364');
    expect(r(`h=${lower}!`)).toBe(`h=${R}!`);
    expect(r(`h=${lower.toUpperCase()}!`)).toBe(`h=${R}!`);
  });

  it('registers a very long value without throwing and masks its base64 form', () => {
    const big = 'k9'.repeat(150_000);
    const r = createRedactor([big]);
    expect(r(`x ${big} y`)).toBe(`x ${R} y`);
    expect(r(`x ${Buffer.from(big).toString('base64')} y`)).toBe(`x ${R} y`);
  });

  it('redacts the form-encoded and CRLF forms', () => {
    const r2 = createRedactor(['multi word secret value\nsecond line here']);
    expect(r2('a=multi+word+secret+value%0Asecond+line+here')).not.toContain('multi+word');
    expect(r2('multi word secret value\r\nsecond line here')).toBe(R);
  });

  it('does not register base64 or hex of values shorter than eight characters', () => {
    const r = createRedactor(['abcd1']);
    const b64 = Buffer.from('abcd1').toString('base64');
    expect(r(`x ${b64} y`)).toBe(`x ${b64} y`);
  });
});

describe('createRedactor: review minors', () => {
  it('a registered value inside the marker word does not corrupt it and stays idempotent', () => {
    const redact = createRedactor(['acte', 'hunter2-not-a-pattern']);
    const once = redact('see hunter2-not-a-pattern and acte');
    expect(redact(once)).toBe(once);
    expect(once).not.toContain('[red[');
  });

  it('redacts a private key whose label is long (attacker-chosen header)', () => {
    const label = 'A'.repeat(150) + ' ';
    const key = `-----BEGIN ${label}PRIVATE KEY-----\nSECRETBODY\n-----END ${label}PRIVATE KEY-----`;
    expect(createRedactor([])(`x ${key} y`)).toBe(`x ${R} y`);
  });

  it('redacts GitHub, AWS, Slack and JWT shaped credentials and leaves lookalikes alone', () => {
    const r = createRedactor([]);
    const ghp = 'ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const pat = 'github_pat_' + '11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz0123456789';
    const aws = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const slack = 'xoxb-' + '123456789012-abcdefABCDEF';
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9' +
      '.eyJzdWIiOiIxMjM0NTY3ODkwIn0' +
      '.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    for (const t of [ghp, pat, aws, slack, jwt]) {
      expect(r(`v=${t};`), t.slice(0, 6)).toBe(`v=${R};`);
    }
    for (const ok of [
      'ghp_short',
      'AKIAshort',
      'xoxb',
      'eyJ',
      'github_pat_',
      'My AKIA keys',
      'a.b.c',
    ]) {
      expect(r(ok), ok).toBe(ok);
    }
  });

  it('masks a JSON web token wherever it starts, also after "-", "_" or a letter', () => {
    const r = createRedactor([]);
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9' +
      '.eyJzdWIiOiIxMjM0NTY3ODkwIn0' +
      '.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    for (const before of ['name-', 'name_', '-', '_', 'x', 'Zq9', 'a.b.', '"', '=']) {
      expect(r(`v=${before}${jwt};`), before).toBe(`v=${before}${R};`);
    }
    // The leftmost start wins and the whole run to the last dot-segment goes.
    expect(r(`a-b-${jwt}-tail`)).toBe(`a-b-${R}`);
  });

  it('still leaves JWT lookalikes alone after the wider match', () => {
    const r = createRedactor([]);
    for (const ok of [
      'eyJaaaaaaaaaa.bbbbbbbbbbbb.cccccccccccc',
      'eyJaaaaaaaaaa.eyJbbbbbbbbbb.ccc',
      '-eyJaa.eyJaaaaaaaaaa.cccccccccc',
      'eyJaaaaaaaaaa.eyJbbbbbbbbbb',
    ]) {
      expect(r(ok), ok).toBe(ok);
    }
  });

  it('masks a JSON web token at the exact part lengths and no shorter', () => {
    const r = createRedactor([]);
    const mk = (a: number, b: number, c: number): string =>
      `eyJ${'a'.repeat(a)}.eyJ${'b'.repeat(b)}.${'c'.repeat(c)}`;
    expect(r(mk(8, 8, 8))).toBe(R);
    expect(r(mk(7, 8, 8))).toBe(mk(7, 8, 8));
    expect(r(mk(8, 7, 8))).toBe(mk(8, 7, 8));
    expect(r(mk(8, 8, 7))).toBe(mk(8, 8, 7));
    // the second part must be followed by a dot, not by anything else
    expect(r('eyJaaaaaaaa.eyJbbbbbbbb!cccccccccc')).toBe('eyJaaaaaaaa.eyJbbbbbbbb!cccccccccc');
  });

  it('masks every token in a text, also when they touch the separators', () => {
    const r = createRedactor([]);
    const j = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N';
    expect(r(`${j} ${j}`)).toBe(`${R} ${R}`);
    expect(r(`${j},${j}`)).toBe(`${R},${R}`);
    expect(r(`${j}\n${j}`)).toBe(`${R}\n${R}`);
  });

  it('finishes on JWT-shaped runs joined by "-" and "_"', () => {
    const r = createRedactor([]);
    for (const unit of ['eyJ-', 'eyJ_', 'eyJaaaaaaaa-', 'eyJaaaaaaaa.eyJaaaaaaaa-', 'eyJ.eyJ.']) {
      const input = unit.repeat(400_000 / unit.length);
      expect(typeof r(input), unit).toBe('string');
    }
  });

  it('finishes on the new patterns', () => {
    const r = createRedactor([]);
    for (const unit of [
      'ghp_',
      'github_pat_',
      'AKIA',
      'xoxb-',
      'eyJ',
      'eyJaaaaaaaa.eyJaaaaaaaa.',
    ]) {
      const input = unit.repeat(400_000 / unit.length);
      expect(typeof r(input), unit).toBe('string');
    }
  });
});
