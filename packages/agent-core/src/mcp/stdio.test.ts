// SPDX-License-Identifier: Apache-2.0
//
// stdioTransport: bytes from a server's stdout become lines (with a size limit per line and a limit on a line that
// never ends), the end of the PROCESS is the death signal, and writing respects back-pressure. A PassThrough plays
// the server; nothing here starts a process or waits for time.

import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { stdioTransport, type StdioServer } from './stdio.js';
import { tick } from './transport.testkit.js';

function fake() {
  const stdout = new PassThrough();
  let exit!: () => void;
  let exitFail!: (e: unknown) => void;
  const exited = new Promise<unknown>((res, rej) => {
    exit = () => res({ code: 0, signal: null });
    exitFail = rej;
  });
  const f = {
    stdout,
    exited,
    exit,
    exitFail,
    writes: [] as Uint8Array[],
    writeOk: true,
    drainOk: true,
    drainGate: undefined as Promise<void> | undefined,
    stops: 0,
    stopP: Promise.resolve(),
    server: undefined as unknown as StdioServer,
  };
  f.server = {
    stdout,
    exited,
    write: (b: Uint8Array) => {
      f.writes.push(b);
      return f.writeOk;
    },
    drain: async () => {
      await f.drainGate;
      return f.drainOk;
    },
    stop: () => {
      f.stops++;
      return f.stopP;
    },
  };
  return f;
}

function wire(o: { maxLineBytes?: number; maxUnterminatedBytes?: number } = {}) {
  const f = fake();
  const t = stdioTransport(f.server, o);
  const lines: string[] = [];
  const events: string[] = [];
  t.onLine((l) => lines.push(l));
  t.onOversize(() => events.push('oversize'));
  t.onClose((why) => events.push(`close:${why}`));
  const feed = async (data: string | Uint8Array): Promise<void> => {
    f.stdout.write(data);
    await tick();
  };
  return { f, t, lines, events, feed };
}

describe('onInbound: what the lines never show', () => {
  const kinds: Record<string, Uint8Array> = {
    blank: Buffer.from('\n\n\n'),
    nul: Buffer.from('a\u0000b\n'),
    utf8: Buffer.from([0xff, 0xfe, 0x0a]),
    deep: Buffer.from(`${'['.repeat(200)}\n`),
  };
  for (const [kind, bytes] of Object.entries(kinds)) {
    it(`a chunk of ${kind} lines is reported with its size and its line ends, and delivers no line`, async () => {
      const w = wire();
      const seen: { bytes: number; lines: number }[] = [];
      w.t.onInbound?.((n) => seen.push(n));
      await w.feed(bytes);
      expect(seen).toEqual([
        { bytes: bytes.length, lines: bytes.filter((b) => b === 0x0a).length },
      ]);
      expect(w.lines).toEqual([]);
    });
  }

  it('is reported before the lines of the same chunk, and a listener that closes stops their delivery', async () => {
    const w = wire();
    const order: string[] = [];
    w.t.onInbound?.(() => {
      order.push('inbound');
      void w.t.close();
    });
    w.t.onLine(() => order.push('line'));
    await w.feed('{"a":1}\n');
    expect(order).toEqual(['inbound']);
  });

  it('a listener that throws does not stop the reading', async () => {
    const w = wire();
    w.t.onInbound?.(() => {
      throw new Error('bug');
    });
    await w.feed('{"a":1}\n');
    expect(w.lines).toEqual(['{"a":1}']);
  });

  it('bytes that arrive without a line end count as bytes, not as lines', async () => {
    const w = wire();
    const seen: { bytes: number; lines: number }[] = [];
    w.t.onInbound?.((n) => seen.push(n));
    await w.feed('abc');
    await w.feed('def\nghi');
    expect(seen).toEqual([
      { bytes: 3, lines: 0 },
      { bytes: 7, lines: 1 },
    ]);
  });
});

