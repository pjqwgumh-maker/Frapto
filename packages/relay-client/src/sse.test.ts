// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { parseSse, SseLimitError } from './sse';

const enc = new TextEncoder();

function bodyOf(
  chunks: (string | Uint8Array)[],
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (i >= chunks.length) return c.close();
      const x = chunks[i++]!;
      c.enqueue(typeof x === 'string' ? enc.encode(x) : x);
    },
    cancel() {
      onCancel?.();
    },
  });
}

async function collect(
  body: ReadableStream<Uint8Array>,
  limits?: Parameters<typeof parseSse>[1],
): Promise<string[]> {
  const out: string[] = [];
  for await (const d of parseSse(body, limits)) out.push(d);
  return out;
}

/** The whole stream as one chunk: what every other chunking must agree with. */
const whole = (bytes: Uint8Array) => collect(bodyOf([bytes]));

function splitAt(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  for (const c of [...cuts, bytes.length]) {
    out.push(bytes.subarray(at, c));
    at = c;
  }
  return out;
}

describe('parseSse', () => {
  it('joins multi-line data and ignores comments', async () => {
    const got = await collect(
      bodyOf([
        ': ping\n\n', // a comment alone dispatches nothing
        'data: {"a":\ndata: 1}\n\n',
        ': keep-alive\ndata: second\n\n',
        'event: message\nid: 7\nretry: 100\ndata: third\n\n',
      ]),
    );
    expect(got).toEqual(['{"a":\n1}', 'second', 'third']);
  });

  it('handles CRLF and a UTF-8 character split across chunks', async () => {
    const text = 'data: 日本語🙂\r\n\r\ndata: x\r\n\r\n';
    const bytes = enc.encode(text);
    // cut inside the 3-byte "本" and inside the 4-byte emoji
    const cutInHonn = enc.encode('data: 日').length + 1;
    const cutInEmoji = enc.encode('data: 日本語').length + 2;
    const got = await collect(bodyOf(splitAt(bytes, [cutInHonn, cutInEmoji])));
    expect(got).toEqual(['日本語🙂', 'x']);
  });

  it('accepts a bare CR as a line end, and a CRLF whose halves arrive in different chunks', async () => {
    expect(await collect(bodyOf(['data: a\r\rdata: b\r\r']))).toEqual(['a', 'b']);
    expect(await collect(bodyOf(['data: a\r', '\n\r', '\ndata: b\r\n', '\r\n']))).toEqual([
      'a',
      'b',
    ]);
  });

  it('follows the field rules: one leading space is dropped, a bare "data" is an empty line', async () => {
    expect(await collect(bodyOf(['data:x\n\ndata:  y\n\ndata\n\ndata\ndata: z\n\n']))).toEqual([
      'x',
      ' y',
      '',
      '\nz',
    ]);
  });

  it('drops a leading byte order mark and an event that never got its blank line', async () => {
    const bom = Uint8Array.from([0xef, 0xbb, 0xbf]);
    expect(await collect(bodyOf([bom, 'data: a\n\ndata: cut off']))).toEqual(['a']);
  });

  it('reads the same events however the bytes are chunked (random chunkings, 1-byte chunks included)', async () => {
    const text =
      ': hi\r\ndata: {"t":"日本語🙂é"}\r\n\r\n' +
      'data: a\ndata: b\n\n' +
      'data:\n\n' +
      ': ping\r\r' +
      'data: [DONE]\n\n';
    const bytes = enc.encode(text);
    const expected = await whole(bytes);
    expect(expected).toEqual(['{"t":"日本語🙂é"}', 'a\nb', '', '[DONE]']);

    // every single cut point, and 2-byte windows
    for (let i = 1; i < bytes.length; i++) {
      expect(await collect(bodyOf(splitAt(bytes, [i])))).toEqual(expected);
    }
    expect(await collect(bodyOf(Array.from(bytes, (b) => Uint8Array.of(b))))).toEqual(expected);

    // seeded random chunkings
    let s = 0x9e3779b9;
    const rnd = () => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let run = 0; run < 300; run++) {
      const n = Math.floor(rnd() * 12);
      const cuts = [
        ...new Set(Array.from({ length: n }, () => 1 + Math.floor(rnd() * (bytes.length - 1)))),
      ].sort((a, b) => a - b);
      expect(await collect(bodyOf(splitAt(bytes, cuts)))).toEqual(expected);
    }
  });

  it('refuses a line, an event or a stream over its cap, without buffering past it', async () => {
    const lineErr = await collect(bodyOf(['data: ', 'x'.repeat(5000)]), {
      maxLineBytes: 1000,
    }).catch((e: unknown) => e);
    expect(lineErr).toBeInstanceOf(SseLimitError);
    expect((lineErr as SseLimitError).limit).toBe('line');

    const manyLines = Array.from({ length: 10 }, () => `data: ${'y'.repeat(300)}\n`).join('');
    const eventErr = await collect(bodyOf([manyLines + '\n']), {
      maxLineBytes: 1000,
      maxEventBytes: 1000,
    }).catch((e: unknown) => e);
    expect((eventErr as SseLimitError).limit).toBe('event');

    const total = Array.from({ length: 20 }, () => `data: ${'z'.repeat(100)}\n\n`);
    const totalErr = await collect(bodyOf(total), { maxTotalBytes: 1000 }).catch((e: unknown) => e);
    expect((totalErr as SseLimitError).limit).toBe('total');
  });

  it('cancels the body when the consumer stops early', async () => {
    let cancelled = false;
    const it = parseSse(
      bodyOf(['data: a\n\n', 'data: b\n\n', 'data: c\n\n'], () => {
        cancelled = true;
      }),
    )[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe('a');
    await it.return?.();
    expect(cancelled).toBe(true);
  });
});
