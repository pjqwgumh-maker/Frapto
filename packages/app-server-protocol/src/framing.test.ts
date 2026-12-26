// SPDX-License-Identifier: Apache-2.0
// The framing layer reads UNTRUSTED bytes from a peer process, so these tests are adversarial: every hostile input is a
// way real input could arrive (cut anywhere by the pipe, hostile, buggy), and every rejection is checked for what it
// must NOT carry (the input) and for what must still work afterwards (the next good line).
import { describe, expect, test, vi } from 'vitest';
import { MAX_JSON_DEPTH, MAX_LINE_BYTES_IN } from './limits';
import {
  FrameWriter,
  LineSplitter,
  parseFrameText,
  type ByteSink,
  type LineEvent,
  type RejectReason,
  type SendResult,
} from './framing';
import { s, validate } from './schema';

// ---------- helpers ----------

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

type Part = string | number[] | Uint8Array;
function bytes(...parts: Part[]): Uint8Array {
  const chunks = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : Uint8Array.from(p)));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
const line = (text: string): LineEvent => ({ kind: 'line', text });
const rej = (reason: RejectReason, n: number): LineEvent => ({
  kind: 'rejected',
  reason,
  bytes: n,
});
const SMALL = { maxLineBytes: 64, maxDepth: 8 };

/** Everything the splitter says about a stream cut into the given chunks, then end(). */
function run(
  chunks: Uint8Array[],
  o: { maxLineBytes: number; maxDepth: number } = SMALL,
): LineEvent[] {
  const sp = new LineSplitter(o);
  const out: LineEvent[] = [];
  for (const c of chunks) out.push(...sp.push(c));
  out.push(...sp.end());
  return out;
}
const whole = (b: Uint8Array, o = SMALL): LineEvent[] => run([b], o);
function oneByOne(b: Uint8Array): Uint8Array[] {
  return Array.from(b, (x) => Uint8Array.of(x));
}
function repeatBytes(unit: number[], n: number): Uint8Array {
  const out = new Uint8Array(unit.length * n);
  for (let i = 0; i < n; i++) out.set(unit, i * unit.length);
  return out;
}

// ---------- the splitter ----------

describe('LineSplitter: lines', () => {
  test('splits on LF and CRLF', () => {
    expect(whole(bytes('{"a":1}\n{"b":2}\r\n{"c":3}\n'))).toEqual([
      line('{"a":1}'),
      line('{"b":2}'),
      line('{"c":3}'),
    ]);
  });

  test('a CR that is not followed by LF is data, and only one CR before the LF is the terminator', () => {
    // JSON treats CR as white space outside strings; it is never a line break here (only LF is).
    expect(whole(bytes('[1,\r2]\n'))).toEqual([line('[1,\r2]')]);
    expect(whole(bytes('[1]\r\r\n'))).toEqual([line('[1]\r')]);
  });

  test('an empty line is skipped, whatever its terminator', () => {
    expect(whole(bytes('\n\r\n\n{"a":1}\n\n\r\n'))).toEqual([line('{"a":1}')]);
    expect(whole(bytes('\n\n\n\n'))).toEqual([]);
    expect(whole(new Uint8Array(0))).toEqual([]);
  });

  test('a line that is only white space is NOT skipped (it is not empty; the JSON parser rejects it)', () => {
    expect(whole(bytes('  \n'))).toEqual([line('  ')]);
  });

  test('a final line without a newline is returned by end()', () => {
    const sp = new LineSplitter(SMALL);
    expect(sp.push(bytes('{"a":1}\n{"b":2}'))).toEqual([line('{"a":1}')]);
    expect(sp.bufferedBytes).toBe(7);
    expect(sp.end()).toEqual([line('{"b":2}')]);
    expect(sp.bufferedBytes).toBe(0);
    expect(sp.end()).toEqual([]);
  });

  test('a final line that is cut short is rejected as truncated, not returned', () => {
    expect(whole(bytes('{"a":'))).toEqual([rej('truncated', 5)]);
    expect(whole(bytes('{"a":"abc'))).toEqual([rej('truncated', 9)]);
    expect(whole(bytes('{"a":"abc\\'))).toEqual([rej('truncated', 10)]);
    expect(whole(bytes('[[1,2],[3'))).toEqual([rej('truncated', 9)]);
    // a final line that ends in the middle of a character is invalid UTF-8 first
    expect(whole(bytes('{"a":"', [0xe2, 0x82]))).toEqual([rej('invalid_utf8', 8)]);
    // complete, unterminated: returned (a JSON object cannot become valid by being cut)
    expect(whole(bytes('{"a":"b"}'))).toEqual([line('{"a":"b"}')]);
    // a final lone CR is an empty line
    expect(whole(bytes('{"a":1}\n\r'))).toEqual([line('{"a":1}')]);
  });

  test('a terminated line that is cut short is NOT "truncated": the JSON parser says so', () => {
    expect(whole(bytes('{"a":\n'))).toEqual([line('{"a":')]);
  });

  test('push after end() starts a fresh stream', () => {
    const sp = new LineSplitter(SMALL);
    sp.push(bytes('{"a":'));
    expect(sp.end()).toEqual([rej('truncated', 5)]);
    expect(sp.push(bytes('[1]\n'))).toEqual([line('[1]')]);
    expect(sp.end()).toEqual([]);
  });

  test('U+2028 and U+2029 inside JSON strings are valid and do not split the line', () => {
    const text = '{"t":"a\u2028b\u2029c\u0085d\ufeffe"}';
    const events = whole(bytes(text, '\n', '{"n":1}\n'));
    expect(events).toEqual([line(text), line('{"n":1}')]);
    const first = events[0];
    expect(first?.kind === 'line' && JSON.parse(first.text)).toEqual({
      t: 'a\u2028b\u2029c\u0085d\ufeffe',
    });
    expect(run(oneByOne(bytes(text, '\n')))).toEqual([line(text)]);
  });

  test('a lone surrogate ESCAPE is plain ASCII to the framing; the schema layer is what refuses it', () => {
    const text = '{"t":"\\ud800"}';
    const events = whole(bytes(text, '\n'));
    expect(events).toEqual([line(text)]);
    const parsed = parseFrameText(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const r = validate(s.object({ t: s.string() }), parsed.value);
      expect(r.ok).toBe(false);
    }
  });
});

