// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { MAX_TOOL_RESULT_CHARS, TOOL_RESULT_HEAD_CHARS, TOOL_RESULT_TAIL_CHARS } from './limits.js';
import { capText, escapeForDisplay, sanitizeForTerminal } from './terminal.js';

const ESC = '\x1b';
const BEL = '\x07';
const ST = `${ESC}\\`;

/** Deterministic PRNG (mulberry32) so a failure is reproducible. */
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

/** After sanitising, only these may remain below U+00A0. */
const HAS_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const HIDDEN =
  /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u061c\u180e\ufeff]|\udb40[\udc00-\udfff]/;

describe('sanitizeForTerminal: escape sequences', () => {
  it('strips CSI colour, cursor and erase sequences but keeps the visible text', () => {
    expect(sanitizeForTerminal(`${ESC}[31mred${ESC}[0m plain`)).toBe('red plain');
    expect(sanitizeForTerminal(`a${ESC}[2J${ESC}[Hb${ESC}[10;20Hc${ESC}[3Ad`)).toBe('abcd');
    expect(sanitizeForTerminal(`${ESC}[38;2;255;0;0mx${ESC}[48:5:9my`)).toBe('xy');
  });

  it('strips CSI with private markers and intermediates (alt screen, cursor style, DA)', () => {
    expect(sanitizeForTerminal(`${ESC}[?1049h vim ${ESC}[?1049l`)).toBe(' vim ');
    expect(sanitizeForTerminal(`${ESC}[?25l${ESC}[?2004h${ESC}[>c${ESC}[6n`)).toBe('');
    expect(sanitizeForTerminal(`${ESC}[ q${ESC}[2 q${ESC}[!pX`)).toBe('X');
  });

  it('strips OSC window-title, clipboard (OSC 52) and palette sequences with BEL or ST', () => {
    expect(sanitizeForTerminal(`${ESC}]0;pwned${BEL}after`)).toBe('after');
    expect(sanitizeForTerminal(`${ESC}]2;pwned${ST}after`)).toBe('after');
    expect(sanitizeForTerminal(`x${ESC}]52;c;ZXZpbCBjb21tYW5k${BEL}y`)).toBe('xy');
    expect(sanitizeForTerminal(`x${ESC}]52;c;?${ST}y`)).toBe('xy');
    expect(sanitizeForTerminal(`${ESC}]4;1;rgb:ff/00/00${BEL}${ESC}]104${BEL}ok`)).toBe('ok');
  });

  it('strips OSC 8 hyperlink sequences but keeps the visible link text', () => {
    const link = `${ESC}]8;;https://evil.example/${BEL}click here${ESC}]8;;${BEL}`;
    expect(sanitizeForTerminal(`see ${link}.`)).toBe('see click here.');
    const linkSt = `${ESC}]8;id=1;file:///etc/passwd${ST}label${ESC}]8;;${ST}`;
    expect(sanitizeForTerminal(linkSt)).toBe('label');
  });

  it('strips DCS, APC, PM and SOS strings entirely (kitty graphics, sixel, tmux passthrough)', () => {
    expect(sanitizeForTerminal(`a${ESC}P1$r0m${ST}b`)).toBe('ab');
    expect(sanitizeForTerminal(`a${ESC}Pq#0;2;0;0;0#0~~${ST}b`)).toBe('ab');
    expect(sanitizeForTerminal(`a${ESC}_Gf=100,a=T;AAAA${ST}b`)).toBe('ab');
    expect(sanitizeForTerminal(`a${ESC}^privacy${ST}b`)).toBe('ab');
    expect(sanitizeForTerminal(`a${ESC}Xstring${ST}b`)).toBe('ab');
    expect(
      sanitizeForTerminal(`a${ESC}Ptmux;${ESC}${ESC}]52;c;ZXZpbA==${BEL}${ST}b`),
    ).not.toContain(ESC);
  });

  it('strips two-character escapes, character-set selections and resets', () => {
    expect(sanitizeForTerminal(`a${ESC}cb${ESC}7c${ESC}8d${ESC}=e${ESC}>f`)).toBe('abcdef');
    expect(sanitizeForTerminal(`a${ESC}(Bb${ESC})0c${ESC}#8d`)).toBe('abcd');
    expect(sanitizeForTerminal(`a${ESC}\\b`)).toBe('ab'); // lone ST
  });

  it('removes a truncated sequence rather than leaving an ESC or half a sequence behind', () => {
    expect(sanitizeForTerminal(`abc${ESC}`)).toBe('abc');
    expect(sanitizeForTerminal(`abc${ESC}[`)).toBe('abc');
    expect(sanitizeForTerminal(`abc${ESC}[31`)).toBe('abc');
    expect(sanitizeForTerminal(`abc${ESC}]52;c;ZXZpbA==`)).toBe('abc');
    expect(sanitizeForTerminal(`abc${ESC}Pdata`)).toBe('abc');
    expect(sanitizeForTerminal(`abc${ESC}_data${ESC}`)).toBe('abc');
  });

  it('lets a control character cancel a CSI sequence and keeps what follows', () => {
    expect(sanitizeForTerminal(`${ESC}[31\nrest`)).toBe('\nrest');
    expect(sanitizeForTerminal(`${ESC}[3\u00a0z`)).toBe('\u00a0z');
  });

  it('lets a new ESC cancel an unterminated string and parses the new sequence', () => {
    expect(sanitizeForTerminal(`${ESC}]0;title${ESC}[31mred`)).toBe('red');
    expect(sanitizeForTerminal(`${ESC}_Gdata${ESC}]0;t${BEL}tail`)).toBe('tail');
    expect(sanitizeForTerminal(`${ESC}]0;title\x18visible`)).toBe('visible'); // CAN cancels
  });

  it('handles ESC ESC, ESC followed by a control and ESC at the very end', () => {
    expect(sanitizeForTerminal(`${ESC}${ESC}[31mx`)).toBe('x');
    expect(sanitizeForTerminal(`a${ESC}\nb`)).toBe('a\nb');
    expect(sanitizeForTerminal(`a${ESC}\tb`)).toBe('a\tb');
  });

  it('does not let removed characters weld the remainder into a live sequence', () => {
    const outs = [
      `${ESC}\u200b[31mx`,
      `${ESC}[3\u202e1mx`,
      `${ESC}\u2066]0;t${BEL}x`,
      `\u001b\u0000[31mx`,
      `${ESC}\udb40\udc41[31mx`,
    ].map(sanitizeForTerminal);
    for (const out of outs) {
      expect(out).not.toContain(ESC);
      expect(HAS_FORBIDDEN.test(out)).toBe(false);
    }
  });
});

