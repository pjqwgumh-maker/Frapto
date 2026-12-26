// SPDX-License-Identifier: Apache-2.0
//
// `scrub` is the last line before the screen, and it has to hold on its own: Ink removes some escape sequences too,
// but the program must not depend on that. Every class of character that can change what a person sees, hide
// something from them, or move the cursor is checked here, directly.
import { describe, expect, it } from 'vitest';
import { GATE_TAG, neutraliseMarks, scrub, scrubLine } from './safe.ts';

const MARK = '\ufffd';

describe('scrub', () => {
  it('replaces every C0 control but the newline (ESC, BEL, BS, CR, NUL, VT, FF, and DEL)', () => {
    for (let c = 0; c < 0x20; c++) {
      if (c === 0x0a || c === 0x0d || c === 0x09) continue;
      expect(scrub(`a${String.fromCharCode(c)}b`), `U+${c.toString(16)}`).toBe(`a${MARK}b`);
    }
    expect(scrub('a\x7fb')).toBe(`a${MARK}b`);
  });

  it('an escape sequence cannot survive: the ESC is gone and what follows is plain text', () => {
    const out = scrub('x\x1b[2J\x1b]0;title\x07\x1b[?1049h y');
    expect(out).not.toContain('\x1b');
    expect(out).not.toContain('\x07');
    expect(out).toContain('x');
  });

  it('replaces every C1 control (CSI 0x9b, OSC 0x9d, ...)', () => {
    for (let c = 0x80; c <= 0x9f; c++) {
      expect(scrub(`a${String.fromCharCode(c)}b`), `U+${c.toString(16)}`).toBe(`a${MARK}b`);
    }
  });

  it('replaces bidi controls, isolates and marks (Trojan Source and filename spoofing)', () => {
    for (const c of [
      '\u202a',
      '\u202b',
      '\u202c',
      '\u202d',
      '\u202e',
      '\u2066',
      '\u2067',
      '\u2068',
      '\u2069',
      '\u200e',
      '\u200f',
      '\u061c',
    ]) {
      expect(scrub(`a${c}b`), c.codePointAt(0)?.toString(16)).toBe(`a${MARK}b`);
    }
  });

  it('replaces zero-width characters, BOM, soft hyphen and line/paragraph separators', () => {
    for (const c of [
      '\u200b',
      '\u200c',
      '\u200d',
      '\u2060',
      '\ufeff',
      '\u00ad',
      '\u2028',
      '\u2029',
      '\u180e',
    ]) {
      expect(scrub(`a${c}b`), c.codePointAt(0)?.toString(16)).toBe(`a${MARK}b`);
    }
  });

  it('replaces tag characters (invisible text smuggling), as whole code points', () => {
    const hidden = String.fromCodePoint(0xe0041, 0xe0042, 0xe007f); // "AB" in tags, and cancel
    expect(scrub(`a${hidden}b`)).toBe(`a${MARK}${MARK}${MARK}b`);
  });

  it('replaces the supplementary variation selectors (they hide data after a letter) but keeps VS15/VS16', () => {
    expect(scrub(`a${String.fromCodePoint(0xe0100)}b`)).toBe(`a${MARK}b`);
    expect(scrub(`a${String.fromCodePoint(0xe01ef)}b`)).toBe(`a${MARK}b`);
    expect(scrub('a\ufe01b')).toBe(`a${MARK}b`);
    expect(scrub('\u2764\ufe0f')).toBe('\u2764\ufe0f'); // an emoji presentation selector is part of a real emoji
    expect(scrub('\u2764\ufe0e')).toBe('\u2764\ufe0e');
  });

  it('replaces a lone surrogate and keeps a real pair', () => {
    expect(scrub('a\ud800b')).toBe(`a${MARK}b`);
    expect(scrub('a\udc00b')).toBe(`a${MARK}b`);
    expect(scrub('a\ud83d')).toBe(`a${MARK}`);
    expect(scrub('\ud83d\ude00')).toBe('\u{1f600}');
  });

  it('limits stacked combining marks (zalgo) so one letter cannot take over rows above and below', () => {
    const zalgo =
      'e' +
      '\u0301\u0302\u0303\u0304\u0305\u0306\u0307\u0308\u0309\u030a\u030b\u030c\u030d\u030e\u030f'.repeat(
        4,
      );
    const out = scrub(zalgo);
    expect(out.startsWith('e')).toBe(true);
    expect([...out].length).toBeLessThanOrEqual(1 + 3);
    // ordinary text is untouched: accents, Japanese voiced marks, a flag, a family emoji
    expect(scrub('e\u0301 \u304b\u3099 \u{1f1ef}\u{1f1f5} \u{1f468}\u200d\u{1f469}')).toBe(
      `e\u0301 \u304b\u3099 \u{1f1ef}\u{1f1f5} \u{1f468}${MARK}\u{1f469}`,
    );
  });

  it('tabs become two spaces, CRLF and CR become one newline, plain text is untouched', () => {
    expect(scrub('a\tb\r\nc\rd')).toBe('a  b\nc\nd');
    expect(scrub('日本語 text ✓ — “quoted”')).toBe('日本語 text ✓ — “quoted”');
  });

  it('the replacement mark can be chosen', () => {
    expect(scrub('a\x1bb', '?')).toBe('a?b');
  });
});

describe('scrubLine', () => {
  it('is one line: newlines are a space, controls are marks', () => {
    expect(scrubLine('a\nb\x1b[0mc')).toBe(`a b${MARK}[0mc`);
  });
});

describe('neutraliseMarks', () => {
  it('defangs a row that imitates the gate tag or a rail glyph, in any spelling', () => {
    for (const l of [
      '[GATE] Approval needed',
      '[gate] x',
      '  [ G A T E ] x',
      '［ＧＡＴＥ］ x',
      '▌ Approval needed',
      '█ x',
      '▎ you',
      '▏ x',
      '▕ x',
    ]) {
      const out = neutraliseMarks(l);
      expect(out, l).toContain(MARK);
      expect(out.includes(GATE_TAG), l).toBe(false);
    }
  });

  it('leaves other rows alone, including a tag that is not at the start', () => {
    const text = 'Use [GATE] in the middle.\nA ▌ later.\nplain';
    expect(neutraliseMarks(text)).toBe(text);
  });

  it('works row by row', () => {
    expect(neutraliseMarks('ok\n[GATE] no\nok')).toBe(`ok\n${MARK}GATE] no\nok`);
  });
});
