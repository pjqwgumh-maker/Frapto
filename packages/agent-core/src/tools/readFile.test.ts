// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileTool } from './readFile.js';
import { makeBox, makeCtx, type Box } from './testbox.js';

const isWin = process.platform === 'win32';
const asRoot = process.getuid?.() === 0;
const POSIX_ONLY = ' (skipped on Windows: POSIX symlinks, links and FIFOs)';
const NEEDS_NON_ROOT =
  ' (skipped as root: root ignores permission bits; run under setpriv --reuid 65534)';

describe('read_file', () => {
  let box: Box;
  beforeEach(() => {
    box = makeBox();
  });
  afterEach(() => box.cleanup());

  const put = (rel: string, body: string | Buffer) => {
    const p = join(box.proj, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, body);
    return p;
  };
  const run = async (args: unknown, ctxOpts: Parameters<typeof makeCtx>[1] = {}) => {
    const ctx = await makeCtx(box, ctxOpts);
    return readFileTool.run(readFileTool.parse(args), ctx);
  };
  const lines = (n: number, f = (i: number) => `line ${i}`) =>
    Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n';

  it('has the plan shape and a strict schema', () => {
    expect(readFileTool.name).toBe('read_file');
    expect(readFileTool.kind).toBe('read');
    expect(readFileTool.trust).toBe('local');
    expect(readFileTool.parameters).toMatchObject({
      type: 'object',
      required: ['path'],
      additionalProperties: false,
    });
    expect(readFileTool.parse({ path: 'a', offset: 3, limit: 10 })).toEqual({
      path: 'a',
      offset: 3,
      limit: 10,
    });
    for (const bad of [
      {},
      { path: '' },
      { path: 1 },
      { path: 'a', offset: 0 },
      { path: 'a', offset: -1 },
      { path: 'a', offset: 1.5 },
      { path: 'a', offset: '2' },
      { path: 'a', limit: 0 },
      { path: 'a', limit: 'x' },
      { path: 'a', nope: 1 },
      'a',
      null,
    ]) {
      expect(() => readFileTool.parse(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it('numbers lines (1-based, tab separated) and honours offset and limit', async () => {
    put('a.txt', lines(10));
    const all = await run({ path: 'a.txt' });
    expect(all.isError).toBeFalsy();
    expect(all.content).toBe(
      Array.from({ length: 10 }, (_, i) => `${i + 1}\tline ${i + 1}`).join('\n') +
        '\n[end of file: 10 lines]',
    );
    const win = await run({ path: 'a.txt', offset: 3, limit: 4 });
    expect(win.content).toBe(
      '3\tline 3\n4\tline 4\n5\tline 5\n6\tline 6\n[lines 3-6 shown; more follow: use offset=7]',
    );
    const tail = await run({ path: 'a.txt', offset: 10, limit: 5 });
    expect(tail.content).toBe('10\tline 10\n[end of file: 10 lines]');
  });

  it('the default window is 2000 lines and limit is capped at 5000', async () => {
    put('big.txt', lines(6000));
    const d = await run({ path: 'big.txt' });
    expect(d.content).toContain('2000\tline 2000');
    expect(d.content).not.toContain('2001\tline 2001');
    expect(d.content).toContain('[lines 1-2000 shown; more follow: use offset=2001]');
    const m = await run(
      { path: 'big.txt', limit: 9999 },
      { limits: { maxToolResultChars: 1_000_000 } },
    );
    expect(m.content).toContain('5000\tline 5000');
    expect(m.content).not.toContain('5001\tline');
    expect(m.content).toContain('limit was reduced to 5000');
    expect(m.content).toContain('use offset=5001');
  });

  it('reads a window of a 5 MiB file without loading it all', async () => {
    const row = 'x'.repeat(99) + '\n';
    const p = join(box.proj, 'huge.txt');
    writeFileSync(p, row.repeat(Math.ceil((5 * 1024 * 1024) / row.length)));
    const before = process.memoryUsage().arrayBuffers;
    const r = await run({ path: 'huge.txt', offset: 50_001, limit: 3 });
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe(
      `50001\t${'x'.repeat(99)}\n50002\t${'x'.repeat(99)}\n50003\t${'x'.repeat(99)}\n[lines 50001-50003 shown; more follow: use offset=50004]`,
    );
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(2 * 1024 * 1024);
    // the first window stops early too: a 2000-line window of a 5 MiB file never reads past line 2000
    const head = await run(
      { path: 'huge.txt' },
      { limits: { maxReadBytes: 64 * 1024, maxToolResultChars: 1_000_000 } },
    );
    expect(head.isError).toBeFalsy();
    expect(head.content).toContain('2000\t');
  });

  it('refuses to scan without bound: an offset further than the scan limit is an error with a hint', async () => {
    put('f.txt', lines(100_000));
    const r = await run({ path: 'f.txt', offset: 90_000 }, { limits: { maxReadBytes: 1024 } });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/too far into the file/);
  });

  it('offset past the end is an error that says how long the file is', async () => {
    put('a.txt', lines(3));
    const r = await run({ path: 'a.txt', offset: 4 });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/offset 4 is past the end of the file \(3 lines\)/);
  });

  it('refuses a binary file with its size, and shows no bytes', async () => {
    const bytes = Buffer.concat([
      Buffer.from('PNG header'),
      Buffer.from([0, 1, 2, 3]),
      Buffer.alloc(1000, 65),
    ]);
    put('img.bin', bytes);
    const r = await run({ path: 'img.bin' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain(`binary file, ${bytes.length} bytes`);
    expect(r.content).not.toContain('PNG header');
  });

  it('a NUL after the first 8 KiB is found while reading and refuses the file', async () => {
    put(
      'late.txt',
      Buffer.concat([Buffer.alloc(20_000, 0x61), Buffer.from([0]), Buffer.alloc(10, 0x62)]),
    );
    const r = await run({ path: 'late.txt' });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/binary file, 20011 bytes/);
  });

  it('marks invalid UTF-8 and replaces the bad bytes', async () => {
    put(
      'bad.txt',
      Buffer.concat([
        Buffer.from('ok line\nbad '),
        Buffer.from([0xff, 0xfe]),
        Buffer.from(' end\n'),
      ]),
    );
    const r = await run({ path: 'bad.txt' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('1\tok line');
    expect(r.content).toContain('2\tbad \uFFFD\uFFFD end');
    expect(r.content).toContain('(contains invalid UTF-8)');
    const clean = await run({ path: 'bad.txt', limit: 1 });
    expect(clean.content).not.toContain('invalid UTF-8'); // the window has none
  });

  it('handles CRLF, a missing trailing newline, an empty file and blank lines', async () => {
    put('crlf.txt', 'a\r\nb\r\n\r\nc');
    const r = await run({ path: 'crlf.txt' });
    expect(r.content).toBe('1\ta\n2\tb\n3\t\n4\tc\n[end of file: 4 lines]');
    put('nonl.txt', 'only');
    expect((await run({ path: 'nonl.txt' })).content).toBe('1\tonly\n[end of file: 1 line]');
    put('nl.txt', 'x\n');
    expect((await run({ path: 'nl.txt' })).content).toBe('1\tx\n[end of file: 1 line]');
    put('empty.txt', '');
    expect((await run({ path: 'empty.txt' })).content).toBe('(empty file)');
    put('blank.txt', '\n\n');
    expect((await run({ path: 'blank.txt' })).content).toBe('1\t\n2\t\n[end of file: 2 lines]');
    // a lone CR is not a line break, and is shown as the two characters \r (a raw one would become a newline)
    put('cr.txt', 'a\rb\n');
    expect((await run({ path: 'cr.txt' })).content).toBe('1\ta\\rb\n[end of file: 1 line]');
  });

  it('drops a UTF-8 BOM and keeps multibyte characters whole across read-chunk boundaries', async () => {
    put(
      'bom.txt',
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('first\nsecond\n')]),
    );
    expect((await run({ path: 'bom.txt' })).content.startsWith('1\tfirst')).toBe(true);
    // 3-byte characters: every chunk boundary (64 KiB) falls inside one for some alignment
    const jp = 'あいうえおかきくけこ';
    for (const pad of [0, 1, 2]) {
      const line = 'a'.repeat(pad) + jp.repeat(2000) + '\n';
      put(`jp${pad}.txt`, line.repeat(8));
      const r = await run(
        { path: `jp${pad}.txt`, offset: 7, limit: 2 },
        { limits: { maxToolResultChars: 1_000_000, readMaxLineChars: 1_000_000 } },
      );
      expect(r.content).not.toContain('\uFFFD');
      expect(r.content).not.toContain('invalid UTF-8');
      expect(r.content).toContain(`7\t${'a'.repeat(pad)}${jp.repeat(2000)}`);
      expect(r.content).toContain(`8\t${'a'.repeat(pad)}${jp.repeat(2000)}`);
    }
    // 4-byte characters (emoji) as well
    put('emoji.txt', '\u{1F600}'.repeat(40_000) + '\n');
    const e = await run(
      { path: 'emoji.txt' },
      { limits: { readMaxLineChars: 1_000_000, maxToolResultChars: 1_000_000 } },
    );
    expect(e.content).toContain('\u{1F600}'.repeat(40_000));
    expect(e.content).not.toContain('\uFFFD');
  });

  it('cuts a line at 2000 characters and says how long it was, without splitting a character', async () => {
    put('long.txt', 'a'.repeat(5000) + '\nshort\n' + '\u{1F600}'.repeat(1500) + '\n');
    const r = await run({ path: 'long.txt' });
    const [l1, l2, l3] = r.content.split('\n');
    expect(l1).toBe(`1\t${'a'.repeat(2000)}… [line truncated: 5000 bytes in the line]`);
    expect(l2).toBe('2\tshort');
    expect(l3?.endsWith('… [line truncated: 6000 bytes in the line]')).toBe(true);
    expect(l3).not.toContain('\uFFFD');
  });

  it('a one-line 50 MiB file does not blow up memory: the line is cut and counted', async () => {
    const p = join(box.proj, 'one.txt');
    writeFileSync(p, Buffer.alloc(50 * 1024 * 1024, 0x61));
    const before = process.memoryUsage().arrayBuffers;
    const r = await run({ path: 'one.txt' }, { limits: { maxReadBytes: 1024 * 1024 * 1024 } });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain(`[line truncated: ${50 * 1024 * 1024} bytes in the line]`);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(8 * 1024 * 1024);
  });

  it('stops at the output budget with a continuation hint', async () => {
    put(
      'w.txt',
      lines(500, (i) => `row ${i} ${'y'.repeat(100)}`),
    );
    const r = await run({ path: 'w.txt' }, { limits: { maxToolResultChars: 6000 } });
    expect(r.content.length).toBeLessThan(6000);
    const m = /\[lines 1-(\d+) shown; output size limit reached: use offset=(\d+)\]/.exec(
      r.content,
    );
    expect(m).not.toBeNull();
    expect(Number(m![2])).toBe(Number(m![1]) + 1);
    // following the hint continues exactly where it stopped
    const next = await run({ path: 'w.txt', offset: Number(m![2]), limit: 1 });
    expect(next.content.startsWith(`${m![2]}\trow ${m![2]} `)).toBe(true);
  });

  it('a directory, a missing file, and a bad path give clear errors without the real path', async () => {
    mkdirSync(join(box.proj, 'd'));
    const dir = await run({ path: 'd' });
    expect(dir.isError).toBe(true);
    expect(dir.content).toMatch(/is a directory.*list_dir/);
    const missing = await run({ path: 'nope.txt' });
    expect(missing.isError).toBe(true);
    expect(missing.content).toMatch(/does not exist/);
    expect(missing.content).not.toContain(box.proj);
    const inv = await run({ path: 'a\0b' });
    expect(inv.isError).toBe(true);
  });

  it.skipIf(isWin)('a FIFO is refused without blocking' + POSIX_ONLY + '', async () => {
    const fifo = join(box.proj, 'pipe');
    execFileSync('mkfifo', [fifo]);
    const r = await run({ path: 'pipe' });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not a regular file \(fifo\)/);
  });

  it('protected paths are refused without any content (extra protected, relay run dir, hard link)', async () => {
    put('secret.txt', 'TOPSECRET-VALUE');
    const r = await run(
      { path: 'secret.txt' },
      { workspace: { extraProtected: [join(box.proj, 'secret.txt')] } },
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/protected/);
    expect(r.content).not.toContain('TOPSECRET');
    mkdirSync(join(box.fh, 'run'), { recursive: true });
    writeFileSync(join(box.fh, 'run', 'relay.json'), '{"token":"TOPSECRET-TOKEN"}');
    const relay = await run({ path: 'fh/run/relay.json' });
    expect(relay.isError).toBe(true);
    expect(relay.content).not.toContain('TOPSECRET');
    if (!isWin) {
      linkSync(join(box.fh, 'run', 'relay.json'), join(box.proj, 'innocent.txt'));
      const hard = await run({ path: 'innocent.txt' });
      expect(hard.isError).toBe(true);
      expect(hard.content).not.toContain('TOPSECRET');
      symlinkSync(join(box.fh, 'run', 'relay.json'), join(box.proj, 'lnk.txt'));
      const soft = await run({ path: 'lnk.txt' });
      expect(soft.isError).toBe(true);
      expect(soft.content).not.toContain('TOPSECRET');
    }
  });

  it.skipIf(isWin)(
    'a symlink that leads outside the workspace is refused; an explicit outside path is allowed (the gate asks)' +
      POSIX_ONLY +
      '',
    async () => {
      writeFileSync(join(box.outside, 'o.txt'), 'outside text\n');
      symlinkSync(join(box.outside, 'o.txt'), join(box.proj, 'link.txt'));
      const viaLink = await run({ path: 'link.txt' });
      expect(viaLink.isError).toBe(true);
      expect(viaLink.content).toMatch(/symbolic link that leads outside/);
      expect(viaLink.content).not.toContain('outside text');
      const ctx = await makeCtx(box);
      const d = await readFileTool.describe({ path: 'link.txt' }, ctx);
      expect(d.paths).toEqual([join(box.outside, 'o.txt')]);
      const direct = await run({ path: join(box.outside, 'o.txt') });
      expect(direct.isError).toBeFalsy();
      expect(direct.content).toContain('1\toutside text');
      // a symlink to a file INSIDE the workspace is fine
      put('inner.txt', 'inner\n');
      symlinkSync(join(box.proj, 'inner.txt'), join(box.proj, 'alias.txt'));
      expect((await run({ path: 'alias.txt' })).content).toContain('1\tinner');
    },
  );

  it('describe reports the real path and a summary naming the window', async () => {
    put('src/a.ts', 'x\n');
    const ctx = await makeCtx(box);
    const d = await readFileTool.describe({ path: 'src/a.ts', offset: 5, limit: 10 }, ctx);
    expect(d.paths).toEqual([join(box.proj, 'src', 'a.ts')]);
    expect(d.summary).toMatch(/^Read src\/a\.ts/);
    const prot = await readFileTool.describe({ path: 'fh/run/relay.json' }, ctx);
    expect(prot.paths).toEqual(['fh/run/relay.json']);
  });

  it('a file that is truncated while it is being read ends the window cleanly', async () => {
    const p = put('shrink.txt', lines(200_000));
    const ctx = await makeCtx(box);
    const args = readFileTool.parse({ path: 'shrink.txt', offset: 150_000, limit: 5 });
    const pending = readFileTool.run(args, ctx);
    truncateSync(p, 100); // happens while the scan is under way (or just before it)
    const r = await pending;
    // either the whole window was read before the truncation, or the file looked shorter: never a crash
    expect(typeof r.content).toBe('string');
    if (r.isError !== true) expect(r.content).toContain('150000\tline 150000');
    else expect(r.content).toMatch(/past the end|changed/);
  });

  it('a file that grows while it is being read is read consistently', async () => {
    const p = put('grow.txt', lines(100));
    const ctx = await makeCtx(box);
    const pending = readFileTool.run(readFileTool.parse({ path: 'grow.txt' }), ctx);
    appendFileSync(p, lines(100));
    const r = await pending;
    expect(r.isError).toBeFalsy();
    expect(r.content.startsWith('1\tline 1\n2\tline 2\n')).toBe(true);
  });

  it.skipIf(isWin)(
    'a file swapped for a symlink between resolve and open is not followed' + POSIX_ONLY + '',
    async () => {
      // the tool re-opens the REAL path with O_NOFOLLOW: a path that is a symlink at open time is refused
      writeFileSync(join(box.outside, 'o.txt'), 'outside text\n');
      const real = put('swap.txt', 'inside\n');
      const ctx = await makeCtx(box);
      const args = readFileTool.parse({ path: 'swap.txt' });
      const wsResolve = ctx.workspace.resolve.bind(ctx.workspace);
      ctx.workspace.resolve = async (input, access) => {
        const v = await wsResolve(input, access);
        // after the check and before the open: replace the file with a link to a file outside
        const { rmSync } = await import('node:fs');
        rmSync(real);
        symlinkSync(join(box.outside, 'o.txt'), real);
        return v;
      };
      const r = await readFileTool.run(args, ctx);
      expect(r.isError).toBe(true);
      expect(r.content).not.toContain('outside text');
    },
  );

  it.skipIf(isWin || asRoot)(
    'an unreadable file is reported as permission denied, without the path' + NEEDS_NON_ROOT + '',
    async () => {
      const p = put('locked.txt', 'x');
      const { chmodSync } = await import('node:fs');
      chmodSync(p, 0o000);
      const r = await run({ path: 'locked.txt' });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/permission denied/);
      expect(r.content).not.toContain(box.proj);
    },
  );

  it('an aborted signal stops the scan', async () => {
    put('a.txt', lines(10));
    const ac = new AbortController();
    ac.abort();
    const r = await run({ path: 'a.txt' }, { signal: ac.signal });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/aborted/);
  });
});
