// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { createRedactor } from './redact.js';

const R = '[redacted]';
// A token shaped like the Relay's own (frl_ + 43 base62 characters). Built at
// run time so no secret-looking literal sits in the source.
const relayToken = 'frl_' + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fG3hJ5kL7mN9p';

/** Best of three after a warm-up: a scheduler hiccup must not fail the test. */
function bestMs(fn: () => unknown): number {
  fn();
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    fn();
    best = Math.min(best, performance.now() - t);
  }
  return best;
}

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

  it('redacts every occurrence (touching hits become one mark)', () => {
    const redact = createRedactor(['sEcReT-value']);
    expect(redact('sEcReT-valuesEcReT-value and sEcReT-value')).toBe(`${R} and ${R}`);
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

  it('ignores non-string and duplicate entries without throwing', () => {
    const redact = createRedactor(['dup-secret-1', 'dup-secret-1', undefined as unknown as string]);
    expect(redact('dup-secret-1')).toBe(R);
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
  const N = 100_000;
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
    it(`stays under 50 ms for ${name}`, () => {
      expect(bestMs(() => redact(input))).toBeLessThan(50);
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