describe('lines', () => {
  it('splits on newlines whatever the chunking, and accepts CRLF', async () => {
    const w = wire();
    await w.feed('{"a":1}\n{"b"');
    await w.feed(':2}\r\n\n{"c":3}');
    await w.feed('\n');
    expect(w.lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('a multi-byte character cut between two chunks is one character', async () => {
    const w = wire();
    const bytes = Buffer.from('{"t":"é€😀"}\n');
    for (let i = 0; i < bytes.length; i++) await w.feed(bytes.subarray(i, i + 1));
    expect(w.lines).toEqual(['{"t":"é€😀"}']);
  });

  it('a line of invalid UTF-8, one with a NUL, a BOM or too deep is skipped and the next line still arrives', async () => {
    const w = wire();
    await w.feed(
      Buffer.concat([Buffer.from('{"t":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}\n')]),
    );
    await w.feed('{"a":"x\u0000y"}\n');
    await w.feed('\ufeff{"bom":1}\n');
    await w.feed(`${'['.repeat(65)}${']'.repeat(65)}\n`);
    await w.feed('{"ok":1}\n');
    expect(w.lines).toEqual(['{"ok":1}']);
    expect(w.t.rejectedLines).toBe(4);
    expect(w.events).toEqual([]);
  });

  it('a depth of 64 is accepted (the limit is MCP_MAX_JSON_DEPTH)', async () => {
    const w = wire();
    const deep = `${'['.repeat(64)}${']'.repeat(64)}`;
    await w.feed(`${deep}\n`);
    expect(w.lines).toEqual([deep]);
  });

  it('a final line without a newline is delivered when the stream ends if it is whole', async () => {
    const w = wire();
    await w.feed('{"a":1}');
    expect(w.lines).toEqual([]);
    w.f.stdout.end();
    await tick();
    expect(w.lines).toEqual(['{"a":1}']);
    expect(w.events).toEqual([]); // the end of stdout is not the end of the server
  });

  it('a cut final line is not delivered', async () => {
    const w = wire();
    await w.feed('{"a":');
    w.f.stdout.end();
    await tick();
    expect(w.lines).toEqual([]);
  });
});

describe('the line limit', () => {
  it('a line of exactly maxLineBytes is delivered, one byte more is reported once and the next line works', async () => {
    const w = wire({ maxLineBytes: 20 });
    const exact = `{"k":"${'x'.repeat(12)}"}`;
    expect(Buffer.byteLength(exact)).toBe(20);
    await w.feed(`${exact}\n`);
    expect(w.lines).toEqual([exact]);
    const over = `{"k":"${'x'.repeat(13)}"}`;
    await w.feed(`${over}\n`);
    await w.feed(`${'y'.repeat(500)}`);
    await w.feed(`${'y'.repeat(500)}\n{"n":1}\n`);
    expect(w.events).toEqual(['oversize', 'oversize']);
    expect(w.lines).toEqual([exact, '{"n":1}']);
  });

  it('the default is 8 MiB: a 3 MiB line is a line, a 9 MiB line is oversize', async () => {
    const w = wire();
    const three = `{"x":"${'a'.repeat(3 * 1024 * 1024)}"}`;
    await w.feed(`${three}\n`);
    expect(w.lines).toHaveLength(1);
    expect(w.lines[0]?.length).toBe(three.length);
    const nine = Buffer.alloc(9 * 1024 * 1024, 0x61);
    for (let off = 0; off < nine.length; off += 1_048_576)
      await w.feed(nine.subarray(off, off + 1_048_576));
    await w.feed('\n{"after":1}\n');
    expect(w.events).toEqual(['oversize']);
    expect(w.lines).toHaveLength(2);
    expect(w.lines[1]).toBe('{"after":1}');
  });
});

describe('a line that never ends', () => {
  it('more than maxUnterminatedBytes without a newline ends the connection once', async () => {
    const w = wire({ maxLineBytes: 10, maxUnterminatedBytes: 100 });
    await w.feed('x'.repeat(60));
    expect(w.events).toEqual(['oversize']);
    await w.feed('x'.repeat(40)); // 100 in all: allowed
    expect(w.events).toEqual(['oversize']);
    await w.feed('x');
    expect(w.events).toEqual(['oversize', 'close:unterminated_line']);
    await w.feed('x'.repeat(1000));
    await w.feed('{"after":1}\n');
    expect(w.events).toEqual(['oversize', 'close:unterminated_line']);
    expect(w.lines).toEqual([]); // nothing is delivered after the end
    w.f.exit();
    await tick();
    expect(w.events).toEqual(['oversize', 'close:unterminated_line']); // and exit does not add a second close
  });

  it('a newline resets the count, also inside one chunk (only the bytes after the last newline count)', async () => {
    const w = wire({ maxLineBytes: 1000, maxUnterminatedBytes: 100 });
    for (let i = 0; i < 5; i++) await w.feed(`${'x'.repeat(90)}\n${'y'.repeat(90)}`);
    expect(w.events).toEqual([]); // 90 + (newline) + 90: each tail under the limit
    await w.feed('z'.repeat(11));
    expect(w.events).toEqual(['close:unterminated_line']);
  });

  it('a chunk that starts with the newline counts only the bytes after it', async () => {
    const w = wire({ maxLineBytes: 1000, maxUnterminatedBytes: 10 });
    await w.feed('x'.repeat(8));
    await w.feed(`\n${'y'.repeat(5)}`);
    expect(w.events).toEqual([]);
    expect(w.lines).toHaveLength(1);
  });

  it('the lines before the cut in the same chunk are still delivered', async () => {
    const w = wire({ maxLineBytes: 1000, maxUnterminatedBytes: 10 });
    await w.feed(`{"a":1}\n${'x'.repeat(11)}`);
    expect(w.lines).toEqual(['{"a":1}']);
    expect(w.events).toEqual(['close:unterminated_line']);
  });
});

describe('death', () => {
  it('the exit of the process is the signal; the final whole line is delivered first', async () => {
    const w = wire();
    await w.feed('{"last":1}');
    w.f.exit();
    await tick();
    expect(w.lines).toEqual(['{"last":1}']);
    expect(w.events).toEqual(['close:eof']);
  });

  it('a rejecting exited promise is also the end, without an unhandled rejection', async () => {
    const w = wire();
    w.f.exitFail(new Error('SECRET'));
    await tick();
    expect(w.events).toEqual(['close:eof']);
  });

  it('a stdout error is reported as error, once, and an exit afterwards adds nothing', async () => {
    const w = wire();
    w.f.stdout.destroy(new Error('boom'));
    await tick();
    expect(w.events).toEqual(['close:error']);
    w.f.exit();
    await tick();
    expect(w.events).toEqual(['close:error']);
  });

  it('stdout closing while the process still runs is not a death', async () => {
    const w = wire();
    w.f.stdout.destroy();
    await tick();
    expect(w.events).toEqual([]);
  });

  it('close() stops the server once, resolves when it has stopped, and silences everything after', async () => {
    const w = wire();
    let release!: () => void;
    w.f.stopP = new Promise<void>((r) => (release = r));
    const a = w.t.close();
    const b = w.t.close();
    expect(w.f.stops).toBe(1);
    expect(a).toBe(b);
    let done = false;
    void a.then(() => (done = true));
    await tick();
    expect(done).toBe(false);
    release();
    await a;
    await w.feed('{"late":1}\n');
    w.f.exit();
    await tick();
    expect(w.lines).toEqual([]);
    expect(w.events).toEqual([]);
  });

  it('close() passes the stop timings and resolves even when stop rejects', async () => {
    const f = fake();
    let seen: unknown;
    f.server.stop = (o) => {
      seen = o;
      return Promise.reject(new Error('x'));
    };
    const t = stdioTransport(f.server, { stop: { graceMs: 5, termMs: 6 } });
    await expect(t.close()).resolves.toBeUndefined();
    expect(seen).toEqual({ graceMs: 5, termMs: 6 });
  });
});

describe('write', () => {
  it('writes the line and a newline as UTF-8 bytes in one call', () => {
    const w = wire();
    expect(w.t.write('{"t":"é"}')).toBe(true);
    expect(w.f.writes).toHaveLength(1);
    expect(Buffer.from(w.f.writes[0] as Uint8Array).toString('utf8')).toBe('{"t":"é"}\n');
  });

  it('a full pipe gives a promise that resolves when it drains', async () => {
    const w = wire();
    w.f.writeOk = false;
    let open!: () => void;
    w.f.drainGate = new Promise<void>((r) => (open = r));
    const r = w.t.write('{}');
    expect(r).toBeInstanceOf(Promise);
    let done = false;
    void (r as Promise<void>).then(() => (done = true));
    await tick();
    expect(done).toBe(false);
    open();
    await r;
    expect(done).toBe(true);
  });

  it('a closed input rejects the promise', async () => {
    const w = wire();
    w.f.writeOk = false;
    w.f.drainOk = false;
    await expect(w.t.write('{}') as Promise<void>).rejects.toThrow();
  });
});
