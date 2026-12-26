// SPDX-License-Identifier: Apache-2.0
// Seeded fuzzing and differential tests of the framing layer. The reference below is written from the RULES (split at
// LF, drop one CR, check size, BOM, NUL, UTF-8 by Unicode's table, depth by reading characters) and shares no code with
// framing.ts: where the two disagree, one of them is wrong. The same seed gives the same run on every machine; the work
// is bounded by the iteration counts (FUZZ_ITERATIONS, FUZZ_SEED override them).
import { describe, expect, test } from 'vitest';
import {
  FrameWriter,
  LineSplitter,
  parseFrameText,
  type ByteSink,
  type LineEvent,
  type SendResult,
} from './framing';

const ITERATIONS = Number(process.env['FUZZ_ITERATIONS'] ?? 3000);
const SEED = Number(process.env['FUZZ_SEED'] ?? 0xf4a3);
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

/** mulberry32: the same seed, the same run, everywhere. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rand = () => number;
const int = (r: Rand, n: number): number => Math.floor(r() * n);
const pick = <T>(r: Rand, xs: readonly T[]): T => xs[int(r, xs.length)] as T;

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------- the reference (from the rules, not from framing.ts) ----------

/** Unicode Table 3-7 (well-formed UTF-8 byte sequences), by hand. */
function wellFormedUtf8(b: Uint8Array): boolean {
  let i = 0;
  while (i < b.length) {
    const c = b[i] as number;
    if (c < 0x80) {
      i++;
      continue;
    }
    let need: number;
    let lo = 0x80;
    let hi = 0xbf;
    if (c >= 0xc2 && c <= 0xdf) need = 1;
    else if (c === 0xe0) [need, lo] = [2, 0xa0];
    else if ((c >= 0xe1 && c <= 0xec) || c === 0xee || c === 0xef) need = 2;
    else if (c === 0xed) [need, hi] = [2, 0x9f];
    else if (c === 0xf0) [need, lo] = [3, 0x90];
    else if (c >= 0xf1 && c <= 0xf3) need = 3;
    else if (c === 0xf4) [need, hi] = [3, 0x8f];
    else return false;
    for (let k = 1; k <= need; k++) {
      const x = b[i + k];
      if (x === undefined) return false;
      if (x < (k === 1 ? lo : 0x80) || x > (k === 1 ? hi : 0xbf)) return false;
    }
    i += need + 1;
  }
  return true;
}

interface Limits {
  maxLineBytes: number;
  maxDepth: number;
}

function reference(input: Uint8Array, o: Limits): LineEvent[] {
  const out: LineEvent[] = [];
  const segments: { b: Uint8Array; terminated: boolean }[] = [];
  let from = 0;
  for (let i = 0; i < input.length; i++) {
    if (input[i] === 0x0a) {
      segments.push({ b: input.subarray(from, i), terminated: true });
      from = i + 1;
    }
  }
  if (from < input.length) segments.push({ b: input.subarray(from), terminated: false });
  for (const { b, terminated } of segments) {
    const c = b.length > 0 && b[b.length - 1] === 0x0d ? b.subarray(0, b.length - 1) : b;
    if (c.length > o.maxLineBytes) {
      out.push({ kind: 'rejected', reason: 'too_long', bytes: o.maxLineBytes + 1 });
      continue;
    }
    if (c.length === 0) continue;
    const rejected = (reason: 'bom' | 'nul' | 'invalid_utf8' | 'too_deep' | 'truncated'): void => {
      out.push({ kind: 'rejected', reason, bytes: c.length });
    };
    if (c[0] === 0xef && c[1] === 0xbb && c[2] === 0xbf) {
      rejected('bom');
      continue;
    }
    if (c.includes(0)) {
      rejected('nul');
      continue;
    }
    if (!wellFormedUtf8(c)) {
      rejected('invalid_utf8');
      continue;
    }
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(c);
    let depth = 0;
    let deepest = 0;
    let inString = false;
    let escaped = false;
    for (const ch of text) {
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '[' || ch === '{') deepest = Math.max(deepest, ++depth);
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    }
    if (deepest > o.maxDepth) {
      rejected('too_deep');
      continue;
    }
    if (!terminated && (inString || escaped || depth > 0)) {
      rejected('truncated');
      continue;
    }
    out.push({ kind: 'line', text });
  }
  return out;
}

// ---------- generators ----------

const NASTY = [
  'a',
  'b c',
  '\u00e9',
  '\u20ac',
  '\ud83d\ude00',
  '\u2028',
  '\u2029',
  '\u0085',
  '\ufeff',
  '"',
  '\\',
  '[',
  '{',
  ']',
  '}',
  '\n',
  '\r',
  '\t',
  '\u0000',
  '\ud800',
  '\udc00',
  'x'.repeat(30),
] as const;