describe('LineSplitter: UTF-8', () => {
  const MIXED = '{"t":"é€😀 \u2028 ü","k":"ß"}';

  test('a UTF-8 character split across chunks is decoded once (one byte at a time)', () => {
    const b = bytes(MIXED, '\n', MIXED, '\r\n');
    expect(run(oneByOne(b), { maxLineBytes: 256, maxDepth: 8 })).toEqual([
      line(MIXED),
      line(MIXED),
    ]);
  });

  test('a split at EVERY byte position gives the same lines as no split', () => {
    const b = bytes(MIXED, '\n', 'é\n', '😀', '\r\n', '{"€":"\ufeff"}\n', MIXED);
    const o = { maxLineBytes: 256, maxDepth: 8 };
    const expected = whole(b, o);
    expect(expected.length).toBe(5);
    for (let i = 0; i <= b.length; i++) {
      expect(run([b.subarray(0, i), b.subarray(i)], o)).toEqual(expected);
    }
  });

  test('invalid UTF-8 rejects only that line; the next line is read', () => {
    const cases: [string, number[]][] = [
      ['a continuation byte alone', [0x80]],
      ['a start byte cut short by the newline', [0xc3]],
      ['an overlong 2-byte form', [0xc0, 0x80]],
      ['an overlong 3-byte form', [0xe0, 0x80, 0x80]],
      ['an encoded surrogate', [0xed, 0xa0, 0x80]],
      ['above U+10FFFF', [0xf4, 0x90, 0x80, 0x80]],
      ['a 5-byte form', [0xf8, 0x88, 0x80, 0x80, 0x80]],
      ['0xFF', [0xff]],
    ];
    for (const [name, bad] of cases) {
      const input = bytes('{"a":"', bad, '"}\n{"ok":true}\n');
      const n = '{"a":"'.length + bad.length + '"}'.length;
      expect(whole(input), name).toEqual([rej('invalid_utf8', n), line('{"ok":true}')]);
      expect(run(oneByOne(input)), `${name} (1 byte at a time)`).toEqual([
        rej('invalid_utf8', n),
        line('{"ok":true}'),
      ]);
    }
  });

  test('invalid UTF-8 is rejected, never replaced by U+FFFD; a real U+FFFD is fine', () => {
    for (const e of whole(bytes('{"a":"', [0xff, 0xfe], '"}\n'))) expect(e.kind).toBe('rejected');
    expect(whole(bytes('{"a":"\ufffd"}\n'))).toEqual([line('{"a":"\ufffd"}')]);
  });

  test('a lead byte at the end of one line does not borrow the first byte of the next', () => {
    expect(whole(bytes([0xe2, 0x82], '\n', [0xac], '\n'))).toEqual([
      rej('invalid_utf8', 2),
      rej('invalid_utf8', 1),
    ]);
  });
});

describe('LineSplitter: NUL and BOM', () => {
  test('a line with a NUL byte anywhere is rejected, the next line is read', () => {
    for (const input of [
      bytes([0], '{"a":1}\n'),
      bytes('{"a":', [0], '1}\n'),
      bytes('{"a":1}', [0], '\n'),
      bytes('{"a":"x', [0], '"}\n'),
    ]) {
      const n = input.length - 1;
      expect(whole(bytes(input, '[1]\n'))).toEqual([rej('nul', n), line('[1]')]);
    }
  });

  test('the text \\u0000 (escape, no NUL byte) is fine here', () => {
    expect(whole(bytes('{"a":"\\u0000"}\n'))).toEqual([line('{"a":"\\u0000"}')]);
  });

  test('a leading BOM rejects the line, at the start of any line, however it is chunked', () => {
    const input = bytes([0xef, 0xbb, 0xbf], '{"a":1}\n[2]\n', [0xef, 0xbb, 0xbf], '[3]\n[4]\n');
    const expected = [rej('bom', 10), line('[2]'), rej('bom', 6), line('[4]')];
    expect(whole(input)).toEqual(expected);
    expect(run(oneByOne(input))).toEqual(expected);
    expect(whole(bytes([0xef, 0xbb, 0xbf], '\n'))).toEqual([rej('bom', 3)]);
    expect(whole(bytes([0xef, 0xbb, 0xbf]))).toEqual([rej('bom', 3)]);
  });

  test('a BOM inside a line is an ordinary character and is kept', () => {
    expect(whole(bytes('["\ufeff"]\n'))).toEqual([line('["\ufeff"]')]);
    expect(whole(bytes(' \ufeff[1]\n'))).toEqual([line(' \ufeff[1]')]);
  });

  test('when several things are wrong the reason is the first of: bom, nul, invalid_utf8, too_deep', () => {
    const bom = [0xef, 0xbb, 0xbf];
    expect(whole(bytes(bom, [0], [0xff], '[[[[[[[[[[\n')).map(reasonOf)).toEqual(['bom']);
    expect(whole(bytes([0], [0xff], '[[[[[[[[[[\n')).map(reasonOf)).toEqual(['nul']);
    expect(whole(bytes([0xff], '[[[[[[[[[[\n')).map(reasonOf)).toEqual(['invalid_utf8']);
    expect(whole(bytes('[[[[[[[[[[\n')).map(reasonOf)).toEqual(['too_deep']);
  });
});

function reasonOf(e: LineEvent): string {
  return e.kind === 'rejected' ? e.reason : 'line';
}