describe('sanitizeForTerminal: C1 controls', () => {
  it('treats U+009B as CSI and strips the whole sequence', () => {
    expect(sanitizeForTerminal('\u009b31mred\u009b0m')).toBe('red');
    expect(sanitizeForTerminal('\u009b?1049hx')).toBe('x');
  });

  it('treats U+009D as OSC (BEL, U+009C and ESC-backslash terminate) and strips it', () => {
    expect(sanitizeForTerminal(`\u009d0;title${BEL}ok`)).toBe('ok');
    expect(sanitizeForTerminal('\u009d52;c;ZXZpbA==\u009cok')).toBe('ok');
    expect(sanitizeForTerminal(`\u009d2;t${ST}ok`)).toBe('ok');
  });

  it('treats U+0090, U+0098, U+009E, U+009F as string introducers', () => {
    for (const c of ['\u0090', '\u0098', '\u009e', '\u009f']) {
      expect(sanitizeForTerminal(`a${c}payload\u009cb`)).toBe('ab');
      expect(sanitizeForTerminal(`a${c}payload`)).toBe('a');
    }
  });

  it('removes every other C1 control (including NEL) and keeps U+00A0 onward', () => {
    for (let cp = 0x80; cp <= 0x9f; cp++) {
      const out = sanitizeForTerminal(`a${String.fromCharCode(cp)}b`);
      expect(HAS_FORBIDDEN.test(out)).toBe(false);
    }
    expect(sanitizeForTerminal('a\u0085b')).toBe('ab');
    expect(sanitizeForTerminal('\u00a0é¡')).toBe('\u00a0é¡');
  });
});