function randString(r: Rand): string {
  let s = '';
  for (let n = int(r, 6); n > 0; n--) s += pick(r, NASTY);
  return s;
}

function randValue(r: Rand, depth: number): unknown {
  const k = int(r, depth <= 0 ? 5 : 8);
  switch (k) {
    case 0:
      return null;
    case 1:
      return r() < 0.5;
    case 2:
      return int(r, 2000) - 1000;
    case 3:
      return randString(r);
    case 4:
      return r() * 1e6;
    case 5:
    case 6: {
      const arr: unknown[] = [];
      for (let n = int(r, 4); n > 0; n--) arr.push(randValue(r, depth - 1));
      return arr;
    }
    default: {
      const obj: Record<string, unknown> = {};
      for (let n = int(r, 4); n > 0; n--) obj[randString(r) || 'k'] = randValue(r, depth - 1);
      return obj;
    }
  }
}

function randMessage(r: Rand, depth: number): Record<string, unknown> {
  const m: Record<string, unknown> = {};
  for (let n = 1 + int(r, 4); n > 0; n--) m[randString(r) || 'k'] = randValue(r, depth - 1);
  return m;
}

const BAD_UTF8 = [
  [0x80],
  [0xc3],
  [0xc0, 0x80],
  [0xe0, 0x80, 0x80],
  [0xed, 0xa0, 0x80],
  [0xf4, 0x90, 0x80, 0x80],
  [0xff],
  [0xe2, 0x82],
];

/** One line (without its terminator), of a random kind. */
function randLine(r: Rand, o: Limits): Uint8Array {
  const k = int(r, 12);
  const json = (): Uint8Array => enc.encode(JSON.stringify(randMessage(r, 3)));
  switch (k) {
    case 0:
      return new Uint8Array(0);
    case 1:
      return enc.encode(pick(r, [' ', '  ', '\t', '\r', 'x', '1']));
    case 2: {
      // a line around the size limit
      const n = Math.max(0, o.maxLineBytes + int(r, 6) - 3);
      return enc.encode('"' + 'x'.repeat(Math.max(0, n - 2)) + '"').subarray(0, n);
    }
    case 3: {
      // far over the limit
      return new Uint8Array(o.maxLineBytes * (2 + int(r, 5)) + int(r, 7)).fill(0x61 + int(r, 3));
    }
    case 4:
      return concat([json(), Uint8Array.from(pick(r, BAD_UTF8)), enc.encode('"}')]);
    case 5:
      return concat([json(), Uint8Array.of(0), json()]);
    case 6:
      return concat([Uint8Array.of(0xef, 0xbb, 0xbf), json()]);
    case 7: {
      const n = 1 + int(r, o.maxDepth + 3);
      return enc.encode('['.repeat(n) + ']'.repeat(n));
    }
    case 8: {
      // a cut-short JSON text
      const j = json();
      return j.subarray(0, int(r, j.length + 1));
    }
    default:
      return json();
  }
}

function randStream(r: Rand, o: Limits): Uint8Array {
  const parts: Uint8Array[] = [];
  for (let n = int(r, 9); n > 0; n--) {
    parts.push(randLine(r, o));
    parts.push(enc.encode(pick(r, ['\n', '\n', '\n', '\r\n', '\r\n', '\r\r\n', '\r'])));
  }
  if (r() < 0.5) parts.push(randLine(r, o)); // a final line with no terminator
  return concat(parts);
}

function chunkings(r: Rand, b: Uint8Array): Uint8Array[][] {
  const sizes = (max: number): Uint8Array[] => {
    const out: Uint8Array[] = [];
    for (let at = 0; at < b.length;) {
      const n = 1 + int(r, max);
      out.push(b.subarray(at, at + n));
      at += n;
    }
    return out;
  };
  const cut = int(r, b.length + 1);
  return [
    [b],
    Array.from(b, (x) => Uint8Array.of(x)),
    sizes(3),
    sizes(17),
    sizes(200),
    [b.subarray(0, cut), b.subarray(cut)],
  ];
}

function drive(chunks: Uint8Array[], o: Limits): LineEvent[] {
  const sp = new LineSplitter(o);
  const out: LineEvent[] = [];
  for (const c of chunks) {
    // a caller that reuses its buffer: hand over a copy and wipe it afterwards
    const copy = c.slice();
    out.push(...sp.push(copy));
    copy.fill(0xee);
    if (sp.bufferedBytes > o.maxLineBytes + 1 || sp.bufferCapacity > o.maxLineBytes + 2)
      throw new Error(
        `buffer ${sp.bufferedBytes}/${sp.bufferCapacity} over the bound ${o.maxLineBytes}`,
      );
  }
  out.push(...sp.end());
  if (sp.bufferedBytes !== 0) throw new Error('bytes left after end()');
  return out;
}

// ---------- tests ----------

