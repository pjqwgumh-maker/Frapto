// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, symlinkSync, writeFileSync, linkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GlobError, compileGlob, expandBraces, globMatch, globTool } from './glob.js';
import { makeBox, makeCtx, type Box } from './testbox.js';

const isWin = process.platform === 'win32';
const POSIX_ONLY = ' (skipped on Windows: POSIX symlinks, links and FIFOs)';

describe('glob syntax', () => {
  it('* does not cross a slash, ** does, ? is one character', () => {
    expect(globMatch('*.ts', 'a.ts')).toBe(true);
    expect(globMatch('*.ts', 'src/a.ts')).toBe(false);
    expect(globMatch('src/*.ts', 'src/a.ts')).toBe(true);
    expect(globMatch('src/*.ts', 'src/x/a.ts')).toBe(false);
    expect(globMatch('**/*.ts', 'a.ts')).toBe(true);
    expect(globMatch('**/*.ts', 'src/x/y/a.ts')).toBe(true);
    expect(globMatch('src/**/a.ts', 'src/a.ts')).toBe(true);
    expect(globMatch('src/**/a.ts', 'src/x/y/a.ts')).toBe(true);
    expect(globMatch('src/**/a.ts', 'lib/a.ts')).toBe(false);
    expect(globMatch('a?c', 'abc')).toBe(true);
    expect(globMatch('a?c', 'ac')).toBe(false);
    expect(globMatch('a?c', 'a/c')).toBe(false);
    expect(globMatch('a?c', 'a\u{1F600}c')).toBe(true); // one code point, not one UTF-16 unit
  });

  it('a trailing ** means everything below, and never the directory itself', () => {
    expect(globMatch('src/**', 'src/a.ts')).toBe(true);
    expect(globMatch('src/**', 'src/x/a.ts')).toBe(true);
    expect(globMatch('src/**', 'src')).toBe(false);
    expect(globMatch('src/', 'src/a.ts')).toBe(true);
  });

  it('braces expand to alternatives, also nested and across slashes', () => {
    expect(globMatch('*.{ts,tsx}', 'a.tsx')).toBe(true);
    expect(globMatch('*.{ts,tsx}', 'a.js')).toBe(false);
    expect(globMatch('{src,lib}/**/*.{ts,{js,mjs}}', 'lib/a/b.mjs')).toBe(true);
    expect(globMatch('{a/b,c}/x', 'a/b/x')).toBe(true);
    expect(globMatch('{a,b}{1,2}', 'b2')).toBe(true);
    // not a group: one alternative, or unbalanced -> literal braces
    expect(globMatch('{a}', '{a}')).toBe(true);
    expect(globMatch('{a', '{a')).toBe(true);
    expect(globMatch('a}', 'a}')).toBe(true);
    expect(expandBraces('x{a,b}y')).toEqual(['xay', 'xby']);
  });

  it('a backslash escapes a metacharacter; brackets are literal', () => {
    expect(globMatch('a\\*b', 'a*b')).toBe(true);
    expect(globMatch('a\\*b', 'axb')).toBe(false);
    expect(globMatch('a\\?', 'a?')).toBe(true);
    expect(globMatch('[id]/page.tsx', '[id]/page.tsx')).toBe(true);
    expect(globMatch('[id]/page.tsx', 'i/page.tsx')).toBe(false);
    expect(globMatch('a\\{b,c\\}', 'a{b,c}')).toBe(true);
  });

  it('dotfiles are ordinary names, matching is case-sensitive, ./ is dropped', () => {
    expect(globMatch('*', '.env')).toBe(true);
    expect(globMatch('**/*.ts', '.github/x.ts')).toBe(true);
    expect(globMatch('*.TS', 'a.ts')).toBe(false);
    expect(globMatch('./src/*.ts', 'src/a.ts')).toBe(true);
  });

  it('anywhere: a single-element pattern matches the name at any depth, others stay anchored', () => {
    const any = (p: string, path: string) => compileGlob(p, { anywhere: true }).matches(path);
    expect(any('*.ts', 'a.ts')).toBe(true);
    expect(any('*.ts', 'src/x/a.ts')).toBe(true);
    expect(any('*.{ts,md}', 'docs/a.md')).toBe(true);
    expect(any('src/*.ts', 'src/a.ts')).toBe(true);
    expect(any('src/*.ts', 'x/src/a.ts')).toBe(false);
    expect(any('{a.ts,src/b.ts}', 'deep/a.ts')).toBe(true);
    expect(any('{a.ts,src/b.ts}', 'deep/src/b.ts')).toBe(false);
  });

  it('refuses patterns that cannot be relative paths', () => {
    expect(() => compileGlob('')).toThrow(GlobError);
    expect(() => compileGlob('/etc/*')).toThrow(/relative/);
    expect(() => compileGlob('../x')).toThrow(/\.\./);
    expect(() => compileGlob('a/../b')).toThrow(/\.\./);
    expect(() => compileGlob('a'.repeat(2000))).toThrow(/too long/);
    expect(() => compileGlob('a\0b')).toThrow(GlobError);
  });
});