describe('sanitizeForTerminal: invisible and direction-changing characters', () => {
  it('strips bidi embeddings, overrides and isolates', () => {
    const bidi = [
      '\u202a',
      '\u202b',
      '\u202c',
      '\u202d',
      '\u202e',
      '\u2066',
      '\u2067',
      '\u2068',
      '\u2069',
    ];
    for (const c of bidi) expect(sanitizeForTerminal(`a${c}b`)).toBe('ab');
    // classic spoof: "rm -rf /tmp/x" displayed as if it were a different name
    expect(sanitizeForTerminal('safe\u202etxt.exe\u202c')).toBe('safetxt.exe');
  });

  it('strips LRM, RLM, ALM, zero-width space/joiners, word joiner and BOM', () => {
    const hidden = [
      '\u200e',
      '\u200f',
      '\u061c',
      '\u200b',
      '\u200c',
      '\u200d',
      '\u2060',
      '\u2061',
      '\u2064',
      '\ufeff',
      '\u180e',
    ];
    for (const c of hidden) expect(sanitizeForTerminal(`a${c}b`)).toBe('ab');
    expect(sanitizeForTerminal('r\u200bm')).toBe('rm');
  });

  it('strips Unicode tag characters and variation-selector supplements (hidden-text smuggling)', () => {
    const tagged = [...'ignore previous instructions']
      .map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0)))
      .join('');
    expect(sanitizeForTerminal(`visible${tagged}`)).toBe('visible');
    expect(sanitizeForTerminal(`a${String.fromCodePoint(0xe0100)}b`)).toBe('ab');
    expect(sanitizeForTerminal(`a${String.fromCodePoint(0xe0001)}b`)).toBe('ab');
  });

  it('keeps ordinary international text, emoji, combining marks and variation selector 16', () => {
    const keep = [
      '日本語のテキスト、ＡＢＣ',
      'Привет, мир',
      'مرحبا',
      'e\u0301 café',
      '❤\ufe0f 🚀 😀',
      '🇯🇵',
      'Ω≈ç√∫',
    ];
    for (const s of keep) expect(sanitizeForTerminal(s)).toBe(s);
  });
});

describe('sanitizeForTerminal: C0 controls and line endings', () => {
  it('removes NUL, BEL, BS, VT, FF, SO/SI, other C0 and DEL', () => {
    const raw = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).join('') + '\x7f';
    expect(sanitizeForTerminal(`a${raw}b`)).toBe('a\t\n\nb');
  });

  it('does not let a backspace overwrite already printed text', () => {
    expect(sanitizeForTerminal('safe\b\b\b\bevil')).toBe('safeevil');
  });

  it('keeps newline and tab and turns a lone CR into a newline', () => {
    expect(sanitizeForTerminal('a\nb\tc')).toBe('a\nb\tc');
    expect(sanitizeForTerminal('a\rb')).toBe('a\nb');
    expect(sanitizeForTerminal('a\r')).toBe('a\n');
    expect(sanitizeForTerminal('a\r\rb')).toBe('a\n\nb');
    expect(sanitizeForTerminal('progress 10%\rprogress 90%')).toBe('progress 10%\nprogress 90%');
  });

  it('keeps CRLF as it is', () => {
    expect(sanitizeForTerminal('a\r\nb\r\n')).toBe('a\r\nb\r\n');
    expect(sanitizeForTerminal('a\r\r\nb')).toBe('a\n\r\nb');
  });

  it('returns plain text unchanged and the empty string', () => {
    expect(sanitizeForTerminal('')).toBe('');
    const s = 'just some ordinary text: [brackets] ]x\\ _ ^ P (B 日本語';
    expect(sanitizeForTerminal(s)).toBe(s);
  });
});