describe('splitter: differential and fuzz', () => {
  test(
    'fuzz: any chunking of a stream yields the same lines as the reference (thousands of random splits)',
    { timeout: 300_000 },
    () => {
      const r = rng(SEED);
      let splits = 0;
      for (let i = 0; i < ITERATIONS; i++) {
        const o: Limits = { maxLineBytes: 8 + int(r, 60), maxDepth: 1 + int(r, 6) };
        const input = randStream(r, o);
        const expected = reference(input, o);
        for (const chunks of chunkings(r, input)) {
          splits++;
          const got = drive(chunks, o);
          if (JSON.stringify(got) !== JSON.stringify(expected))
            throw new Error(
              `iteration ${i} (seed ${SEED}), ${chunks.length} chunks, limits ${JSON.stringify(o)}:\n` +
                `input ${JSON.stringify(Array.from(input))}\nexpected ${JSON.stringify(expected)}\ngot ${JSON.stringify(got)}`,
            );
        }
      }
      expect(splits).toBeGreaterThanOrEqual(ITERATIONS * 6);
    },
  );

  test(
    'fuzz: random bytes never throw and every byte is accounted for',
    { timeout: 300_000 },
    () => {
      const r = rng(SEED + 1);
      const POOL = [
        0x0a, 0x0a, 0x0d, 0x00, 0xef, 0xbb, 0xbf, 0x5b, 0x7b, 0x5d, 0x7d, 0x22, 0x22, 0x5c, 0x20,
        0x31,
      ];
      for (let i = 0; i < ITERATIONS * 2; i++) {
        const o: Limits = { maxLineBytes: 4 + int(r, 40), maxDepth: 1 + int(r, 5) };
        const input = new Uint8Array(int(r, 400));
        for (let k = 0; k < input.length; k++)
          input[k] = r() < 0.6 ? pick(r, POOL) : r() < 0.5 ? 0x80 + int(r, 128) : 0x20 + int(r, 95);
        const expected = reference(input, o);
        const chunked = chunkings(r, input)[2 + int(r, 3)] as Uint8Array[];
        const got = drive(chunked, o);
        expect(JSON.stringify(got), `iteration ${i}`).toBe(JSON.stringify(expected));
        // accounting: one event per non-empty line, never more than there are newlines + 1
        let newlines = 0;
        for (const b of input) if (b === 0x0a) newlines++;
        expect(got.length).toBeLessThanOrEqual(newlines + 1);
        for (const e of got) {
          if (e.kind === 'line')
            expect(enc.encode(e.text).length).toBeLessThanOrEqual(o.maxLineBytes);
          else expect(e.bytes).toBeGreaterThan(0);
        }
      }
    },
  );

  test(
    'fuzz: a valid stream cut at every pair of positions gives the same lines',
    { timeout: 300_000 },
    () => {
      const o: Limits = { maxLineBytes: 200, maxDepth: 6 };
      const r = rng(SEED + 2);
      const lines: Uint8Array[] = [];
      for (let n = 0; n < 3; n++)
        lines.push(enc.encode(JSON.stringify({ n, t: randString(r) + '\u20ac\ud83d\ude00' })));
      const input = enc.encode(lines.map((l) => dec.decode(l)).join('\r\n') + '\n');
      const expected = reference(input, o);
      expect(expected.length).toBe(3);
      for (let i = 0; i <= input.length; i++)
        for (let j = i; j <= input.length; j++)
          expect(drive([input.subarray(0, i), input.subarray(i, j), input.subarray(j)], o)).toEqual(
            expected,
          );
    },
  );

  test(
    'fuzz: the same seed gives the same run (the fuzz is reproducible)',
    { timeout: 300_000 },
    () => {
      const a = rng(SEED);
      const b = rng(SEED);
      const o: Limits = { maxLineBytes: 30, maxDepth: 3 };
      expect(Array.from(randStream(a, o))).toEqual(Array.from(randStream(b, o)));
    },
  );
});

describe('parseFrameText: fuzz', () => {
  test(
    'fuzz: it never throws, never echoes the text, and agrees with JSON.parse on what is valid',
    { timeout: 300_000 },
    () => {
      const r = rng(SEED + 3);
      const secret = 'ZQXJ-CANARY';
      for (let i = 0; i < ITERATIONS * 2; i++) {
        let text = JSON.stringify(randMessage(r, 4));
        const mut = int(r, 5);
        if (mut === 1) text = text.slice(0, int(r, text.length + 1));
        if (mut === 2)
          text = text.slice(0, int(r, text.length)) + secret + text.slice(int(r, text.length));
        if (mut === 3) text = secret + text;
        let valid = true;
        try {
          JSON.parse(text);
        } catch {
          valid = false;
        }
        const result = parseFrameText(text);
        expect(result.ok, text).toBe(valid);
        if (!result.ok) {
          const shown = JSON.stringify(result);
          // the canary is only absent from the output; the input text itself is never part of it
          expect(shown).not.toContain(secret);
          expect(shown.length).toBeLessThan(100);
        }
      }
    },
  );
});

