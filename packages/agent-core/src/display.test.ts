// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { createDisplay, createDisplayStream } from './display.js';
import { createRedactor } from './redact.js';
import { sanitizeForTerminal } from './terminal.js';

const R = '[redacted]';
const ESC = '\x1b';
const BEL = '\x07';
const token = 'frl_' + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fG3hJ5kL7mN9p';
const NEEDLES = ['hunter2-not-a-pattern', 'sEcReT value 2', 'abcdef', 'defxyz'];

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const reference = (redact: (s: string) => string, text: string): string =>
  redact(sanitizeForTerminal(text));

function runStream(redact: ReturnType<typeof createRedactor>, chunks: string[]): string {
  const s = createDisplayStream(redact);
  let out = '';
  for (const c of chunks) out += s.push(c);
  return out + s.flush();
}

/** Splits at the given sorted cut points. */
function splitAt(text: string, cuts: number[]): string[] {
  const parts: string[] = [];
  let prev = 0;
  for (const c of [...cuts, text.length]) {
    parts.push(text.slice(prev, c));
    prev = c;
  }
  return parts;
}

const KEY =
  '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAabc\nzzzz1111\n-----END RSA PRIVATE KEY-----';
const FRAGMENTS = [
  token,
  `Bearer ${token.slice(0, 30)}`,
  'Bearer   abcdefghijklmnopqrstuvwxyz',
  'bearer',
  'Bearer ',
  KEY,
  '-----BEGIN PRIVATE KEY-----\nAAAA',
  '-----',
  '-----BEGIN ',
  '-----END PRIVATE KEY-----',
  `${ESC}]52;c;QUJDRA==${BEL}`,
  `${ESC}]0;title${ESC}\\`,
  `${ESC}[31m`,
  `${ESC}[?1049h`,
  `${ESC}[`,
  ESC,
  `${ESC}]8;;u${BEL}`,
  `${ESC}Pq~~${ESC}\\`,
  `${ESC}_Gdata${ESC}\\`,
  `${ESC}(B`,
  `${ESC} `,
  '\u009b31m',
  '\u009d0;t\u009c',
  '\u0090x',
  'hunter2-not-a-pattern',
  'hunter2-not',
  'sEcReT value 2',
  'sEcReT value',
  'abcdef',
  'defxyz',
  'abc',
  'def',
  'xyz',
  'sk-' + 'proj-AbCdEf0123456789xyz',
  'sk-',
  'frl_',
  'AIza' + 'SyAbCdEf0123456789xyz',
  'hello',
  'world',
  ' ',
  ' ',
  ' ',
  '\n',
  '\r',
  '\r\n',
  '\t',
  '.',
  ',',
  '"',
  '=',
  'x',
  'y9',
  '-',
  '日本語のテキスト',
  '😀',
  '👨\u200d👩',
  '\ud83d',
  '\ude00',
  '\u202e',
  '\u200b',
  '\u3164',
  String.fromCodePoint(0xe0041),
  '\x00',
  '\b',
];

describe('composition order: sanitize, then redact', () => {
  const redact = createRedactor(['hunter2-not-a-pattern']);
  const d = createDisplay(redact);

  it('render is redact(sanitize(text))', () => {
    const t = `a ${ESC}[31m${token}${ESC}[0m b`;
    expect(d.render(t)).toBe(`a ${R} b`);
  });

  it('redacts a token that has a zero-width space, an SGR sequence or a bidi mark inside it', () => {
    const cut = 20;
    const pieces = [
      token.slice(0, cut) + '\u200b' + token.slice(cut),
      token.slice(0, cut) + `${ESC}[0m` + token.slice(cut),
      token.slice(0, cut) + '\u202e' + token.slice(cut),
      token.slice(0, cut) + `${ESC}]0;x${BEL}` + token.slice(cut),
      token.slice(0, cut) + '\u00ad\u2060\ufeff' + token.slice(cut),
    ];
    for (const p of pieces) {
      expect(d.render(`k=${p}!`), JSON.stringify(p)).toBe(`k=${R}!`);
    }
  });

  it('redacts a registered value split by invisible characters', () => {
    const s = 'hunter2-not-a-pattern';
    expect(d.render(`x ${s.slice(0, 7)}\u200b${ESC}[0m${s.slice(7)} y`)).toBe(`x ${R} y`);
  });

  it('shows why the order matters: redact then sanitize leaks the token', () => {
    const split = token.slice(0, 20) + '\u200b' + token.slice(20);
    expect(sanitizeForTerminal(redact(split))).toContain(token);
    expect(d.render(split)).not.toContain('frl_');
  });

  it('the output of render has no escape sequence and no hidden character', () => {
    const out = d.render(`${ESC}]52;c;QUJD${BEL}ok\u202e${token}`);
    expect(out).toBe(`ok${R}`);
  });
});