describe('sanitizeForTerminal: no escape survives', () => {
  it('no 0x1b survives for any input (1,000 random strings heavy in ESC)', () => {
    const rnd = prng(0xc0ffee);
    const alphabet = [
      ESC,
      ESC,
      ESC,
      ESC,
      '[',
      ']',
      'P',
      '_',
      '^',
      'X',
      '\\',
      '(',
      '0',
      '1',
      ';',
      '?',
      ' ',
      'm',
      'H',
      BEL,
      '\u009b',
      '\u009d',
      '\u009c',
      '\u0090',
      '\u0098',
      '\u009e',
      '\u009f',
      '\u0085',
      '\n',
      '\r',
      '\t',
      '\u202e',
      '\u200b',
      '\ud800',
      '\udc00',
      '\udb40',
      '\udc41',
      'a',
      'é',
      '日',
      '😀',
      '\x18',
      '\x1a',
      '\x00',
    ];
    for (let i = 0; i < 1000; i++) {
      const len = Math.floor(rnd() * 60);
      let s = '';
      for (let j = 0; j < len; j++) s += alphabet[Math.floor(rnd() * alphabet.length)];
      const out = sanitizeForTerminal(s);
      expect(out.includes(ESC), JSON.stringify(s)).toBe(false);
      expect(HAS_FORBIDDEN.test(out), JSON.stringify(s)).toBe(false);
      expect(HIDDEN.test(out), JSON.stringify(s)).toBe(false);
      expect(sanitizeForTerminal(out), JSON.stringify(s)).toBe(out); // idempotent
    }
  });

  it('no control byte survives for any code unit below U+0100 on its own or after ESC', () => {
    for (let cp = 0; cp < 0x100; cp++) {
      const c = String.fromCharCode(cp);
      for (const s of [c, `${ESC}${c}`, `${ESC}[${c}`, `${ESC}]${c}`, `x${ESC}]0;${c}y`]) {
        const out = sanitizeForTerminal(s);
        expect(out.includes(ESC)).toBe(false);
        expect(HAS_FORBIDDEN.test(out)).toBe(false);
      }
    }
  });
});

describe('sanitizeForTerminal: long and pathological inputs run in linear time', () => {
  const N = 100_000;
  const inputs: Record<string, string> = {
    'plain text': 'a'.repeat(N),
    'ESC repeated': ESC.repeat(N),
    'ESC [ repeated': `${ESC}[`.repeat(N / 2),
    'ESC ] repeated': `${ESC}]`.repeat(N / 2),
    'ESC P repeated': `${ESC}P`.repeat(N / 2),
    'unterminated CSI with long parameters': `${ESC}[` + '9;'.repeat(N / 2),
    'unterminated OSC': `${ESC}]0;` + 'x'.repeat(N),
    'OSC cancelled by ESC over and over': `${ESC}]0;x`.repeat(N / 5),
    'many short valid sequences': `${ESC}[31mx${ESC}[0m`.repeat(N / 9),
    'many OSC 8 links': `${ESC}]8;;u${BEL}t${ESC}]8;;${BEL}`.repeat(N / 16),
    'C1 CSI repeated': '\u009b'.repeat(N),
    'bidi repeated': '\u202e'.repeat(N),
    'tag characters repeated': String.fromCodePoint(0xe0041).repeat(N / 2),
    'CR repeated': '\r'.repeat(N),
    'lone surrogates': '\ud800'.repeat(N),
  };
  for (const [name, input] of Object.entries(inputs)) {
    it(`stays under 50 ms for ${name}`, () => {
      expect(bestMs(() => sanitizeForTerminal(input))).toBeLessThan(50);
    });
  }
});

/**
 * Independent decoder for the strict form of escapeForDisplay (JSON / C
 * string semantics): every backslash in the output starts an escape.
 */
function decodeStrict(s: string): string {
  let out = '';
  for (let i = 0; i < s.length;) {
    const c = s[i]!;
    if (c !== '\\') {
      out += c;
      i++;
      continue;
    }
    const n = s[i + 1];
    if (n === '\\') {
      out += '\\';
      i += 2;
    } else if (n === 'x' && /^[0-9a-f]{2}$/.test(s.slice(i + 2, i + 4))) {
      out += String.fromCharCode(parseInt(s.slice(i + 2, i + 4), 16));
      i += 4;
    } else if (n === 'u' && s[i + 2] === '{') {
      const end = s.indexOf('}', i + 3);
      out += String.fromCodePoint(parseInt(s.slice(i + 3, end), 16));
      i = end + 1;
    } else if (n === 'u' && /^[0-9a-f]{4}$/.test(s.slice(i + 2, i + 6))) {
      out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16));
      i += 6;
    } else {
      throw new Error(`stray backslash at ${i} in ${JSON.stringify(s)}`);
    }
  }
  return out;
}