describe('LineSplitter: the size limit', () => {
  const o = { maxLineBytes: 16, maxDepth: 8 };
  const pad = (n: number): string => `"${'x'.repeat(n - 2)}"`; // a JSON string of exactly n bytes

  test('a line of exactly maxLineBytes passes and one byte more is rejected (LF and CRLF)', () => {
    expect(whole(bytes(pad(16), '\n'), o)).toEqual([line(pad(16))]);
    expect(whole(bytes(pad(16), '\r\n'), o)).toEqual([line(pad(16))]);
    expect(whole(bytes(pad(17), '\n'), o)).toEqual([rej('too_long', 17)]);
    expect(whole(bytes(pad(17), '\r\n'), o)).toEqual([rej('too_long', 17)]);
    // the same without a final newline (end())
    expect(whole(bytes(pad(16)), o)).toEqual([line(pad(16))]);
    expect(whole(bytes(pad(16), '\r'), o)).toEqual([line(pad(16))]);
    expect(whole(bytes(pad(17)), o)).toEqual([rej('too_long', 17)]);
    expect(whole(bytes(pad(17), '\r'), o)).toEqual([rej('too_long', 17)]);
  });

  test('the limit counts bytes, not characters', () => {
    // 5 x U+20AC (3 bytes) + 2 quotes = 17 bytes
    const euro = `"${'\u20ac'.repeat(5)}"`;
    expect(enc.encode(euro).length).toBe(17);
    expect(whole(bytes(euro, '\n'), o)).toEqual([rej('too_long', 17)]);
    expect(whole(bytes(`"${'\u20ac'.repeat(4)}x"`, '\n'), o)).toEqual([
      line(`"${'\u20ac'.repeat(4)}x"`),
    ]);
  });

  test('the same verdicts one byte at a time', () => {
    const cases: [Uint8Array, LineEvent[]][] = [
      [bytes(pad(16), '\r\n'), [line(pad(16))]],
      [bytes(pad(17), '\r\n'), [rej('too_long', 17)]],
      [
        bytes(pad(16), '\n', pad(40), '\n', pad(16), '\n'),
        [line(pad(16)), rej('too_long', 17), line(pad(16))],
      ],
      [bytes(pad(17), '\n'), [rej('too_long', 17)]],
    ];
    for (const [input, expected] of cases) {
      expect(run(oneByOne(input), o)).toEqual(expected);
      expect(whole(input, o)).toEqual(expected);
    }
  });

  test('an oversized line is reported as soon as it is known to be too long, before its newline', () => {
    const sp = new LineSplitter(o);
    expect(sp.push(bytes('x'.repeat(16)))).toEqual([]);
    expect(sp.push(bytes('x'))).toEqual([]); // 17 bytes: could still be 16 + CR
    expect(sp.push(bytes('x'))).toEqual([rej('too_long', 17)]);
    expect(sp.push(bytes('x'.repeat(1000)))).toEqual([]); // the rest is skipped, silently
    expect(sp.push(bytes('\n[1]\n'))).toEqual([line('[1]')]);
  });

  test(
    'an oversized line is skipped to the next newline without buffering it',
    { timeout: 300_000 },
    () => {
      const big = { maxLineBytes: MAX_LINE_BYTES_IN, maxDepth: 8 };
      const sp = new LineSplitter(big);
      const block = new Uint8Array(4 * 1024 * 1024).fill(0x61);
      const events: LineEvent[] = [];
      // 256 x 4 MiB = 1 GiB of one line that never ends
      for (let i = 0; i < 256; i++) {
        events.push(...sp.push(block));
        if (sp.bufferCapacity > big.maxLineBytes + 2 || sp.bufferedBytes > big.maxLineBytes + 1)
          throw new Error(`the splitter buffered ${sp.bufferedBytes} bytes at block ${i}`);
      }
      expect(events).toEqual([rej('too_long', MAX_LINE_BYTES_IN + 1)]);
      expect(sp.bufferedBytes).toBe(0);
      // the newline ends the skipped line and the next line is intact
      expect(sp.push(bytes('\n{"ok":true}\n'))).toEqual([line('{"ok":true}')]);
      expect(sp.end()).toEqual([]);
    },
  );

  test('the line after an oversized one is intact (any chunking), and two oversized lines are two events', () => {
    const input = bytes(pad(50), '\n', '{"a":1}\n', pad(99), '\r\n', pad(20), '\n', '[2]\n');
    const expected = [
      rej('too_long', 17),
      line('{"a":1}'),
      rej('too_long', 17),
      rej('too_long', 17),
      line('[2]'),
    ];
    expect(whole(input, o)).toEqual(expected);
    expect(run(oneByOne(input), o)).toEqual(expected);
  });

  test('bytes after the limit are not looked at: no second event for a NUL or bad UTF-8 in the skipped part', () => {
    const input = bytes(pad(16), 'x', [0, 0xff, 0xef, 0xbb, 0xbf], '[[[[[[[[[[[[\n[1]\n');
    expect(whole(input, o)).toEqual([rej('too_long', 17), line('[1]')]);
  });

  test('an oversized line at the end of the stream is one event; end() adds nothing', () => {
    const sp = new LineSplitter(o);
    expect(sp.push(bytes('x'.repeat(5000)))).toEqual([rej('too_long', 17)]);
    expect(sp.end()).toEqual([]);
    expect(sp.bufferedBytes).toBe(0);
    expect(sp.push(bytes('[1]\n'))).toEqual([line('[1]')]); // and the splitter is not stuck skipping
  });

  test('the internal buffer never exceeds maxLineBytes + 2, whatever the lines are', () => {
    const sp = new LineSplitter(o);
    const input = bytes(pad(16), '\n', pad(300), '\n', pad(16), '\r\n', 'x'.repeat(40), '\n');
    const events: LineEvent[] = [];
    for (const c of oneByOne(input)) {
      events.push(...sp.push(c));
      expect(sp.bufferCapacity).toBeLessThanOrEqual(o.maxLineBytes + 2);
      expect(sp.bufferedBytes).toBeLessThanOrEqual(o.maxLineBytes + 1);
    }
    expect(events).toEqual([
      line(pad(16)),
      rej('too_long', 17),
      line(pad(16)),
      rej('too_long', 17),
    ]);
  });
});