describe('createDisplayStream: equals rendering the whole text, for any chunking', () => {
  const redact = createRedactor(NEEDLES);

  it('handles each hazard split at every possible position', () => {
    const cases = [
      `before ${token} after`,
      `Authorization: Bearer ${token.slice(0, 40)} done`,
      `Authorization: bearer \t ${'A'.repeat(40)}\nnext`,
      `x\n${KEY}\ny`,
      `x\n-----BEGIN PRIVATE KEY-----\nAAAA\nBBBB`, // never closed
      `a ${ESC}]52;c;QUJDRA==${BEL} b`,
      `a ${ESC}]0;title${ESC}\\ b`,
      `a ${ESC}[1;31;40m b ${ESC}[?1049h c`,
      `a ${ESC}Pq~~${ESC}\\ b ${ESC}_Gdata${ESC}\\ c`,
      'a \u009b31m b \u009d0;t\u009c c',
      'smile 😀 and tag ' + String.fromCodePoint(0xe0041) + ' end',
      'a\r\nb\rc\r\r\nd',
      'x hunter2-not-a-pattern y sEcReT value 2 z',
      'overlap abcdefxyz overlap',
      'abcdef then defxyz',
      '日本語のテキスト、そして frl_ の話',
      `trailing ESC${ESC}`,
      `trailing CSI${ESC}[31`,
      `trailing OSC${ESC}]0;never ends`,
      'trailing CR\r',
      'trailing high \ud83d',
      'ends with a word',
      `${ESC}${ESC}[31mx`,
    ];
    for (const text of cases) {
      const whole = reference(redact, text);
      expect(runStream(redact, [text]), JSON.stringify(text)).toBe(whole);
      for (let i = 0; i <= text.length; i++) {
        expect(runStream(redact, splitAt(text, [i])), `${JSON.stringify(text)} @${i}`).toBe(whole);
      }
      expect(runStream(redact, [...text]), JSON.stringify(text) + ' by code unit').toBe(whole);
    }
  });

  it('matches for 400 random inputs under 12 random chunkings each (property test)', () => {
    const rnd = prng(Number(process.env['FUZZ_SEED'] ?? 0x5eed));
    for (let n = 0; n < Number(process.env['FUZZ_ITER'] ?? 400); n++) {
      const parts = Math.floor(rnd() * 10) + 1;
      let text = '';
      for (let i = 0; i < parts; i++) text += FRAGMENTS[Math.floor(rnd() * FRAGMENTS.length)];
      const whole = reference(redact, text);
      for (let k = 0; k < 12; k++) {
        const cuts: number[] = [];
        const count = k === 0 ? text.length : Math.floor(rnd() * 6);
        for (let c = 0; c < count; c++)
          cuts.push(k === 0 ? c : Math.floor(rnd() * (text.length + 1)));
        cuts.sort((a, b) => a - b);
        const got = runStream(redact, splitAt(text, cuts));
        if (got !== whole) {
          throw new Error(
            `mismatch\ninput:  ${JSON.stringify(text)}\ncuts:   ${JSON.stringify(cuts)}\nwhole:  ${JSON.stringify(whole)}\nstream: ${JSON.stringify(got)}`,
          );
        }
      }
    }
  });

  it('never prints part of a secret that arrives in two deltas', () => {
    const s = createDisplayStream(redact);
    const first = token.slice(0, 12);
    const shown = s.push(`key ${first}`) + s.push(token.slice(12) + ' end') + s.flush();
    expect(shown).toBe(`key ${R} end`);
    expect(shown).not.toContain('frl_');
  });

  it('does not print the payload of an OSC 52 that arrives in two deltas', () => {
    const s = createDisplayStream(redact);
    const shown = s.push(`a${ESC}]52;c;`) + s.push(`QUJD${BEL}b`) + s.flush();
    expect(shown).toBe('ab');
  });

  it('keeps a surrogate pair and a CRLF that are split across deltas', () => {
    const s = createDisplayStream(redact);
    expect(s.push('x\ud83d') + s.push('\ude00y') + s.flush()).toBe('x😀y');
    const t = createDisplayStream(redact);
    expect(t.push('x\r') + t.push('\ny') + t.flush()).toBe('x\r\ny');
  });

  it('emits ordinary text promptly: only the last word is held back', () => {
    const s = createDisplayStream(redact);
    expect(s.push('Hello wor')).toBe('Hello ');
    expect(s.push('ld and ')).toBe('world and ');
    expect(s.push('こんにちは')).toBe('こんにちは');
    expect(s.flush()).toBe('');
  });

  it('flush on an unfinished sequence drops it, and the stream can be reused', () => {
    const s = createDisplayStream(redact);
    expect(s.push(`ok${ESC}]52;c;QUJD`) + s.flush()).toBe('ok');
    expect(s.push('again') + s.flush()).toBe('again');
    expect(s.pending()).toBe(0);
  });

  it('picks up a secret added to the redactor after the stream was created (rotation)', () => {
    const r = createRedactor([]);
    const s = createDisplayStream(r);
    r.add('rotated-secret-value');
    expect(s.push('t=rotated-sec') + s.push('ret-value!') + s.flush()).toBe(`t=${R}!`);
  });
});