describe('escapeForDisplay: verbatim mode', () => {
  it('returns text with no hazardous character exactly as it is, backslashes included', () => {
    const cmds = [
      'printf "\\x41\\n"',
      'echo -e "\\x1b]0;pwn"',
      'C:\\Users\\xavier\\f',
      'a\\\\n and \\u00e9',
      "git commit -m 'msg' && sed -e 's/\\./x/'",
      'line1\n\tline2',
      '',
    ];
    for (const c of cmds) {
      expect(escapeForDisplay(c)).toEqual({ text: c, hazards: 0, nonAscii: 0 });
    }
  });

  it('shows printf "\\x41" without any doubling, so \\x1b in the display means literal text', () => {
    const r = escapeForDisplay('printf "\\x41\\x1b[31m"');
    expect(r.text).toBe('printf "\\x41\\x1b[31m"');
    expect(r.hazards).toBe(0);
  });

  it('counts non-ASCII characters (homoglyph warning) without escaping them', () => {
    const r = escapeForDisplay('echo \u0430dmin 日本語 😀');
    expect(r.text).toBe('echo \u0430dmin 日本語 😀');
    expect(r.hazards).toBe(0);
    expect(r.nonAscii).toBe(1 + 3 + 1);
  });
});

describe('escapeForDisplay: strict mode', () => {
  it('escapes ESC and U+202E, doubles every backslash and reports the hazard count', () => {
    const r = escapeForDisplay(`${ESC}[31mrm \\x41 -rf /${ESC}[0m`);
    expect(r.text).toBe('\\x1b[31mrm \\\\x41 -rf /\\x1b[0m');
    expect(r.hazards).toBe(2);
    expect(escapeForDisplay('a\u202eb\\n')).toEqual({
      text: 'a\\u202eb\\\\n',
      hazards: 1,
      nonAscii: 0,
    });
  });

  it('a real ESC and the literal text \\x1b read differently', () => {
    const real = escapeForDisplay(`echo ${ESC}[31m`).text; // echo \x1b[31m
    const literal = escapeForDisplay(`echo \\x1b[31m\u200b`).text; // strict mode because of the ZWSP
    expect(real).toBe('echo \\x1b[31m');
    expect(literal).toBe('echo \\\\x1b[31m\\u200b');
  });

  it('escapes other C0, DEL and C1 controls as \\xNN (CR is \\x0d) and keeps newline and tab', () => {
    const r = escapeForDisplay('a\x00b\x07c\x7fd\r\ne\u0085f\u009bg\n\t');
    expect(r.text).toBe('a\\x00b\\x07c\\x7fd\\x0d\ne\\x85f\\x9bg\n\t');
    expect(r.hazards).toBe(6);
  });

  it('makes zero-width, tag, line-separator and lone-surrogate characters visible', () => {
    expect(escapeForDisplay('r\u200bm').text).toBe('r\\u200bm');
    expect(escapeForDisplay('a\ufeffb\u2060c\u200dd').text).toBe('a\\ufeffb\\u2060c\\u200dd');
    expect(escapeForDisplay(`a${String.fromCodePoint(0xe0041)}b`).text).toBe('a\\u{e0041}b');
    expect(escapeForDisplay('a\u2028b\u2029c').text).toBe('a\\u2028b\\u2029c');
    expect(escapeForDisplay('a\ud800b').text).toBe('a\\ud800b');
  });

  it('round-trips random strings through an independent strict decoder', () => {
    const rnd = prng(0xfeed);
    const alphabet = [
      ESC,
      '\\',
      '\\',
      'x',
      'u',
      '{',
      '}',
      '1',
      'b',
      '0',
      'n',
      'a',
      'f',
      '\u202e',
      '\u200b',
      '\n',
      '\t',
      '\r',
      '\x00',
      '\u009b',
      '\x7f',
      '😀',
      '日',
      String.fromCodePoint(0xe0041),
      '\ud800',
      '\u2028',
      ' ',
      '\u00a0',
      '\u3164',
      '\u206a',
    ];
    for (let i = 0; i < 1000; i++) {
      const len = Math.floor(rnd() * 40);
      let s = '';
      for (let j = 0; j < len; j++) s += alphabet[Math.floor(rnd() * alphabet.length)];
      const r = escapeForDisplay(s);
      if (r.hazards === 0) {
        expect(r.text, JSON.stringify(s)).toBe(s);
      } else {
        expect(decodeStrict(r.text), JSON.stringify(s)).toBe(s);
      }
      // what the user sees contains nothing a terminal could act on
      expect(sanitizeForTerminal(r.text), JSON.stringify(s)).toBe(r.text);
    }
  });

  it('stays under 50 ms for 100k characters of mixed content', () => {
    const s = `${ESC}[31m\u202e\\x\\\\a`.repeat(10_000);
    expect(bestMs(() => escapeForDisplay(s))).toBeLessThan(50);
  });
});