describe('LineSplitter: depth', () => {
  const o = { maxLineBytes: MAX_LINE_BYTES_IN, maxDepth: MAX_JSON_DEPTH };

  test('1 MiB of [ is rejected as too_deep without calling JSON.parse', { timeout: 60_000 }, () => {
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const input = bytes(new Uint8Array(MAX_LINE_BYTES_IN).fill(0x5b), '\n{"ok":1}\n');
      expect(whole(input, o)).toEqual([rej('too_deep', MAX_LINE_BYTES_IN), line('{"ok":1}')]);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  test('exactly maxDepth levels pass and one more is rejected (arrays, objects and a mix)', () => {
    const deep = (n: number): string => '['.repeat(n) + ']'.repeat(n);
    const deepObj = (n: number): string => '{"a":'.repeat(n - 1) + '{}' + '}'.repeat(n - 1);
    const mixed = (n: number): string =>
      '[{"a":'.repeat(Math.floor(n / 2)) + '1' + '}]'.repeat(Math.floor(n / 2));
    const small = { maxLineBytes: 4096, maxDepth: 5 };
    expect(whole(bytes(deep(5), '\n'), small)).toEqual([line(deep(5))]);
    expect(whole(bytes(deep(6), '\n'), small)).toEqual([rej('too_deep', 12)]);
    expect(whole(bytes(deepObj(5), '\n'), small).map(reasonOf)).toEqual(['line']);
    expect(whole(bytes(deepObj(6), '\n'), small).map(reasonOf)).toEqual(['too_deep']);
    expect(whole(bytes(mixed(4), '\n'), small).map(reasonOf)).toEqual(['line']);
    expect(whole(bytes(mixed(6), '\n'), small).map(reasonOf)).toEqual(['too_deep']);
  });

  test('the depth is the number of OPEN containers at once, not the total (siblings do not add up)', () => {
    const small = { maxLineBytes: 4096, maxDepth: 3 };
    const wide = `[${'[1],'.repeat(500)}[2]]`;
    expect(whole(bytes(wide, '\n'), small)).toEqual([line(wide)]);
  });

  test('brackets inside strings do not count, including after escaped quotes and escaped backslashes', () => {
    const small = { maxLineBytes: 4096, maxDepth: 2 };
    const cases = [
      '{"a":"[[[[[[[[["}',
      '{"a":"\\"[[[[[[[["}', // an escaped quote does not end the string
      '{"a":"\\\\","b":"[[[[[[["}', // an escaped backslash then a real end quote, then a string with brackets
      '{"a":"\\\\\\"[[[[[[["}', // backslash, backslash, backslash, quote: still inside the string
      '["{{{{{{{{{{{{",["x"]]',
    ];
    for (const c of cases) expect(whole(bytes(c, '\n'), small), c).toEqual([line(c)]);
    // and a bracket AFTER a string that ended properly does count
    expect(whole(bytes('{"a":"\\\\"[[[[\n'), small).map(reasonOf)).toEqual(['too_deep']);
  });

  test('closers that were never opened do not give credit: the count never goes below zero', () => {
    const small = { maxLineBytes: 4096, maxDepth: 4 };
    expect(whole(bytes(']]]]]]]]', '['.repeat(5), '\n'), small).map(reasonOf)).toEqual([
      'too_deep',
    ]);
  });

  test('multi-byte characters never look like brackets or quotes to the byte scan', () => {
    const small = { maxLineBytes: 4096, maxDepth: 2 };
    const c = '["\u20ac\u00e9\ud83d\ude00\u2028[[[[",["x"]]';
    expect(whole(bytes(c, '\n'), small)).toEqual([line(c)]);
  });
});

describe('LineSplitter: floods and hostile feeding', () => {
  test(
    'a flood of tiny lines: every line comes out once, in order, with constant memory',
    { timeout: 60_000 },
    () => {
      const sp = new LineSplitter({ maxLineBytes: 1024, maxDepth: 8 });
      const unit = bytes('1\n');
      const chunk = repeatBytes([...unit], 32_768); // 64 KiB of lines
      let count = 0;
      for (let i = 0; i < 64; i++) {
        const events = sp.push(chunk);
        count += events.length;
        expect(events.every((e) => e.kind === 'line' && e.text === '1')).toBe(true); // one check per chunk: cheap
        expect(sp.bufferedBytes).toBe(0);
        expect(sp.bufferCapacity).toBeLessThanOrEqual(1026);
      }
      expect(count).toBe(64 * 32_768);
    },
  );

  test('a flood of empty lines produces no events at all', { timeout: 60_000 }, () => {
    const sp = new LineSplitter(SMALL);
    const chunk = new Uint8Array(1 << 20).fill(0x0a);
    for (let i = 0; i < 8; i++) expect(sp.push(chunk)).toEqual([]);
    expect(sp.end()).toEqual([]);
    expect(sp.push(bytes('[1]\n'))).toEqual([line('[1]')]);
  });

  test('a flood of bad lines is one rejection per line (the peer counts them), never more', () => {
    const sp = new LineSplitter(SMALL);
    const events = sp.push(repeatBytes([0, 0x0a], 10_000));
    expect(events.length).toBe(10_000);
    for (const e of events) expect(e).toEqual(rej('nul', 1));
  });

  test('the splitter copies what it keeps: a caller that reuses its chunk cannot change a pending line', () => {
    const sp = new LineSplitter(SMALL);
    const chunk = bytes('{"a":"hel');
    expect(sp.push(chunk)).toEqual([]);
    chunk.fill(0x7a);
    expect(sp.push(bytes('lo"}\n'))).toEqual([line('{"a":"hello"}')]);
  });

  test('a Node Buffer is a Uint8Array: same lines, whole or one byte at a time', () => {
    const input = Buffer.from('{"a":"\u00e9\u20ac"}\r\n[1]\n{"b":2}', 'utf8');
    const expected = [line('{"a":"\u00e9\u20ac"}'), line('[1]'), line('{"b":2}')];
    expect(run([input])).toEqual(expected);
    expect(run(Array.from(input, (b) => Buffer.from([b])))).toEqual(expected);
  });

  test('a view into a larger buffer (byteOffset) is read as the view', () => {
    const backing = bytes('XXXX{"a":1}\nYYYY');
    const sp = new LineSplitter(SMALL);
    expect(sp.push(backing.subarray(4, 12))).toEqual([line('{"a":1}')]);
  });

  test('a rejection carries only its kind and a byte count: no input, no text', () => {
    const secret = 'SECRET-CANARY-7731';
    const input = bytes(
      `{"k":"${secret}"`,
      [0xff],
      '}\n',
      `${'['.repeat(20)}${secret}\n`,
      `${secret}`,
      [0],
      '\n',
    );
    const events = whole(input);
    expect(events.length).toBe(3);
    for (const e of events) {
      expect(e.kind).toBe('rejected');
      expect(Object.keys(e).sort()).toEqual(['bytes', 'kind', 'reason']);
      expect(JSON.stringify(e)).not.toContain(secret);
    }
  });

  test('wrong use is a TypeError and a bad limit is a RangeError (programmer errors, not peer input)', () => {
    const sp = new LineSplitter(SMALL);
    expect(() => sp.push('abc' as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => sp.push(null as unknown as Uint8Array)).toThrow(TypeError);
    for (const bad of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => new LineSplitter({ maxLineBytes: bad, maxDepth: 8 })).toThrow(RangeError);
      expect(() => new LineSplitter({ maxLineBytes: 8, maxDepth: bad })).toThrow(RangeError);
    }
    // and the splitter still works after a wrong call
    expect(sp.push(bytes('[1]\n'))).toEqual([line('[1]')]);
  });
});

// ---------- the JSON step ----------

describe('parseFrameText', () => {
  test('parses JSON and says nothing else', () => {
    expect(parseFrameText('{"a":[1,"x",null,true]}')).toEqual({
      ok: true,
      value: { a: [1, 'x', null, true] },
    });
  });

  test('a syntax error never echoes the input: only a kind and, at most, an offset', () => {
    const secret = 'SECRET-CANARY-9042';
    const bad = [
      `{"a":${secret}}`,
      secret,
      `{"${secret}":`,
      `["${secret}`,
      `{"a":1}${secret}`,
      `'${secret}'`,
      `{"a":"x"} " at position 1 ${secret}`,
      `[1,,${secret}]`,
    ];
    for (const text of bad) {
      const r = parseFrameText(text);
      expect(r.ok, text).toBe(false);
      if (r.ok) continue;
      expect(r.kind).toBe('syntax');
      expect(JSON.stringify(r)).not.toContain(secret);
      expect(Object.keys(r).every((k) => k === 'ok' || k === 'kind' || k === 'offset')).toBe(true);
      if (r.offset !== undefined) {
        expect(Number.isInteger(r.offset)).toBe(true);
        expect(r.offset).toBeGreaterThanOrEqual(0);
        expect(r.offset).toBeLessThanOrEqual(text.length);
      }
    }
  });

  test('an offset that the input forged inside its own text is not believed', () => {
    // V8 quotes the input in some messages ("Unexpected token 'x', "x at position 3" is not valid JSON"); the offset
    // must come from the engine's own position at the end of the message, never from the quote
    for (const text of [
      'x at position 3',
      '{"a":"b"} at position 3',
      'y at position 1 (line 1 column 2)',
    ]) {
      const r = parseFrameText(text);
      expect(r.ok).toBe(false);
      if (!r.ok && r.offset !== undefined) expect([3, 1]).not.toContain(r.offset);
    }
  });

  test('duplicate keys: the LAST one wins (JSON.parse), and the value that is checked is the value that is used', () => {
    // Decision: accepted. Both ends of this protocol parse with JSON.parse (the server in Node, Frapto Desktop in the
    // WebView), so there is no parser that disagrees about which value counts; the validation copies the parsed
    // value, so the checked value IS the dispatched value; and text inside a string is escaped, so a duplicate key
    // cannot be injected through content. JSON.stringify never writes one (checked in the writer tests).
    const r = parseFrameText('{"method":"session.send","method":"session.close","id":1,"id":2}');
    expect(r).toEqual({ ok: true, value: { method: 'session.close', id: 2 } });
    if (r.ok) {
      const checked = validate(s.object({ method: s.string(), id: s.int() }), r.value);
      expect(checked).toEqual({ ok: true, value: { method: 'session.close', id: 2 } });
    }
  });

  test('a __proto__ key is an ordinary own key: it changes no prototype and the schema layer refuses or keeps it as data', () => {
    const r = parseFrameText('{"__proto__":{"polluted":true},"a":1}');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const v = r.value as Record<string, unknown>;
    expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
    expect(Object.keys(v).sort()).toEqual(['__proto__', 'a']);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    // a closed object refuses it ...
    const closed = validate(s.object({ a: s.int() }), v);
    expect(closed.ok).toBe(false);
    // ... an open one keeps it as DATA and no prototype moves
    const open = validate(s.object({ a: s.int() }, { open: true }), v);
    expect(open.ok).toBe(true);
    if (open.ok) {
      expect(Object.getPrototypeOf(open.value)).toBe(Object.prototype);
      expect((open.value as Record<string, unknown>)['polluted']).toBeUndefined();
    }
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    // spread copies are safe as well (it is Object.assign / a setter that would be the hazard)
    expect(Object.getPrototypeOf({ ...v })).toBe(Object.prototype);
  });

  test('huge and tiny numbers: what JSON.parse makes of them is refused by the schema layer, not trusted', () => {
    const num = (text: string): unknown => {
      const r = parseFrameText(text);
      return r.ok ? r.value : 'syntax error';
    };
    expect(num('1e999')).toBe(Infinity); // JSON.parse does this; it is NOT an error here
    expect(num('-1e999')).toBe(-Infinity);
    expect(num('9007199254740993')).toBe(9007199254740992); // precision already lost
    expect(num(`${'9'.repeat(400)}`)).toBe(Infinity);
    expect(num('1e-999')).toBe(0);
    for (const text of ['1e999', '-1e999', `${'9'.repeat(400)}`]) {
      const r = parseFrameText(`{"n":${text}}`);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(validate(s.object({ n: s.number() }), r.value).ok, text).toBe(false);
        expect(validate(s.object({ n: s.int() }), r.value).ok, text).toBe(false);
      }
    }
    const big = parseFrameText('{"n":9007199254740993}');
    if (big.ok) expect(validate(s.object({ n: s.int() }), big.value).ok).toBe(false);
  });

  test(
    'a line the splitter let through is parsed whole: 1 MiB of digits and a 1 MiB string are fine',
    { timeout: 60_000 },
    () => {
      const digits = `[${'1,'.repeat(MAX_LINE_BYTES_IN / 2 - 2)}1]`;
      const r = parseFrameText(digits);
      expect(r.ok).toBe(true);
      const long = parseFrameText(`"${'a'.repeat(MAX_LINE_BYTES_IN - 2)}"`);
      expect(long.ok).toBe(true);
    },
  );
});

// ---------- the writer ----------

class FakeSink implements ByteSink {
  readonly writes: Uint8Array[] = [];
  /** What the next write() calls return (true when the list is empty). */
  results: boolean[] = [];
  readonly drainCbs: (() => void)[] = [];
  throwOnWrite: unknown = undefined;
  throwOnDrainRegistration: unknown = undefined;
  syncDrain = false;
  write(chunk: Uint8Array): boolean {
    if (this.throwOnWrite !== undefined) throw this.throwOnWrite;
    this.writes.push(chunk.slice());
    return this.results.length > 0 ? (this.results.shift() as boolean) : true;
  }
  onDrain(cb: () => void): void {
    if (this.throwOnDrainRegistration !== undefined) throw this.throwOnDrainRegistration;
    if (this.syncDrain) {
      cb();
      return;
    }
    this.drainCbs.push(cb);
  }
  /** The sink has room again: run the callbacks that were registered. */
  drain(): void {
    const cbs = this.drainCbs.splice(0);
    for (const cb of cbs) cb();
  }
  text(): string {
    return dec.decode(bytes(...this.writes));
  }
}

function makeWriter(o: { maxLineBytes?: number; maxQueueBytes?: number; sink?: FakeSink } = {}): {
  w: FrameWriter;
  sink: FakeSink;
  overflows: number;
  errors: unknown[];
} {
  const sink = o.sink ?? new FakeSink();
  const state = { overflows: 0, errors: [] as unknown[] };
  const w = new FrameWriter({
    sink,
    maxLineBytes: o.maxLineBytes ?? 1024,
    maxQueueBytes: o.maxQueueBytes ?? 4096,
    onOverflow: () => {
      state.overflows++;
    },
    onError: (e) => {
      state.errors.push(e);
    },
  });
  return {
    w,
    sink,
    get overflows() {
      return state.overflows;
    },
    errors: state.errors,
  };
}

describe('FrameWriter: what it writes', () => {
  test('writes one JSON object per line and nothing else, in ONE write per frame', () => {
    const { w, sink } = makeWriter();
    expect(w.send({ jsonrpc: '2.0', id: 1, result: { ok: true } })).toBe('written');
    expect(w.send({ jsonrpc: '2.0', method: 'x', params: { a: [1, 2, { b: 'c' }] } })).toBe(
      'written',
    );
    expect(sink.writes.length).toBe(2);
    for (const chunk of sink.writes) {
      expect(chunk[chunk.length - 1]).toBe(0x0a);
      expect(chunk.indexOf(0x0a)).toBe(chunk.length - 1); // the only newline is the last byte
      expect(JSON.parse(dec.decode(chunk))).toBeTypeOf('object');
    }
    expect(sink.text()).toBe(
      '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n{"jsonrpc":"2.0","method":"x","params":{"a":[1,2,{"b":"c"}]}}\n',
    );
  });

  test('U+2028, U+2029, U+0085, newlines and CR in strings never break the line, and the message round-trips', () => {
    const { w, sink } = makeWriter({ maxLineBytes: 4096 });
    const msg = {
      a: 'x\u2028y\u2029z\u0085w',
      b: 'line1\nline2\r\nline3\rend',
      '\u2028key\n': ['\u2029', '\n'],
      c: 'tab\t nul\u0000 bell\u0007 del\u007f',
    };
    expect(w.send(msg)).toBe('written');
    const chunk = sink.writes[0] as Uint8Array;
    const text = dec.decode(chunk);
    expect(text.slice(0, -1)).not.toMatch(/[\n\r\u2028\u2029\u0085]/);
    expect(chunk.indexOf(0x0d)).toBe(-1);
    expect(JSON.parse(text)).toEqual(msg);
    // and it is ONE line for the splitter that reads it
    expect(whole(chunk, { maxLineBytes: 4096, maxDepth: 8 })).toEqual([line(text.slice(0, -1))]);
  });

  test('a lone surrogate is written as an escape, so the bytes are valid UTF-8 and nothing is replaced', () => {
    const { w, sink } = makeWriter();
    expect(w.send({ a: '\ud800', b: 'x\udc00y', c: '\ud83d\ude00' })).toBe('written');
    const text = dec.decode(sink.writes[0] as Uint8Array); // fatal: throws on invalid UTF-8
    expect(text).toContain('\\ud800');
    expect(text).not.toContain('\ufffd');
    expect(JSON.parse(text)).toEqual({ a: '\ud800', b: 'x\udc00y', c: '\ud83d\ude00' });
  });

  test('a message never produces a duplicate key', () => {
    const { w, sink } = makeWriter();
    w.send(
      Object.fromEntries([
        ['a', 1],
        ['a', 2],
        ['b', { c: 1 }],
      ]),
    );
    expect(sink.text()).toBe('{"a":2,"b":{"c":1}}\n');
  });

  test('a message over the line limit is not sent and says too_large; exactly the limit is sent', () => {
    const { w, sink } = makeWriter({ maxLineBytes: 32 });
    const frame = (n: number): { t: string } => ({ t: 'x'.repeat(n) }); // {"t":"..."} = n + 8 bytes
    expect(w.send(frame(24))).toBe('written');
    expect(sink.writes.length).toBe(1);
    expect((sink.writes[0] as Uint8Array).length).toBe(32 + 1);
    expect(w.send(frame(25))).toBe('too_large');
    expect(sink.writes.length).toBe(1);
    // bytes, not characters: 3-byte characters
    expect(w.send({ t: '\u20ac'.repeat(8) })).toBe('written'); // 8 + 24 = 32
    expect(w.send({ t: '\u20ac'.repeat(9) })).toBe('too_large');
    // a refused frame leaves the writer usable
    expect(w.send(frame(1))).toBe('written');
    expect(w.queuedBytes).toBe(0);
  });

  test('an over-long message is refused and not written (an 8 MiB string against a 1 KiB limit)', () => {
    const { w, sink } = makeWriter({ maxLineBytes: 1024 });
    expect(w.send({ t: 'x'.repeat(8 * 1024 * 1024) })).toBe('too_large');
    expect(sink.writes.length).toBe(0);
  });

  test('the escapes count: a message that is short as text but long once escaped is judged by what is written', () => {
    const { w } = makeWriter({ maxLineBytes: 20 });
    // a control character takes 6 bytes once escaped, and so do U+2028, U+2029 and U+0085 (written as escapes)
    expect(w.send({ t: '\u0001\u0001\u0001\u0001' })).toBe('too_large'); // 8 + 24
    expect(w.send({ t: '\u2028' })).toBe('written'); // 8 + 6 = 14
    expect(w.send({ t: '\u2028\u2029\u0085' })).toBe('too_large'); // 8 + 18 = 26 (raw it would be 8 + 8 = 16)
  });

  test(
    'values that cannot be serialised are refused without throwing, and the writer still works',
    { timeout: 60_000 },
    () => {
      const { w, sink } = makeWriter();
      const cyc: Record<string, unknown> = {};
      cyc['self'] = cyc;
      let deep: unknown = [];
      for (let i = 0; i < 200_000; i++) deep = [deep];
      const hostile = [
        { n: 1n },
        cyc,
        {
          toJSON: () => {
            throw new Error('boom SECRET');
          },
        },
        {
          get a(): never {
            throw new Error('getter SECRET');
          },
        },
        new Proxy(
          {},
          {
            ownKeys: () => {
              throw new Error('proxy SECRET');
            },
          },
        ),
        { toJSON: () => undefined },
        { toJSON: () => 5 },
        { toJSON: () => [1] },
        { d: deep },
        undefined,
        () => 1,
        Symbol('s'),
        5,
        'text',
        null,
        true,
        [1, 2],
      ];
      for (const m of hostile) expect(w.send(m), String(typeof m)).toBe('unserializable');
      expect(sink.writes.length).toBe(0);
      expect(w.send({ ok: true })).toBe('written');
      expect(sink.text()).toBe('{"ok":true}\n');
    },
  );

  test('a message with a toJSON that returns an object is written as that object', () => {
    const { w, sink } = makeWriter();
    expect(w.send({ toJSON: () => ({ a: 1 }) })).toBe('written');
    expect(sink.text()).toBe('{"a":1}\n');
  });

  test('wrong construction is a RangeError', () => {
    const sink = new FakeSink();
    const base = {
      sink,
      maxLineBytes: 8,
      maxQueueBytes: 8,
      onOverflow: () => {},
      onError: () => {},
    };
    for (const bad of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => new FrameWriter({ ...base, maxLineBytes: bad })).toThrow(RangeError);
      expect(() => new FrameWriter({ ...base, maxQueueBytes: bad })).toThrow(RangeError);
    }
  });
});