describe('createDisplayStream: memory and latency stay bounded', () => {
  const redact = createRedactor(NEEDLES);
  const MB = 'x'.repeat(1024);

  it('an unterminated OSC of 1 MiB streams in as nothing and holds almost nothing', () => {
    const s = createDisplayStream(redact);
    let out = s.push(`${ESC}]52;c;`);
    let maxPending = 0;
    for (let i = 0; i < 1024; i++) {
      out += s.push(MB);
      maxPending = Math.max(maxPending, s.pending());
    }
    expect(out + s.flush()).toBe('');
    expect(maxPending).toBeLessThan(512);
  });

  it('an unterminated CSI, DCS and ESC+intermediates likewise', () => {
    for (const opener of [`${ESC}[`, `${ESC}P`, `${ESC} `, '\u009b', '\u009d', '\u0090']) {
      const s = createDisplayStream(redact);
      let out = s.push(opener);
      let maxPending = 0;
      const body =
        opener === `${ESC} `
          ? ' '.repeat(1024)
          : opener === `${ESC}[` || opener === '\u009b'
            ? '1;'.repeat(512)
            : MB;
      for (let i = 0; i < 256; i++) {
        out += s.push(body);
        maxPending = Math.max(maxPending, s.pending());
      }
      expect(out + s.flush(), JSON.stringify(opener)).toBe('');
      expect(maxPending, JSON.stringify(opener)).toBeLessThan(512);
    }
  });

  it('a string cancelled by a late ESC resumes normal output', () => {
    const s = createDisplayStream(redact);
    let out = s.push(`a${ESC}]0;`);
    for (let i = 0; i < 100; i++) out += s.push(MB);
    out += s.push(`${ESC}[31mtext `) + s.flush();
    expect(out).toBe('atext ');
  });

  it('an unterminated private key block is held up to a cap, then replaced by one mark and swallowed', () => {
    const s = createDisplayStream(redact);
    let out = s.push('before\n-----BEGIN PRIVATE KEY-----\n');
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj\n';
    for (let i = 0; i < 4000; i++) out += s.push(body);
    out += s.push('after');
    expect(s.pending()).toBe(0);
    out += s.flush();
    expect(out).toBe(`before\n${R}`);
  });

  it('a very long token-like run is emitted in pieces, with the start already redacted', () => {
    const s = createDisplayStream(redact, { maxHold: 1024 });
    const out = s.push('frl_' + 'a'.repeat(10_000));
    expect(out.startsWith(R)).toBe(true);
    expect(out).not.toContain('frl_');
    expect(s.pending()).toBeLessThanOrEqual(1024);
    s.flush();
  });

  it('processes 2 MiB in 64-character chunks in under a second', () => {
    const text = ('The quick brown fox jumps over the lazy dog. ' + token + ' ').repeat(
      (2 * 1024 * 1024) / 100,
    );
    const s = createDisplayStream(redact);
    const t = performance.now();
    let out = '';
    for (let i = 0; i < text.length; i += 64) out += s.push(text.slice(i, i + 64));
    out += s.flush();
    expect(performance.now() - t).toBeLessThan(1000);
    expect(out).not.toContain('frl_');
  });
});

describe('createDisplay().approval: the approval-screen text', () => {
  const redact = createRedactor(['hunter2-not-a-pattern']);
  const d = createDisplay(redact);

  it('shows hidden characters escaped and reports how many', () => {
    const r = d.approval(`rm\u3164-rf ${ESC}[31m/tmp/x\\n`);
    expect(r.text).toBe('rm\\u3164-rf \\x1b[31m/tmp/x\\\\n');
    expect(r.hazards).toBe(2);
  });

  it('shows a clean command unchanged, with no hazards', () => {
    expect(d.approval('git status && printf "\\x41"')).toEqual({
      text: 'git status && printf "\\x41"',
      hazards: 0,
      nonAscii: 0,
    });
  });

  it('flags non-ASCII characters in a command', () => {
    expect(d.approval('curl https://exаmple.com').nonAscii).toBe(1);
  });

  it('redacts secrets, including one hidden behind invisible characters', () => {
    expect(d.approval(`echo ${token}`).text).toBe(`echo ${R}`);
    expect(d.approval('echo hunter2-not-a-pattern').text).toBe(`echo ${R}`);
    const hidden = d.approval(`echo ${token.slice(0, 15)}\u200b${token.slice(15)}`);
    expect(hidden.text).not.toContain('frl_');
    expect(hidden.text).not.toContain(token.slice(4, 15));
    expect(hidden.text).not.toContain(token.slice(15, 30));
    expect(hidden.hazards).toBeGreaterThan(0);
  });
});