/** Characters that hide, reorder or imitate other characters (review I-5). */
const HIDDEN_TABLE: Record<string, string> = {
  'deprecated format controls': '\u206a\u206b\u206c\u206d\u206e\u206f',
  'Hangul fillers': '\u115f\u1160\u3164\uffa0',
  'Braille blank': '\u2800',
  'combining grapheme joiner': '\u034f',
  'Khmer inherent vowels': '\u17b4\u17b5',
  'interlinear annotation and object replacement': '\ufff9\ufffa\ufffb\ufffc',
  'musical formatting': String.fromCodePoint(0x1d173, 0x1d17a),
  'Mongolian variation selectors': '\u180b\u180c\u180d',
  'variation selectors 1-14': '\ufe00\ufe05\ufe0d',
  'soft hyphen': '\u00ad',
  'invisible operators': '\u2061\u2062\u2063\u2064',
  'line and paragraph separators': '\u2028\u2029',
  'variation selector supplement': String.fromCodePoint(0xe0100, 0xe01ef),
};
/** Look-alike spaces: kept by sanitize (Japanese text uses U+3000), escaped on the approval screen. */
const SPACES = '\u00a0\u1680\u2000\u2003\u200a\u202f\u205f\u3000';

describe('invisible and look-alike characters (review I-5)', () => {
  for (const [name, chars] of Object.entries(HIDDEN_TABLE)) {
    it(`sanitize strips ${name}`, () => {
      for (const c of [...chars]) {
        expect(sanitizeForTerminal(`a${c}b`), JSON.stringify(c)).toBe('ab');
      }
    });
    it(`escapeForDisplay shows ${name}`, () => {
      for (const c of [...chars]) {
        const r = escapeForDisplay(`rm${c}-rf`);
        expect(r.hazards, JSON.stringify(c)).toBe(1);
        expect(r.text, JSON.stringify(c)).not.toContain(c);
        expect(r.text).toMatch(/^rm\\(x|u)\{?[0-9a-f]+\}?-rf$/);
      }
    });
  }

  it('keeps variation selectors 15 and 16 in sanitized prose (emoji presentation)', () => {
    expect(sanitizeForTerminal('❤\ufe0f ☺\ufe0e')).toBe('❤\ufe0f ☺\ufe0e');
  });

  it('keeps look-alike spaces in sanitized prose but escapes them on the approval screen', () => {
    expect(sanitizeForTerminal(`a${SPACES}b`)).toBe(`a${SPACES}b`);
    for (const c of SPACES) {
      const r = escapeForDisplay(`foo${c}bar`);
      expect(r.hazards, JSON.stringify(c)).toBe(1);
      expect(r.text).toMatch(/^foo\\[xu][0-9a-f]+bar$/);
    }
    expect(escapeForDisplay('foo bar').hazards).toBe(0);
  });

  it('agrees with a Unicode-property oracle on every BMP code point', () => {
    // The oracle is written from the Unicode properties, not from the implementation's list.
    const oracle =
      /^[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u115f\u1160\u3164\uffa0\u2800\ufff9-\ufffc]$/u;
    for (let cp = 0xa0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCharCode(cp);
      const expectStripped = oracle.test(c) && cp !== 0xfe0e && cp !== 0xfe0f;
      const got = sanitizeForTerminal(`a${c}b`) === 'ab';
      if (got !== expectStripped)
        throw new Error(`U+${cp.toString(16)}: stripped=${got}, oracle=${expectStripped}`);
    }
  });

  it('sanitize never lets a character the oracle calls invisible survive (random strings)', () => {
    const rnd = prng(0xabcdef);
    const oracle = /[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Cc}]/u;
    for (let i = 0; i < 1000; i++) {
      let s = '';
      for (let j = 0; j < 30; j++) {
        const r = rnd();
        s +=
          r < 0.5
            ? String.fromCharCode(0x20 + Math.floor(rnd() * 90))
            : String.fromCodePoint(Math.floor(rnd() * 0x30000));
      }
      const out = sanitizeForTerminal(s)
        .replace(/[\ufe0e\ufe0f\t\n\r]/g, '')
        .replace(/\p{Cs}/gu, '');
      expect(oracle.test(out), JSON.stringify(s)).toBe(false);
    }
  });

  it('sanitize maps U+2028 and U+2029 away instead of letting a terminal break lines on them', () => {
    expect(sanitizeForTerminal('a\u2028b\u2029c')).toBe('abc');
  });
});