describe('glob is linear-time safe', () => {
  it('** repeated many times does not blow up (no exponential backtracking)', () => {
    const pattern = Array.from({ length: 40 }, () => '**').join('/') + '/*.nomatch';
    const deep = Array.from({ length: 60 }, (_, i) => `d${i}`).join('/') + '/a.ts';
    const t0 = Date.now();
    expect(globMatch(pattern, deep)).toBe(false);
    expect(globMatch(pattern.replace('nomatch', 'ts'), deep)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('stars inside one segment against a long non-matching name stay polynomial', () => {
    const pattern = '*a'.repeat(200) + 'b';
    const name = 'a'.repeat(250);
    const t0 = Date.now();
    expect(globMatch(pattern, name)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('brace expansion is bounded: 2^20 alternatives are refused, not built', () => {
    const pattern = Array.from({ length: 20 }, () => '{a,b}').join('');
    const t0 = Date.now();
    expect(() => compileGlob(pattern)).toThrow(/too many alternatives/);
    expect(Date.now() - t0).toBeLessThan(500);
    // 128 alternatives is the limit
    expect(expandBraces('{a,b}'.repeat(7))).toHaveLength(128);
    expect(() => expandBraces('{a,b}'.repeat(8))).toThrow(GlobError);
  });

  it('thousands of unbalanced or nested braces are linear, not exponential', () => {
    const t0 = Date.now();
    expect(globMatch('{'.repeat(900), 'x')).toBe(false);
    expect(() => compileGlob('{'.repeat(500) + '}'.repeat(500))).toThrow(/nested too deeply/);
    expect(globMatch('{a,'.repeat(300) + 'b', 'x')).toBe(false); // 300 unclosed groups: all literal
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('couldContain prunes directories that cannot lead to a match', () => {
    const m = compileGlob('src/**/*.ts');
    expect(m.couldContain([])).toBe(true);
    expect(m.couldContain(['src'])).toBe(true);
    expect(m.couldContain(['src', 'a', 'b'])).toBe(true);
    expect(m.couldContain(['lib'])).toBe(false);
    const flat = compileGlob('src/*.ts');
    expect(flat.couldContain(['src'])).toBe(true);
    expect(flat.couldContain(['src', 'a'])).toBe(false);
  });

  it('mentions() says which literal directory names a pattern spells out', () => {
    expect(compileGlob('node_modules/**/package.json').mentions('node_modules')).toBe(true);
    expect(compileGlob('**/*.json').mentions('node_modules')).toBe(false);
    expect(compileGlob('{a,node_modules}/*').mentions('node_modules')).toBe(true);
  });
});

describe('glob tool', () => {
  let box: Box;
  beforeEach(() => {
    box = makeBox();
  });
  afterEach(() => box.cleanup());

  const put = (rel: string, body = 'x') => {
    const p = join(box.proj, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, body);
  };
  const run = async (args: unknown, ctxOpts: Parameters<typeof makeCtx>[1] = {}) => {
    const ctx = await makeCtx(box, ctxOpts);
    return globTool.run(globTool.parse(args), ctx);
  };

  it('has the plan shape: read, local, strict schema', () => {
    expect(globTool.name).toBe('glob');
    expect(globTool.kind).toBe('read');
    expect(globTool.trust).toBe('local');
    expect(globTool.parameters).toMatchObject({
      type: 'object',
      required: ['pattern'],
      additionalProperties: false,
    });
    expect(() => globTool.parse({})).toThrow();
    expect(() => globTool.parse({ pattern: 'a', extra: 1 })).toThrow(/unknown/);
    expect(() => globTool.parse({ pattern: '' })).toThrow();
    expect(() => globTool.parse({ pattern: 5 })).toThrow();
    expect(() => globTool.parse({ pattern: '{a,b}'.repeat(10) })).toThrow(/too many alternatives/);
  });

  it('** and {a,b} and ? find files, sorted ascending, relative to the workspace', async () => {
    put('src/a.ts');
    put('src/b.tsx');
    put('src/deep/c.ts');
    put('src/deep/d.js');
    put('lib/e.ts');
    put('src/x1.ts');
    const r = await run({ pattern: 'src/**/*.{ts,tsx}' });
    expect(r.isError).toBeFalsy();
    expect(r.content.split('\n').filter((l) => !l.startsWith('['))).toEqual([
      'src/a.ts',
      'src/b.tsx',
      'src/deep/c.ts',
      'src/x1.ts',
    ]);
    const q = await run({ pattern: 'src/x?.ts' });
    expect(q.content).toBe('src/x1.ts');
  });

  it('order is plain code-unit order of the full path (a.b before a/x), whatever the directory order', async () => {
    put('a/x');
    put('a.b');
    put('a-b/y');
    put('a0');
    const r = await run({ pattern: '**' });
    expect(r.content.split('\n')).toEqual(['a-b/y', 'a.b', 'a/x', 'a0']);
  });

  it('path restricts the search and results stay workspace-relative', async () => {
    put('src/a.ts');
    put('lib/b.ts');
    const r = await run({ pattern: '**/*.ts', path: 'src' });
    expect(r.content).toBe('src/a.ts');
  });

  it('excludes .git and node_modules by default; a pattern may name node_modules, never .git', async () => {
    put('a.js');
    put('.git/config');
    put('node_modules/pkg/index.js');
    put('sub/node_modules/x/y.js');
    const all = await run({ pattern: '**/*' });
    expect(all.content.split('\n')[0]).toBe('a.js');
    expect(all.content.split('\n').filter((l) => !l.startsWith('['))).toEqual(['a.js']);
    expect(all.content).toMatch(/excluded/);
    const nm = await run({ pattern: 'node_modules/**/*.js' });
    expect(nm.content).toContain('node_modules/pkg/index.js');
    const git = await run({ pattern: '.git/**' });
    expect(git.content).not.toContain('.git/config');
  });

  it.skipIf(isWin)(
    'does not follow a symlinked directory (loops, escapes)' + POSIX_ONLY + '',
    async () => {
      put('real/a.ts');
      put('secret.ts');
      mkdirSync(join(box.outside, 'd'), { recursive: true });
      writeFileSync(join(box.outside, 'd', 'leak.ts'), 'x');
      symlinkSync(box.outside, join(box.proj, 'out')); // escape
      symlinkSync(box.proj, join(box.proj, 'real', 'loop')); // loop back to the root
      symlinkSync(join(box.proj, 'real'), join(box.proj, 'alias')); // alias inside
      const r = await run({ pattern: '**/*.ts' });
      expect(r.isError).toBeFalsy();
      const files = r.content.split('\n').filter((l) => !l.startsWith('['));
      expect(files).toEqual(['real/a.ts', 'secret.ts']);
      expect(r.content).toMatch(/3 symbolic links/);
    },
  );

  it.skipIf(isWin)(
    'a start path that is a symlink out of the workspace is refused' + POSIX_ONLY + '',
    async () => {
      symlinkSync(box.outside, join(box.proj, 'out'));
      writeFileSync(join(box.outside, 'leak.ts'), 'x');
      const r = await run({ pattern: '**', path: 'out' });
      expect(r.isError).toBe(true);
      expect(r.content).not.toContain('leak.ts');
    },
  );

  it('is capped at 1000 results with an explicit marker, never building more', async () => {
    for (let i = 0; i < 1100; i++) put(`d/f${String(i).padStart(4, '0')}.txt`);
    const r = await run({ pattern: 'd/*.txt' });
    const lines = r.content.split('\n');
    expect(lines.filter((l) => l.startsWith('d/'))).toHaveLength(1000);
    expect(lines[0]).toBe('d/f0000.txt');
    expect(lines[999]).toBe('d/f0999.txt');
    expect(r.content).toMatch(/\[truncated: showing the first 1000 matches/);
  });

  it('is capped by the character budget too (very long names)', async () => {
    const long = 'n'.repeat(200);
    for (let i = 0; i < 300; i++) put(`d/${long}${i}`);
    const r = await run({ pattern: 'd/*' }, { limits: { maxToolResultChars: 10_000 } });
    expect(r.content.length).toBeLessThan(10_000);
    expect(r.content).toMatch(/\[truncated: .*output size/);
  });

  it('respects the limit passed in ctx.limits.globMaxResults (can only lower)', async () => {
    for (let i = 0; i < 20; i++) put(`f${i}.txt`);
    const r = await run({ pattern: '*.txt' }, { limits: { globMaxResults: 5 } });
    expect(r.content.split('\n').filter((l) => l.endsWith('.txt'))).toHaveLength(5);
    expect(r.content).toMatch(/first 5 matches/);
  });

  it('skips protected files and says how many (relay run directory below the search path)', async () => {
    put('ok.txt');
    mkdirSync(join(box.fh, 'run'), { recursive: true });
    writeFileSync(join(box.fh, 'run', 'relay.json'), '{"token":"TOPSECRET"}');
    writeFileSync(join(box.fh, 'run', 'relay.lock'), '1');
    const r = await run({ pattern: '**' });
    expect(r.content).toContain('ok.txt');
    expect(r.content).not.toContain('relay.json');
    expect(r.content).not.toContain('relay.lock');
    expect(r.content).toMatch(/protected/);
    // asking for the protected directory itself is refused
    const direct = await run({ pattern: '*', path: 'fh/run' });
    expect(direct.isError).toBe(true);
    expect(direct.content).toMatch(/protected/);
  });

  it.skipIf(isWin)('skips a hard link to a protected file' + POSIX_ONLY + '', async () => {
    mkdirSync(join(box.fh, 'run'), { recursive: true });
    writeFileSync(join(box.fh, 'run', 'relay.json'), '{"token":"TOPSECRET"}');
    linkSync(join(box.fh, 'run', 'relay.json'), join(box.proj, 'innocent.txt'));
    put('ok.txt');
    const r = await run({ pattern: '*.txt' });
    expect(r.content).toContain('ok.txt');
    expect(r.content).not.toContain('innocent.txt');
  });

  it('no match, a missing directory and a file as path give clear texts', async () => {
    put('a.txt');
    expect((await run({ pattern: '*.zzz' })).content).toMatch(/No files matched/);
    const missing = await run({ pattern: '*', path: 'nope' });
    expect(missing.isError).toBe(true);
    expect(missing.content).toMatch(/does not exist/);
    const file = await run({ pattern: '*', path: 'a.txt' });
    expect(file.isError).toBe(true);
    expect(file.content).toMatch(/not a directory/);
  });

  it.skipIf(isWin)(
    'control characters in file names cannot forge result lines' + POSIX_ONLY + '',
    async () => {
      put('evil\nfake/line.txt');
      put('esc\x1b[2Jname.txt');
      const r = await run({ pattern: '**' });
      const lines = r.content.split('\n');
      expect(lines.some((l) => l === 'fake/line.txt')).toBe(false);
      expect(r.content).not.toContain('\x1b');
      expect(r.content).toContain('evil\\x0afake/line.txt');
    },
  );

  it('stops at the deadline with a marker instead of hanging', async () => {
    for (let i = 0; i < 50; i++) put(`d${i % 5}/f${i}.txt`);
    const r = await run({ pattern: '**' }, { limits: { grepDeadlineMs: 0 } });
    expect(r.content).toMatch(/\[truncated: .*time limit/);
  });

  it('stops scanning at the entry cap and says so', async () => {
    for (let i = 0; i < 40; i++) put(`f${String(i).padStart(2, '0')}.txt`);
    const r = await run({ pattern: '*.nomatch' }, { limits: { grepMaxFilesScanned: 2 } });
    expect(r.content).toMatch(/\[truncated: .*entries/);
  });

  it('an already aborted signal returns promptly with an error marker', async () => {
    put('a.txt');
    const ac = new AbortController();
    ac.abort();
    const r = await run({ pattern: '**' }, { signal: ac.signal });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/aborted/);
  });

  it('describe reports the REAL start path and a short summary', async () => {
    const ctx = await makeCtx(box);
    mkdirSync(join(box.proj, 'src'));
    const d = await globTool.describe(globTool.parse({ pattern: '**/*.ts', path: 'src' }), ctx);
    expect(d.paths).toEqual([join(box.proj, 'src')]);
    expect(d.summary).toContain('**/*.ts');
    const protectedDescribe = await globTool.describe(
      globTool.parse({ pattern: '*', path: 'fh/run' }),
      ctx,
    );
    expect(protectedDescribe.paths).toEqual(['fh/run']); // not resolvable to ok: the gate sees the raw input
  });
});