// ---------- the writer ----------

class ScriptedSink implements ByteSink {
  readonly writes: Uint8Array[] = [];
  full = false;
  private cbs: (() => void)[] = [];
  /** Decides whether the sink says "full" after a write. */
  constructor(private readonly r: Rand) {}
  write(chunk: Uint8Array): boolean {
    this.writes.push(chunk.slice());
    this.full = this.r() < 0.4;
    return !this.full;
  }
  onDrain(cb: () => void): void {
    this.cbs.push(cb);
  }
  drain(): boolean {
    const cbs = this.cbs;
    this.cbs = [];
    this.full = false;
    for (const cb of cbs) cb();
    return cbs.length > 0;
  }
  text(): string {
    return dec.decode(concat(this.writes));
  }
}

describe('FrameWriter: differential and fuzz', () => {
  test(
    'fuzz: whatever is written is read back by the splitter as the same messages, one line each',
    { timeout: 300_000 },
    () => {
      const r = rng(SEED + 4);
      const o: Limits = { maxLineBytes: 1500, maxDepth: 12 };
      for (let i = 0; i < ITERATIONS; i++) {
        const written: Uint8Array[] = [];
        const w = new FrameWriter({
          sink: {
            write: (c) => {
              written.push(c.slice());
              return true;
            },
            onDrain: () => {},
          },
          maxLineBytes: o.maxLineBytes,
          maxQueueBytes: 1 << 20,
          onOverflow: () => {},
          onError: (e) => {
            throw e;
          },
        });
        const sent: unknown[] = [];
        for (let n = 1 + int(r, 5); n > 0; n--) {
          const m = randMessage(r, 4);
          const result = w.send(m);
          if (result === 'written') sent.push(JSON.parse(JSON.stringify(m)));
          else expect(result).toBe('too_large'); // random messages may be over 1500 bytes
        }
        const bytes = concat(written);
        // no frame carries a raw line break, and the bytes are valid UTF-8
        for (const frame of written) {
          expect(frame.indexOf(0x0a)).toBe(frame.length - 1);
          expect(frame.indexOf(0x0d)).toBe(-1);
          const text = dec.decode(frame);
          expect(text.slice(0, -1)).not.toMatch(/[\u2028\u2029\u0085]/);
        }
        const events = drive([bytes], o);
        expect(events.length).toBe(sent.length);
        events.forEach((e, k) => {
          expect(e.kind).toBe('line');
          const p = e.kind === 'line' ? parseFrameText(e.text) : { ok: false as const };
          expect(p.ok && p.value).toEqual(sent[k]);
        });
      }
    },
  );

  test(
    'fuzz: with a sink that fills up at random, every accepted frame arrives once, in order, within the bound',
    { timeout: 300_000 },
    () => {
      const r = rng(SEED + 5);
      let totalAccepted = 0;
      let totalQueued = 0;
      for (let i = 0; i < ITERATIONS; i++) {
        const maxQueueBytes = 40 + int(r, 400);
        const sink = new ScriptedSink(r);
        let overflows = 0;
        const w = new FrameWriter({
          sink,
          maxLineBytes: 120,
          maxQueueBytes,
          onOverflow: () => {
            overflows++;
          },
          onError: (e) => {
            throw e;
          },
        });
        const accepted: string[] = [];
        for (let step = 0; step < 40; step++) {
          if (r() < 0.3) {
            sink.drain();
          } else {
            const m = { n: step, p: 'x'.repeat(int(r, 60)) };
            const droppable = r() < 0.3;
            const before = sink.writes.length;
            const result: SendResult = w.send(m, droppable ? { droppable: true } : undefined);
            if (result === 'written' || result === 'queued')
              accepted.push(JSON.stringify(m) + '\n');
            if (result === 'queued') totalQueued++;
            if (result === 'written') expect(sink.writes.length).toBe(before + 1);
            if (result === 'queued') expect(sink.writes.length).toBe(before);
            if (!droppable) expect(result).not.toBe('dropped');
          }
          expect(w.queuedBytes).toBeLessThanOrEqual(maxQueueBytes);
          expect(overflows).toBeLessThanOrEqual(1);
        }
        for (let k = 0; k < 100; k++) if (!sink.drain()) break;
        expect(w.queuedBytes).toBe(0);
        expect(sink.text()).toBe(accepted.join(''));
        totalAccepted += accepted.length;
      }
      // the schedule must really exercise both paths
      expect(totalAccepted).toBeGreaterThan(ITERATIONS * 5);
      expect(totalQueued).toBeGreaterThan(ITERATIONS);
    },
  );
});