describe('FrameWriter: back-pressure', () => {
  test('when the sink is full messages queue, and are written in order after drain', () => {
    const { w, sink } = makeWriter();
    sink.results = [false]; // the first write fills the sink
    expect(w.send({ n: 1 })).toBe('written'); // handed over; the sink buffered it
    expect(w.send({ n: 2 })).toBe('queued');
    expect(w.send({ n: 3 })).toBe('queued');
    expect(sink.writes.length).toBe(1);
    expect(w.queuedBytes).toBe('{"n":2}\n{"n":3}\n'.length);
    sink.drain();
    expect(sink.text()).toBe('{"n":1}\n{"n":2}\n{"n":3}\n');
    expect(w.queuedBytes).toBe(0);
    expect(w.send({ n: 4 })).toBe('written');
  });

  test('frames already written are not kept alive: what the writer holds is what is queued (a slow reader, 3000 frames)', () => {
    const { w, sink } = makeWriter({ maxQueueBytes: 4096 });
    sink.results = new Array<boolean>(5000).fill(false); // the sink is full after every write
    w.send({ n: 0 });
    w.send({ n: 1 });
    for (let i = 2; i < 3000; i++) {
      expect(w.send({ n: i })).toBe('queued');
      sink.drain(); // one frame is consumed, one more is queued: the queue never empties
      expect(w.retainedBytes).toBe(w.queuedBytes);
    }
    expect(w.queuedBytes).toBeGreaterThan(0);
  });

  test('a message sent while others wait does not jump the queue, even if the sink would take it', () => {
    const { w, sink } = makeWriter();
    sink.results = [false];
    w.send({ n: 1 });
    w.send({ n: 2 });
    expect(w.send({ n: 3 })).toBe('queued');
    sink.drain();
    expect(sink.text()).toBe('{"n":1}\n{"n":2}\n{"n":3}\n');
  });

  test('a sink that fills again mid-flush gets the rest on the next drain, in order', () => {
    const { w, sink } = makeWriter();
    sink.results = [false, true, false, true, true];
    const results: SendResult[] = [];
    for (let n = 1; n <= 6; n++) results.push(w.send({ n }));
    expect(results).toEqual(['written', 'queued', 'queued', 'queued', 'queued', 'queued']);
    sink.drain(); // writes 2 (true), 3 (false) and waits
    expect(sink.writes.length).toBe(3);
    expect(w.queuedBytes).toBe(3 * '{"n":4}\n'.length);
    sink.drain();
    expect(sink.text()).toBe([1, 2, 3, 4, 5, 6].map((n) => `{"n":${n}}\n`).join(''));
    expect(w.queuedBytes).toBe(0);
  });

  test('a drain that arrives with nothing queued, or twice, writes nothing extra', () => {
    const { w, sink } = makeWriter();
    sink.results = [false];
    w.send({ n: 1 });
    sink.drain();
    sink.drain();
    expect(sink.drainCbs.length).toBe(0);
    expect(sink.writes.length).toBe(1);
    expect(w.send({ n: 2 })).toBe('written');
  });

  test('a writer that stops draining holds at most the bound and reports overflow once', () => {
    const o = makeWriter({ maxQueueBytes: 100 });
    o.sink.results = [false];
    const frame = { t: 'x'.repeat(11) }; // 20 bytes with the newline
    expect(o.w.send(frame)).toBe('written');
    const seen: SendResult[] = [];
    for (let i = 0; i < 20; i++) {
      seen.push(o.w.send(frame));
      expect(o.w.queuedBytes).toBeLessThanOrEqual(100);
    }
    expect(seen.slice(0, 5)).toEqual(['queued', 'queued', 'queued', 'queued', 'queued']); // 5 x 20 = 100: at the bound
    expect(seen[5]).toBe('overflow');
    expect(seen.slice(5).every((r) => r === 'overflow')).toBe(true);
    expect(o.overflows).toBe(1);
    const held = o.w.queuedBytes;
    expect(held).toBe(100);
    for (let i = 0; i < 100; i++) expect(o.w.send({ n: i })).toBe('overflow');
    expect(o.w.queuedBytes).toBe(held); // no growth after overflow
    expect(o.overflows).toBe(1);
    expect(o.sink.writes.length).toBe(1); // nothing reached the sink behind the stuck write
  });

  test('after overflow what was already queued can still be flushed, and nothing new is accepted', () => {
    const o = makeWriter({ maxQueueBytes: 20 });
    o.sink.results = [false];
    o.w.send({ n: 1 });
    o.w.send({ n: 2 });
    o.w.send({ n: 3 });
    expect(o.w.send({ n: 4 })).toBe('overflow'); // 8 + 8 + 8 > 20
    expect(o.overflows).toBe(1);
    o.sink.drain();
    expect(o.sink.text()).toBe('{"n":1}\n{"n":2}\n{"n":3}\n');
    expect(o.w.send({ n: 5 })).toBe('overflow');
  });

  test('droppable frames never cause an overflow and never take more than half of the queue', () => {
    const o = makeWriter({ maxQueueBytes: 200 });
    o.sink.results = [false];
    expect(o.w.send({ blocker: 1 })).toBe('written');
    let queued = 0;
    let dropped = 0;
    for (let i = 0; i < 10_000; i++) {
      const r = o.w.send({ d: 'x'.repeat(10) }, { droppable: true });
      if (r === 'queued') queued++;
      else if (r === 'dropped') dropped++;
      else throw new Error(`unexpected ${r}`);
      expect(o.w.queuedBytes).toBeLessThanOrEqual(100);
    }
    expect(queued).toBe(5); // 5 x 19 = 95 <= 100
    expect(dropped).toBe(10_000 - queued);
    expect(o.overflows).toBe(0);
    // the other half is still there for frames that must arrive
    let essential = 0;
    while (o.w.send({ e: 'y'.repeat(10) }) === 'queued') essential++;
    expect(essential).toBe(5); // 95 + 5 x 19 = 190 <= 200
    expect(o.w.queuedBytes).toBeLessThanOrEqual(200);
    expect(o.overflows).toBe(1);
  });

  test('a droppable frame is written like any other while the sink keeps up', () => {
    const { w, sink } = makeWriter();
    expect(w.send({ d: 1 }, { droppable: true })).toBe('written');
    expect(sink.text()).toBe('{"d":1}\n');
  });

  test('a droppable frame behind queued frames keeps the order of what it does queue', () => {
    const { w, sink } = makeWriter({ maxQueueBytes: 1000 });
    sink.results = [false];
    w.send({ n: 1 });
    w.send({ n: 2 });
    expect(w.send({ n: 3 }, { droppable: true })).toBe('queued');
    w.send({ n: 4 });
    sink.drain();
    expect(sink.text()).toBe([1, 2, 3, 4].map((n) => `{"n":${n}}\n`).join(''));
  });

  test(
    'a sink that drains synchronously and never has room does not recurse without bound',
    { timeout: 60_000 },
    () => {
      const { w, sink } = makeWriter({ maxQueueBytes: 1_000_000 });
      sink.results = [false];
      w.send({ n: 0 });
      for (let i = 1; i <= 20_000; i++) expect(w.send({ n: i })).toBe('queued');
      sink.syncDrain = true; // every onDrain() calls back at once ...
      sink.results = new Array(30_000).fill(false); // ... and every write says "full"
      sink.drain();
      expect(sink.writes.length).toBe(20_001);
      expect(w.queuedBytes).toBe(0);
      expect(sink.text().split('\n').length).toBe(20_002);
      // direct writes with the same sink behave too
      for (let i = 0; i < 5000; i++) expect(w.send({ n: i })).toBe('written');
    },
  );
});

