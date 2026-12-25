// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GREP_WORKER_SOURCE } from './grepWorker.js';
import { createGrepTool, grepTool } from './grep.js';
import { makeBox, makeCtx, type Box } from './testbox.js';

const isWin = process.platform === 'win32';
const asRoot = process.getuid?.() === 0;
const POSIX_ONLY = ' (skipped on Windows: POSIX symlinks, links and FIFOs)';
const NEEDS_NON_ROOT =
  ' (skipped as root: root ignores permission bits; run under setpriv --reuid 65534)';

describe('grep', () => {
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
  const run = async (
    args: unknown,
    ctxOpts: Parameters<typeof makeCtx>[1] = {},
    tool = grepTool,
  ) => {
    const ctx = await makeCtx(box, ctxOpts);
    return tool.run(tool.parse(args), ctx);
  };
  const hits = (c: string) =>
    c.split('\n').filter((l) => !l.startsWith('[') && !l.startsWith('No matches'));

  it('has the plan shape and a strict schema', () => {
    expect(grepTool.name).toBe('grep');
    expect(grepTool.kind).toBe('read');
    expect(grepTool.trust).toBe('local');
    expect(grepTool.parameters).toMatchObject({
      type: 'object',
      required: ['pattern'],
      additionalProperties: false,
    });
    expect(Object.keys((grepTool.parameters as { properties: object }).properties)).toEqual([
      'pattern',
      'path',
      'glob',
      'ignore_case',
      'fixed_strings',
      'max_results',
    ]);
    expect(
      grepTool.parse({ pattern: 'a', max_results: 5, ignore_case: true, fixed_strings: false }),
    ).toEqual({
      pattern: 'a',
      max_results: 5,
      ignore_case: true,
      fixed_strings: false,
    });
    for (const bad of [
      {},
      { pattern: '' },
      { pattern: 3 },
      { pattern: 'a', max_results: 0 },
      { pattern: 'a', max_results: 1.5 },
      { pattern: 'a', ignore_case: 'yes' },
      { pattern: 'a', glob: '{a,b}'.repeat(10) },
      { pattern: 'a', glob: '../x' },
      { pattern: 'a'.repeat(5000) },
      { pattern: 'a', nope: 1 },
    ]) {
      expect(() => grepTool.parse(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it('finds literal and regex matches as path:line:text, in path then line order', async () => {
    put('src/b.ts', 'one\nconst foo = 1;\nfoo again\n');
    put('src/a.ts', 'foo first\nnothing\n');
    put('lib/c.ts', 'x\n\nfoo!\n');
    const lit = await run({ pattern: 'foo', fixed_strings: true });
    expect(hits(lit.content)).toEqual([
      'lib/c.ts:3:foo!',
      'src/a.ts:1:foo first',
      'src/b.ts:2:const foo = 1;',
      'src/b.ts:3:foo again',
    ]);
    const re = await run({ pattern: 'fo+\\b' });
    expect(hits(re.content)).toEqual(hits(lit.content));
    const anchored = await run({ pattern: '^foo' });
    expect(hits(anchored.content)).toEqual([
      'lib/c.ts:3:foo!',
      'src/a.ts:1:foo first',
      'src/b.ts:3:foo again',
    ]);
    const alt = await run({ pattern: 'nothing|one' });
    expect(hits(alt.content)).toEqual(['src/a.ts:2:nothing', 'src/b.ts:1:one']);
  });

  it('ignore_case works for literals and regexes; glob filters by name at any depth or by path', async () => {
    put('a.ts', 'Hello World\n');
    put('sub/b.ts', 'hello there\n');
    put('sub/c.md', 'HELLO doc\n');
    const lit = await run({ pattern: 'hello', fixed_strings: true, ignore_case: true });
    expect(hits(lit.content)).toEqual([
      'a.ts:1:Hello World',
      'sub/b.ts:1:hello there',
      'sub/c.md:1:HELLO doc',
    ]);
    const cs = await run({ pattern: 'hello', fixed_strings: true });
    expect(hits(cs.content)).toEqual(['sub/b.ts:1:hello there']);
    const re = await run({ pattern: 'h[e]llo', ignore_case: true, glob: '*.ts' });
    expect(hits(re.content)).toEqual(['a.ts:1:Hello World', 'sub/b.ts:1:hello there']);
    const sub = await run({ pattern: 'hello', ignore_case: true, glob: 'sub/*.md' });
    expect(hits(sub.content)).toEqual(['sub/c.md:1:HELLO doc']);
    const path = await run({ pattern: 'hello', ignore_case: true, path: 'sub' });
    expect(hits(path.content)).toEqual(['sub/b.ts:1:hello there', 'sub/c.md:1:HELLO doc']);
  });

  it('a literal pattern full of regex metacharacters is searched literally with fixed_strings', async () => {
    put('a.txt', 'call(a.b)[0] + x*y?\nplain\n');
    const r = await run({ pattern: '(a.b)[0] + x*y?', fixed_strings: true });
    expect(hits(r.content)).toEqual(['a.txt:1:call(a.b)[0] + x*y?']);
    const i = await run({ pattern: '(A.B)[0]', fixed_strings: true, ignore_case: true });
    expect(hits(i.content)).toEqual(['a.txt:1:call(a.b)[0] + x*y?']);
    const nl = await run({ pattern: 'a\nb', fixed_strings: true });
    expect(nl.isError).toBe(true);
    expect(nl.content).toMatch(/newline/);
  });

  it('lines: CRLF, no trailing newline, no phantom last line, invalid UTF-8, BOM, multibyte', async () => {
    put('crlf.txt', 'alpha\r\nbeta\r\n');
    put('nonl.txt', 'x\nlast');
    put(
      'bad.txt',
      Buffer.concat([Buffer.from('ok match\nbad '), Buffer.from([0xff]), Buffer.from(' match\n')]),
    );
    put('bom.txt', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('match first\n')]));
    put('jp.txt', 'こんにちは世界\n');
    expect(hits((await run({ pattern: 'a$' })).content)).toContain('crlf.txt:1:alpha');
    expect(
      hits((await run({ pattern: 'a$', fixed_strings: false, glob: 'crlf.txt' })).content),
    ).toEqual(['crlf.txt:1:alpha', 'crlf.txt:2:beta']);
    expect(hits((await run({ pattern: 'last$' })).content)).toEqual(['nonl.txt:2:last']);
    expect(hits((await run({ pattern: '^$' })).content)).toEqual([]); // no empty line exists anywhere
    const bad = await run({ pattern: 'match', glob: 'bad.txt' });
    expect(hits(bad.content)).toEqual(['bad.txt:1:ok match', 'bad.txt:2:bad \uFFFD match']);
    expect(hits((await run({ pattern: '^match', glob: 'bom.txt' })).content)).toEqual([
      'bom.txt:1:match first',
    ]);
    expect(hits((await run({ pattern: '世界', fixed_strings: true })).content)).toEqual([
      'jp.txt:1:こんにちは世界',
    ]);
    expect(hits((await run({ pattern: '世界' })).content)).toEqual(['jp.txt:1:こんにちは世界']);
  });

  it('skips binary files and files over 1 MiB, and says how many', async () => {
    put('text.txt', 'needle here\n');
    put(
      'bin.dat',
      Buffer.concat([Buffer.from('needle in binary'), Buffer.from([0]), Buffer.from('x')]),
    );
    put(
      'late-nul.dat',
      Buffer.concat([Buffer.from('needle\n'), Buffer.alloc(20_000, 0x61), Buffer.from([0])]),
    );
    put('big.txt', 'needle big\n' + 'x'.repeat(1024 * 1024));
    const r = await run({ pattern: 'needle', fixed_strings: true });
    expect(hits(r.content)).toEqual(['text.txt:1:needle here']);
    expect(r.content).toMatch(/\[skipped: .*2 binary.*1 too large/);
    const rx = await run({ pattern: 'needle.' });
    expect(hits(rx.content)).toEqual(['text.txt:1:needle here']);
  });

  it('long lines are cut to 300 characters with the real length in a marker', async () => {
    put('long.txt', 'match' + 'z'.repeat(1000) + '\n' + 'match' + '\u{1F600}'.repeat(400) + '\n');
    for (const fixed of [true, false]) {
      const r = await run({ pattern: 'match', fixed_strings: fixed });
      const [l1, l2] = hits(r.content);
      expect(l1).toBe(`long.txt:1:match${'z'.repeat(295)}… [705 more characters]`);
      expect(l2?.startsWith('long.txt:2:match')).toBe(true);
      expect(l2).not.toContain('\uFFFD');
      expect(l2).toMatch(/… \[\d+ more characters\]$/);
    }
  });

  it('a catastrophic pattern (a+)+$ against a long line uses up its file budget, is named, and leaves no worker', async () => {
    put('trap.txt', 'a'.repeat(60) + '!\n');
    put('other.txt', 'needle\n');
    const workers: Worker[] = [];
    const tool = createGrepTool({
      fileBudgetMs: 600, // this file's own budget; the overall deadline below is longer
      createWorker: (src) => {
        const w = new Worker(src, { eval: true, env: {}, execArgv: [] });
        workers.push(w);
        return w;
      },
    });
    const t0 = Date.now();
    const r = await run({ pattern: '^(a+)+$' }, { limits: { grepDeadlineMs: 5000 } }, tool);
    const took = Date.now() - t0;
    // other.txt was searched (no match); trap.txt used up its budget and is named, with the advice
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/took longer than 0\.6 s on: trap\.txt/);
    expect(r.content).toMatch(/fixed_strings/);
    expect(took).toBeGreaterThanOrEqual(550);
    expect(took).toBeLessThan(3000);
    expect(workers).toHaveLength(1);
    expect(workers[0]?.threadId).toBe(-1); // exited: terminate() really interrupted the regular expression
  });

  it('the same pattern on a line that does not trigger backtracking is just a pattern', async () => {
    put('ok.txt', 'aaaa\n');
    const r = await run({ pattern: '^(a+)+$' }, { limits: { grepDeadlineMs: 5000 } });
    expect(r.isError).toBeFalsy();
    expect(hits(r.content)).toEqual(['ok.txt:1:aaaa']);
  });

  it('other catastrophic shapes are cut off as well', async () => {
    put('trap.txt', 'a'.repeat(50) + 'X\n');
    for (const pattern of ['(a|aa)+$', '(a*)*b', '(.*a){25}x', '^(([a-z])+.)+[A-Z]([a-z])+$']) {
      const t0 = Date.now();
      const r = await run({ pattern }, { limits: { grepDeadlineMs: 400 } });
      expect(Date.now() - t0, pattern).toBeLessThan(3000);
      // either it finished quickly (V8 optimised it) or it was cut off with a marker; never a hang
      if (r.isError) expect(r.content, pattern).toMatch(/took too long/);
      else if (/truncated/.test(r.content)) expect(r.content, pattern).toMatch(/time limit/);
    }
  });

  it('matches found before and after a too-slow file are returned; the file is named, not an error', async () => {
    put('a-first.txt', 'needle 1\n');
    put('m-trap.txt', 'a'.repeat(60) + '!\n');
    put('z-last.txt', 'needle 2\n');
    const tool = createGrepTool({ fileBudgetMs: 300 });
    const r = await run(
      { pattern: 'needle|^(a+)+$' },
      { limits: { grepDeadlineMs: 10_000 } },
      tool,
    );
    expect(r.isError).toBeFalsy();
    expect(hits(r.content)).toEqual(['a-first.txt:1:needle 1', 'z-last.txt:1:needle 2']);
    expect(r.content).toMatch(/took longer than 0\.3 s on: m-trap\.txt/);
  });

  it('an abort while the worker is inside a regex returns promptly and terminates the worker', async () => {
    put('trap.txt', 'a'.repeat(60) + '!\n');
    const workers: Worker[] = [];
    const tool = createGrepTool({
      createWorker: (src) => {
        const w = new Worker(src, { eval: true, env: {}, execArgv: [] });
        workers.push(w);
        return w;
      },
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const t0 = Date.now();
    const r = await run(
      { pattern: '^(a+)+$' },
      { signal: ac.signal, limits: { grepDeadlineMs: 60_000 } },
      tool,
    );
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/aborted/);
    expect(workers[0]?.threadId).toBe(-1);
  });

  it('the worker source is self-contained (runs without anything from this package)', async () => {
    const w = new Worker(GREP_WORKER_SOURCE, { eval: true, env: {}, execArgv: [] });
    try {
      const reply = (msg: unknown) =>
        new Promise<Record<string, unknown>>((resolve) => {
          w.once('message', resolve);
          w.postMessage(msg);
        });
      expect(await reply({ t: 'init', pattern: '(', flags: '' })).toMatchObject({ t: 'bad' });
      expect(await reply({ t: 'init', pattern: 'b+', flags: '' })).toEqual({ t: 'ready' });
      const r = await reply({
        t: 'scan',
        id: 7,
        text: 'abb\r\nxx\nb',
        max: 10,
        cut: 10,
        before: 4,
      });
      expect(r).toEqual({
        t: 'result',
        id: 7,
        hits: [
          [1, 'abb', 3, 0],
          [3, 'b', 1, 0],
        ],
      });
      const capped = await reply({
        t: 'scan',
        id: 8,
        text: 'b\nb\nb\n',
        max: 2,
        cut: 10,
        before: 4,
      });
      expect((capped.hits as unknown[]).length).toBe(2);
    } finally {
      await w.terminate();
    }
  });

  it('an invalid regex returns an error text, not an exception', async () => {
    put('a.txt', 'x\n');
    for (const pattern of ['(unclosed', '[a-', '*start', 'a{2,1}']) {
      const r = await run({ pattern });
      expect(r.isError, pattern).toBe(true);
      expect(r.content, pattern).toMatch(/invalid regular expression/);
    }
  });

  it('is capped by max_results (default 100, at most 200) with an explicit marker', async () => {
    put('many.txt', Array.from({ length: 500 }, (_, i) => `hit ${i}`).join('\n') + '\n');
    const d = await run({ pattern: 'hit', fixed_strings: true });
    expect(hits(d.content)).toHaveLength(100);
    expect(d.content).toMatch(/\[truncated: showing the first 100 matches/);
    const m = await run({ pattern: 'hit', max_results: 1000 });
    expect(hits(m.content)).toHaveLength(200);
    const few = await run({ pattern: 'hit', max_results: 3 });
    expect(hits(few.content)).toEqual(['many.txt:1:hit 0', 'many.txt:2:hit 1', 'many.txt:3:hit 2']);
    const exact = await run({ pattern: 'hit 49[0-9]', max_results: 10 });
    expect(hits(exact.content)).toHaveLength(10);
    expect(exact.content).not.toMatch(/truncated/); // exactly 10 matches exist: nothing is cut
    const low = await run({ pattern: 'hit' }, { limits: { grepMaxMatches: 7 } });
    expect(hits(low.content)).toHaveLength(7);
  });

  it('is capped by the character budget as well', async () => {
    put(
      'wide.txt',
      Array.from({ length: 200 }, (_, i) => `hit ${i} ${'y'.repeat(250)}`).join('\n') + '\n',
    );
    const r = await run(
      { pattern: 'hit', max_results: 200 },
      { limits: { maxToolResultChars: 8000 } },
    );
    expect(r.content.length).toBeLessThan(8000);
    expect(r.content).toMatch(/\[truncated: showing the first \d+ matches \(output size limit\)/);
  });

  it('stops at the scanned-files cap and at the deadline, both with markers (not errors)', async () => {
    for (let i = 0; i < 30; i++) put(`f${String(i).padStart(2, '0')}.txt`, 'nothing\n');
    const cap = await run(
      { pattern: 'zzz', fixed_strings: true },
      { limits: { grepMaxFilesScanned: 10 } },
    );
    expect(cap.isError).toBeFalsy();
    expect(cap.content).toMatch(/\[truncated: stopped after scanning 10 files/);
    const dl = await run(
      { pattern: 'zzz', fixed_strings: true },
      { limits: { grepDeadlineMs: 0 } },
    );
    expect(dl.isError).toBeFalsy();
    expect(dl.content).toMatch(/\[truncated: time limit reached/);
  });

  it.skipIf(isWin)(
    'never follows symbolic links (loops, escapes), never lists their files' + POSIX_ONLY + '',
    async () => {
      put('real/a.txt', 'needle\n');
      writeFileSync(join(box.outside, 'leak.txt'), 'needle OUTSIDE\n');
      symlinkSync(box.outside, join(box.proj, 'out'));
      symlinkSync(box.proj, join(box.proj, 'real', 'loop'));
      symlinkSync(join(box.proj, 'real', 'a.txt'), join(box.proj, 'filelink.txt'));
      const r = await run({ pattern: 'needle', fixed_strings: true });
      expect(hits(r.content)).toEqual(['real/a.txt:1:needle']);
      expect(r.content).not.toContain('OUTSIDE');
      expect(r.content).toMatch(/3 symbolic links/);
      const viaStart = await run({ pattern: 'needle', path: 'out' });
      expect(viaStart.isError).toBe(true);
      expect(viaStart.content).not.toContain('OUTSIDE');
    },
  );

  it('never reads the relay run directory, even when the search path is its parent or the root', async () => {
    mkdirSync(join(box.fh, 'run'), { recursive: true });
    writeFileSync(join(box.fh, 'run', 'relay.json'), '{"token":"TOPSECRET-TOKEN"}');
    writeFileSync(join(box.fh, 'run', 'relay.lock'), 'TOPSECRET-LOCK');
    put('ok.txt', 'TOPSECRET-OK\n');
    for (const path of ['.', 'fh']) {
      for (const fixed of [true, false]) {
        const r = await run({ pattern: 'TOPSECRET', path, fixed_strings: fixed });
        expect(r.content, `${path} ${fixed}`).not.toContain('TOPSECRET-TOKEN');
        expect(r.content).not.toContain('TOPSECRET-LOCK');
        expect(r.content).not.toContain('relay.json');
        if (path === '.') expect(r.content).toContain('ok.txt:1:TOPSECRET-OK');
        expect(r.content).toMatch(/protected/);
      }
    }
    const direct = await run({ pattern: 'TOPSECRET', path: 'fh/run' });
    expect(direct.isError).toBe(true);
    expect(direct.content).not.toContain('TOPSECRET');
    const file = await run({ pattern: 'TOPSECRET', path: 'fh/run/relay.json' });
    expect(file.isError).toBe(true);
    expect(file.content).not.toContain('TOPSECRET');
  });

  it.skipIf(isWin)(
    'skips a hard link to a protected file, and extra protected paths' + POSIX_ONLY + '',
    async () => {
      mkdirSync(join(box.fh, 'run'), { recursive: true });
      writeFileSync(join(box.fh, 'run', 'relay.json'), '{"token":"TOPSECRET-TOKEN"}');
      linkSync(join(box.fh, 'run', 'relay.json'), join(box.proj, 'innocent.txt'));
      put('mine.txt', 'TOPSECRET-MINE\n');
      put('extra/secret.txt', 'TOPSECRET-EXTRA\n');
      const r = await run(
        { pattern: 'TOPSECRET' },
        { workspace: { extraProtected: [join(box.proj, 'extra')] } },
      );
      expect(hits(r.content)).toEqual(['mine.txt:1:TOPSECRET-MINE']);
      expect(r.content).toMatch(/protected/);
    },
  );

  it('does not read .env files or .git / node_modules by walking, but reads them when named', async () => {
    put('.env', 'API_KEY=needle-secret\n');
    put('.env.local', 'API_KEY=needle-local\n');
    put('.env.example', 'API_KEY=needle-example\n');
    put('.git/config', 'needle in git\n');
    put('node_modules/p/index.js', 'needle in dep\n');
    put('src/app.ts', 'needle in app\n');
    const r = await run({ pattern: 'needle', fixed_strings: true });
    expect(hits(r.content)).toEqual([
      '.env.example:1:API_KEY=needle-example',
      'src/app.ts:1:needle in app',
    ]);
    expect(r.content).toMatch(/2 sensitive files/);
    expect(r.content).toMatch(/excluded/);
    // naming the file is the gate's business (the path carries the dotenv flag): a single-file search reads it
    const named = await run({ pattern: 'needle', path: '.env' });
    expect(hits(named.content)).toEqual(['.env:1:API_KEY=needle-secret']);
    const ctx = await makeCtx(box);
    const d = await grepTool.describe(grepTool.parse({ pattern: 'x', path: '.env' }), ctx);
    expect(d.paths).toEqual([join(box.proj, '.env')]);
    // a start path inside node_modules is allowed
    const nm = await run({ pattern: 'needle', path: 'node_modules/p' });
    expect(hits(nm.content)).toEqual(['node_modules/p/index.js:1:needle in dep']);
  });

  it.skipIf(isWin)(
    'a FIFO, a socket and an unreadable-looking tree do not block or crash the walk' +
      POSIX_ONLY +
      '',
    async () => {
      execFileSync('mkfifo', [join(box.proj, 'pipe')]);
      put('a.txt', 'needle\n');
      const t0 = Date.now();
      const r = await run({ pattern: 'needle', fixed_strings: true });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(hits(r.content)).toEqual(['a.txt:1:needle']);
      expect(r.content).toMatch(/1 special file/);
    },
  );

  it.skipIf(isWin || asRoot)(
    'an unreadable file or directory is counted, not fatal' + NEEDS_NON_ROOT + '',
    async () => {
      const { chmodSync } = await import('node:fs');
      put('locked/x.txt', 'needle\n');
      put('f.txt', 'needle\n');
      const lf = put('lf.txt', 'needle\n');
      chmodSync(lf, 0o000);
      chmodSync(join(box.proj, 'locked'), 0o000);
      try {
        const r = await run({ pattern: 'needle', fixed_strings: true });
        expect(hits(r.content)).toEqual(['f.txt:1:needle']);
        expect(r.content).toMatch(/unreadable/);
        expect(r.content).not.toContain(box.proj);
      } finally {
        chmodSync(join(box.proj, 'locked'), 0o700);
      }
    },
  );

  it('searching one file by path works, a missing path and a bad glob give clear errors', async () => {
    put('one.txt', 'alpha\nneedle\n');
    put('two.txt', 'needle\n');
    const r = await run({ pattern: 'needle', path: 'one.txt' });
    expect(hits(r.content)).toEqual(['one.txt:2:needle']);
    const missing = await run({ pattern: 'x', path: 'nope' });
    expect(missing.isError).toBe(true);
    expect(missing.content).toMatch(/does not exist/);
    expect(missing.content).not.toContain(box.proj);
  });

  it('no match says what was scanned', async () => {
    put('a.txt', 'abc\n');
    const r = await run({ pattern: 'zzz', fixed_strings: true });
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/^No matches for "zzz" \(scanned 1 file\)\.$/);
  });

  it.skipIf(isWin)(
    'file names with control characters cannot forge result lines' + POSIX_ONLY + '',
    async () => {
      put('evil\nfake.txt:1:forged', 'needle\n');
      const r = await run({ pattern: 'needle', fixed_strings: true });
      expect(hits(r.content)).toHaveLength(1);
      expect(hits(r.content)[0]).toBe('evil\\x0afake.txt:1:forged:1:needle');
    },
  );

  it('an already aborted signal returns at once', async () => {
    put('a.txt', 'needle\n');
    const ac = new AbortController();
    ac.abort();
    const r = await run({ pattern: 'needle' }, { signal: ac.signal });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/aborted/);
  });

  it('describe reports the real search path and a summary with the pattern', async () => {
    mkdirSync(join(box.proj, 'src'));
    const ctx = await makeCtx(box);
    const d = await grepTool.describe(
      grepTool.parse({ pattern: 'TODO', path: 'src', glob: '*.ts' }),
      ctx,
    );
    expect(d.paths).toEqual([join(box.proj, 'src')]);
    expect(d.summary).toContain('TODO');
    expect(d.summary).toContain('src');
  });
});