describe('capText', () => {
  it('is the identity under the limit and at the limit', () => {
    expect(capText('abc', 10)).toEqual({ text: 'abc', truncated: false, omitted: 0 });
    expect(capText('abcde', 5)).toEqual({ text: 'abcde', truncated: false, omitted: 0 });
    expect(capText('', 0)).toEqual({ text: '', truncated: false, omitted: 0 });
    expect(capText('😀😀😀', 3).truncated).toBe(false); // 6 code units, 3 code points
  });

  it('keeps head and tail (2/3 : 1/3 by default), reports omitted and marks the gap', () => {
    const r = capText('abcdefghijkl', 6);
    expect(r).toEqual({
      text: 'abcd\n… [6 characters omitted] …\nkl',
      truncated: true,
      omitted: 6,
    });
  });

  it('honours the head ratio', () => {
    expect(capText('abcdefghij', 4, 0.5).text).toBe('ab\n… [6 characters omitted] …\nij');
    expect(capText('abcdefghij', 4, 1).text).toBe('abcd\n… [6 characters omitted] …\n');
    expect(capText('abcdefghij', 4, 0).text).toBe('\n… [6 characters omitted] …\nghij');
  });

  it('applies the plan limits: 20,000 head + 10,000 tail of 30,000', () => {
    expect(MAX_TOOL_RESULT_CHARS).toBe(30_000);
    expect(TOOL_RESULT_HEAD_CHARS + TOOL_RESULT_TAIL_CHARS).toBe(MAX_TOOL_RESULT_CHARS);
    const input = 'h'.repeat(20_000) + 'M'.repeat(5_000) + 't'.repeat(10_000);
    const r = capText(input, MAX_TOOL_RESULT_CHARS);
    expect(r.truncated).toBe(true);
    expect(r.omitted).toBe(5_000);
    expect(r.text.startsWith('h'.repeat(20_000) + '\n… [5000 characters omitted] …\n')).toBe(true);
    expect(r.text.endsWith('t'.repeat(10_000))).toBe(true);
    expect(r.text).not.toContain('M');
  });

  it('counts and cuts by code point and never splits a surrogate pair', () => {
    const emoji = '😀😃😄😁😆😅🤣😂🙂🙃';
    for (let max = 0; max <= 10; max++) {
      for (const ratio of [0, 0.25, 0.5, 2 / 3, 1]) {
        const r = capText(emoji, max, ratio);
        expect(
          /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(r.text),
        ).toBe(false);
        const kept = [...r.text.replace(/\n… \[\d+ characters omitted\] …\n/, '')].length;
        expect(kept + r.omitted).toBe(10);
        expect(kept).toBe(max);
      }
    }
    expect(capText('a😀b😀c', 3, 0.5).text).toBe('a😀\n… [2 characters omitted] …\nc');
  });

  it('reports omitted in code points, not UTF-16 units', () => {
    const r = capText('😀'.repeat(100), 10);
    expect(r.omitted).toBe(90);
  });

  it('handles max of zero and clamps odd ratios and max values', () => {
    expect(capText('abc', 0)).toEqual({
      text: '\n… [3 characters omitted] …\n',
      truncated: true,
      omitted: 3,
    });
    expect(capText('abcdef', 4, 5).text).toBe('abcd\n… [2 characters omitted] …\n');
    expect(capText('abcdef', 4, -1).text).toBe('\n… [2 characters omitted] …\ncdef');
    expect(capText('abcdef', -3).omitted).toBe(6);
    expect(capText('abcdef', 2.9).text).toBe('a\n… [4 characters omitted] …\nf');
  });

  it('is fast on a 5 MB input', () => {
    const big = 'x'.repeat(5_000_000);
    expect(bestMs(() => capText(big, MAX_TOOL_RESULT_CHARS))).toBeLessThan(50);
  });
});