describe('FrameWriter: errors and close', () => {
  test('a sink error calls onError once and later sends are refused', () => {
    const o = makeWriter();
    const boom = new Error('EPIPE');
    o.sink.throwOnWrite = boom;
    expect(o.w.send({ n: 1 })).toBe('closed');
    expect(o.errors).toEqual([boom]);
    o.sink.throwOnWrite = undefined;
    for (let i = 0; i < 5; i++) expect(o.w.send({ n: i })).toBe('closed');
    expect(o.errors.length).toBe(1);
    expect(o.sink.writes.length).toBe(0);
  });

  test('an error while flushing the queue calls onError once and drops the queue', () => {
    const o = makeWriter();
    o.sink.results = [false];
    o.w.send({ n: 1 });
    o.w.send({ n: 2 });
    o.w.send({ n: 3 });
    o.sink.throwOnWrite = new Error('EPIPE');
    o.sink.drain();
    expect(o.errors.length).toBe(1);
    expect(o.w.queuedBytes).toBe(0);
    expect(o.w.send({ n: 4 })).toBe('closed');
    expect(o.sink.writes.length).toBe(1);
  });

  test('an onDrain that throws is a sink error too', () => {
    const o = makeWriter();
    o.sink.results = [false];
    o.sink.throwOnDrainRegistration = new Error('no drain');
    expect(o.w.send({ n: 1 })).toBe('written');
    expect(o.errors.length).toBe(1);
    expect(o.w.send({ n: 2 })).toBe('closed');
  });

  test('onError and onOverflow may call back into the writer without breaking it', () => {
    const sink = new FakeSink();
    const log: string[] = [];
    const w: FrameWriter = new FrameWriter({
      sink,
      maxLineBytes: 100,
      maxQueueBytes: 12,
      onOverflow: () => {
        log.push(`overflow:${w.send({ again: 1 })}`);
        w.close();
      },
      onError: () => {
        log.push(`error:${w.send({ again: 1 })}`);
      },
    });
    sink.results = [false];
    w.send({ n: 1 });
    w.send({ n: 2 });
    expect(w.send({ n: 3 })).toBe('overflow'); // 8 + 8 > 12
    expect(log).toEqual(['overflow:overflow']);
    expect(w.send({ n: 4 })).toBe('closed');
    // an onError that calls back (and then throws) does not break the writer or escape
    const sink2 = new FakeSink();
    sink2.throwOnWrite = new Error('x');
    const log2: string[] = [];
    const w2: FrameWriter = new FrameWriter({
      sink: sink2,
      maxLineBytes: 100,
      maxQueueBytes: 100,
      onOverflow: () => {},
      onError: () => {
        log2.push(`error:${w2.send({ again: 1 })}`);
        throw new Error('onError threw');
      },
    });
    expect(w2.send({ n: 1 })).toBe('closed');
    expect(log2).toEqual(['error:closed']);
  });

  test('a sink that calls back into send() while it writes sees one write at a time, in order', () => {
    let inWrite = 0;
    let maxInWrite = 0;
    const seen: string[] = [];
    let once = true;
    const sink: ByteSink = {
      write(chunk) {
        inWrite++;
        maxInWrite = Math.max(maxInWrite, inWrite);
        seen.push(dec.decode(chunk));
        if (once) {
          once = false;
          expect(w.send({ n: 2 })).toBe('queued');
          expect(w.send({ n: 3 })).toBe('queued');
        }
        inWrite--;
        return true;
      },
      onDrain() {},
    };
    const w: FrameWriter = new FrameWriter({
      sink,
      maxLineBytes: 100,
      maxQueueBytes: 100,
      onOverflow: () => {},
      onError: (e) => {
        throw e;
      },
    });
    expect(w.send({ n: 1 })).toBe('written');
    expect(seen).toEqual(['{"n":1}\n', '{"n":2}\n', '{"n":3}\n']);
    expect(maxInWrite).toBe(1);
    expect(w.queuedBytes).toBe(0);
  });

  test('nothing is written after close, queued frames are dropped, and close is idempotent', () => {
    const o = makeWriter();
    o.sink.results = [false];
    o.w.send({ n: 1 });
    o.w.send({ n: 2 });
    expect(o.w.queuedBytes).toBeGreaterThan(0);
    o.w.close();
    o.w.close();
    expect(o.w.queuedBytes).toBe(0);
    expect(o.w.send({ n: 3 })).toBe('closed');
    o.sink.drain(); // a late drain does nothing
    expect(o.sink.text()).toBe('{"n":1}\n');
    expect(o.errors.length).toBe(0);
    expect(o.overflows).toBe(0);
  });
});
