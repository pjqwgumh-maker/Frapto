// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_WRITE_BYTES } from '../limits.js';
import { ToolArgError, type CheckpointHook, type ToolOutput } from '../types.js';
import { editFileTool } from './editFile.js';
import { readFileTool } from './readFile.js';
import { makeBox, makeCtx, describeAndRun, recordingCheckpoint, type Box } from './testbox.js';

const isWin = process.platform === 'win32';
const POSIX_ONLY = ' (skipped on Windows: POSIX modes, symlinks and FIFOs)';

describe('edit_file', () => {
  let box: Box;
  beforeEach(() => {
    box = makeBox();
  });
  afterEach(() => box.cleanup());

  const p = (rel: string) => join(box.proj, rel);
  const put = (rel: string, body: string | Buffer) => {
    mkdirSync(join(p(rel), '..'), { recursive: true });
    writeFileSync(p(rel), body);
    return p(rel);
  };
  const text = (rel: string) => readFileSync(p(rel), 'utf8');
  const ctxWith = async (checkpoint?: CheckpointHook) => {
    const ctx = await makeCtx(box);
    return checkpoint ? { ...ctx, checkpoint } : ctx;
  };
  type Args = { path: string; old_string: string; new_string: string; replace_all?: boolean };
  /** describe + run like the loop; a describe that refuses is reported as the error result of the call. */
  const edit = async (args: Args, checkpoint?: CheckpointHook): Promise<ToolOutput> => {
    try {
      return (await describeAndRun(editFileTool, args, await ctxWith(checkpoint))).result;
    } catch (e) {
      if (e instanceof ToolArgError) return { content: e.message, isError: true };
      throw e;
    }
  };
  const noTemps = () => expect(readdirSync(box.proj).filter((n) => n.endsWith('.tmp'))).toEqual([]);

  it('has the plan shape and a strict schema', () => {
    expect(editFileTool.name).toBe('edit_file');
    expect(editFileTool.kind).toBe('write');
    expect(editFileTool.trust).toBe('local');
    expect(editFileTool.parameters).toMatchObject({
      type: 'object',
      required: ['path', 'old_string', 'new_string'],
      additionalProperties: false,
    });
    expect(editFileTool.parse({ path: 'a', old_string: 'x', new_string: '' })).toEqual({
      path: 'a',
      old_string: 'x',
      new_string: '',
    });
    expect(
      editFileTool.parse({ path: 'a', old_string: 'x', new_string: 'y', replace_all: true }),
    ).toEqual({ path: 'a', old_string: 'x', new_string: 'y', replace_all: true });
    for (const bad of [
      {},
      { path: 'a', old_string: 'x' },
      { path: 'a', new_string: 'x' },
      { path: '', old_string: 'x', new_string: 'y' },
      { path: 'a', old_string: '', new_string: 'y' },
      { path: 'a', old_string: 'x', new_string: 1 },
      { path: 'a', old_string: 'x', new_string: 'y', replace_all: 'yes' },
      { path: 'a', old_string: 'x', new_string: 'y', extra: 1 },
      { path: 'a', old_string: 'x', new_string: 'x' },
      { path: 'a', old_string: 'a\0', new_string: 'y' },
      { path: 'a', old_string: 'x', new_string: 'y\0' },
      { path: 'a', old_string: '\ud800', new_string: 'y' },
      { path: 'a', old_string: 'x', new_string: 'y'.repeat(MAX_WRITE_BYTES + 1) },
      'a',
      null,
    ]) {
      expect(() => editFileTool.parse(bad), JSON.stringify(bad).slice(0, 60)).toThrow(ToolArgError);
    }
  });

  describe('matching', () => {
    it('replaces a unique match', async () => {
      put('a.ts', 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
      const r = await edit({
        path: 'a.ts',
        old_string: 'const b = 2;',
        new_string: 'const b = 20;',
      });
      expect(r.isError).toBeFalsy();
      expect(text('a.ts')).toBe('const a = 1;\nconst b = 20;\nconst c = 3;\n');
      expect(r.content).toContain('a.ts');
      expect(r.content).toMatch(/replaced 1 occurrence/);
      expect(r.content).toMatch(/line 2/);
      noTemps();
    });

    it('zero matches: error, file unchanged, no dump of the file', async () => {
      const body = 'alpha\nbeta SENTINEL-LINE-CONTENT\ngamma\n';
      put('a.txt', body);
      const r = await edit({ path: 'a.txt', old_string: 'delta', new_string: 'x' });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/not found/i);
      expect(r.content).toContain('read_file');
      expect(r.content).not.toContain('SENTINEL');
      expect(r.content.length).toBeLessThan(1500);
      expect(text('a.txt')).toBe(body);
    });

    it('zero matches: hints where the first line is, and about whitespace', async () => {
      put('a.py', 'def f():\n    x = 1\n    return x\n\ndef g():\n    x = 1\n');
      const r = await edit({
        path: 'a.py',
        old_string: 'def f():\n  x = 1\n',
        new_string: 'def f():\n  y = 1\n',
      });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/first line of old_string .*line 1/);
      expect(r.content).toMatch(/whitespace/i);
      const w = await edit({ path: 'a.py', old_string: 'x   =  1', new_string: 'z' });
      expect(w.content).toMatch(/whitespace/i);
    });

    it('two matches without replace_all: error with the count and the lines, file unchanged', async () => {
      const body = 'foo\nbar\nfoo\nbaz\nfoo\n';
      put('a.txt', body);
      const r = await edit({ path: 'a.txt', old_string: 'foo', new_string: 'qux' });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/3 times|3 places|3 occurrences/);
      expect(r.content).toMatch(/lines 1, 3, 5/);
      expect(r.content).toContain('replace_all');
      expect(text('a.txt')).toBe(body);
    });

    it('many matches: only the first lines are listed', async () => {
      put('a.txt', 'x\n'.repeat(500));
      const r = await edit({ path: 'a.txt', old_string: 'x', new_string: 'y' });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/500/);
      expect(r.content).toMatch(/lines 1, 2, 3, 4, 5/);
      expect(r.content.length).toBeLessThan(600);
    });

    it('overlapping matches count as several: aa in aaa is ambiguous', async () => {
      put('a.txt', 'aaa');
      const r = await edit({ path: 'a.txt', old_string: 'aa', new_string: 'b' });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/2 (times|places|occurrences)/);
      const all = await edit({
        path: 'a.txt',
        old_string: 'aa',
        new_string: 'b',
        replace_all: true,
      });
      expect(all.isError).toBeFalsy();
      expect(text('a.txt')).toBe('ba'); // non-overlapping, left to right
    });

    it('replace_all replaces all', async () => {
      put('a.txt', 'foo bar foo\nfoo\n');
      const r = await edit({
        path: 'a.txt',
        old_string: 'foo',
        new_string: 'x',
        replace_all: true,
      });
      expect(r.isError).toBeFalsy();
      expect(text('a.txt')).toBe('x bar x\nx\n');
      expect(r.content).toMatch(/replaced 3 occurrences/);
      // replace_all with a single match is fine
      const one = await edit({
        path: 'a.txt',
        old_string: 'bar',
        new_string: 'baz',
        replace_all: true,
      });
      expect(one.isError).toBeFalsy();
    });

    it('empty old_string and old == new are errors', async () => {
      put('a.txt', 'x\n');
      for (const [o, n] of [
        ['', 'y'],
        ['x', 'x'],
      ] as const) {
        expect(() => editFileTool.parse({ path: 'a.txt', old_string: o, new_string: n })).toThrow(
          ToolArgError,
        );
      }
      expect(text('a.txt')).toBe('x\n');
    });

    it('an edit that only differs by line ending style is a no-op and refused', async () => {
      put('a.txt', 'a\r\nb\r\n');
      const r = await edit({ path: 'a.txt', old_string: 'a\r\nb', new_string: 'a\nb' });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/no change|identical|same/i);
    });

    it('treats old_string as plain text: regex characters have no meaning', async () => {
      const body = 'a.c abc a*c (x [y] ^z$ \\d+ {2}\n';
      put('a.txt', body);
      const miss = await edit({ path: 'a.txt', old_string: 'a.c a.c', new_string: 'Z' });
      expect(miss.isError).toBe(true);
      for (const [o, n] of [
        ['a.c', 'DOT'],
        ['a*c', 'STAR'],
        ['(x', 'PAREN'],
        ['[y]', 'CLASS'],
        ['^z$', 'ANCHORS'],
        ['\\d+', 'ESC'],
        ['{2}', 'BRACE'],
      ]) {
        const r = await edit({ path: 'a.txt', old_string: o as string, new_string: n as string });
        expect(r.isError, o).toBeFalsy();
      }
      expect(text('a.txt')).toBe('DOT abc STAR PAREN CLASS ANCHORS ESC BRACE\n');
      // ".*" does not match everything
      put('b.txt', 'one\ntwo\n');
      const star = await edit({ path: 'b.txt', old_string: '.*', new_string: 'x' });
      expect(star.isError).toBe(true);
      expect(text('b.txt')).toBe('one\ntwo\n');
    });

    it("treats new_string as plain text: $&, $1, $$, $` and $' are literal", async () => {
      put('a.txt', 'name = OLD;\n');
      const specials = ['$&', '$1', '$$', '$`', "$'", '$<n>', '\\1', '$0'];
      for (const s of specials) {
        put('a.txt', 'name = OLD;\n');
        const r = await edit({ path: 'a.txt', old_string: 'OLD', new_string: s });
        expect(r.isError, s).toBeFalsy();
        expect(text('a.txt'), s).toBe(`name = ${s};\n`);
      }
      put('b.txt', 'a-a-a');
      await edit({ path: 'b.txt', old_string: 'a', new_string: '[$&|$1]', replace_all: true });
      expect(text('b.txt')).toBe('[$&|$1]-[$&|$1]-[$&|$1]');
    });

    it('matches exact Unicode: NFC old_string does not match an NFD file, and says why', async () => {
      const nfd = 'cafe\u0301';
      const nfc = 'caf\u00e9';
      put('d.txt', `${nfd}\n`);
      const miss = await edit({ path: 'd.txt', old_string: nfc, new_string: 'tea' });
      expect(miss.isError).toBe(true);
      expect(miss.content).toMatch(/normali[sz]ation/i);
      expect(text('d.txt')).toBe(`${nfd}\n`);
      const hit = await edit({ path: 'd.txt', old_string: nfd, new_string: 'tea' });
      expect(hit.isError).toBeFalsy();
      expect(text('d.txt')).toBe('tea\n');
      // the other way round
      put('e.txt', `${nfc}\n`);
      const miss2 = await edit({ path: 'e.txt', old_string: nfd, new_string: 'tea' });
      expect(miss2.isError).toBe(true);
      expect(miss2.content).toMatch(/normali[sz]ation/i);
      // text around the edit keeps its form byte for byte
      put('f.txt', `${nfd} KEEP ${nfc} X\n`);
      await edit({ path: 'f.txt', old_string: 'X', new_string: 'Y' });
      expect(readFileSync(p('f.txt'))).toEqual(Buffer.from(`${nfd} KEEP ${nfc} Y\n`, 'utf8'));
    });

    it('matches the raw bytes of the file, not what read_file shows', async () => {
      put('esc.txt', 'before \u001b[31mred\u001b[0m after\nline\u202eend\n');
      const ctx = await ctxWith();
      const shown = await readFileTool.run(readFileTool.parse({ path: 'esc.txt' }), ctx);
      expect(shown.content).toContain('\\x1b[31mred');
      expect(shown.content).toContain('line\\u202eend');
      // old_string copied from the rendered text is not in the file
      const copied = await edit({
        path: 'esc.txt',
        old_string: 'before \\x1b[31mred',
        new_string: 'X',
      });
      expect(copied.isError).toBe(true);
      expect(copied.content).toMatch(/escape/i); // the hint: it was shown as an escape
      const copied2 = await edit({
        path: 'esc.txt',
        old_string: 'line\\u202eend',
        new_string: 'X',
      });
      expect(copied2.isError).toBe(true);
      // the real characters match
      const real = await edit({
        path: 'esc.txt',
        old_string: 'before \u001b[31mred',
        new_string: 'before red',
      });
      expect(real.isError).toBeFalsy();
      expect(text('esc.txt')).toBe('before red\u001b[0m after\nline\u202eend\n');
    });

    it('a placeholder of the display layer in old_string: matches only the real text, and says what it is', async () => {
      put('p.txt', 'password=hunter2-real-value\n');
      const miss = await edit({
        path: 'p.txt',
        old_string: 'password=[redacted]',
        new_string: 'x',
      });
      expect(miss.isError).toBe(true);
      expect(miss.content).toMatch(/\[redacted\]/);
      expect(miss.content).toMatch(/placeholder/i);
      expect(text('p.txt')).toBe('password=hunter2-real-value\n');
      // a file that really contains the text can be edited (this repository's own tests do)
      put('q.txt', 'expect(x).toBe("[redacted]");\n');
      const ok = await edit({ path: 'q.txt', old_string: '"[redacted]"', new_string: 'REDACTED' });
      expect(ok.isError).toBeFalsy();
      for (const m of [
        '… [line truncated: 4000 bytes in the line]',
        '[40 characters before]…',
        '… [9 more characters]',
      ]) {
        const r = await edit({ path: 'p.txt', old_string: `x ${m}`, new_string: 'y' });
        expect(r.isError).toBe(true);
        expect(r.content).toMatch(/placeholder/i);
      }
    });

    it('writes new_string as given even when it holds a placeholder, and the preview says so (the match was made on the real text, so nothing hidden can be overwritten)', async () => {
      put('p.txt', 'password=hunter2-real-value\nother=1\n');
      const out = await describeAndRun(
        editFileTool,
        {
          path: 'p.txt',
          old_string: 'password=hunter2-real-value',
          new_string: 'password=[redacted]',
        },
        await ctxWith(),
      );
      expect(out.result.isError).toBeFalsy();
      expect(out.summary.summary).toMatch(/placeholder/i);
      expect(text('p.txt')).toBe('password=[redacted]\nother=1\n');
      // text that mentions the placeholder (a test of the secret printer) is ordinary content
      put('q.txt', 'a [redacted] b\n');
      expect(
        (await edit({ path: 'q.txt', old_string: ' b', new_string: ' [redacted]' })).isError,
      ).toBeFalsy();
    });

    it('says when the edit looks already applied (a retry after an unknown outcome)', async () => {
      put('a.txt', 'x = 1\n');
      const first = await edit({ path: 'a.txt', old_string: 'x = 1', new_string: 'x = 2' });
      expect(first.isError).toBeFalsy();
      const again = await edit({ path: 'a.txt', old_string: 'x = 1', new_string: 'x = 2' });
      expect(again.isError).toBe(true);
      expect(again.content).toMatch(/already contains new_string|already been applied/i);
      expect(text('a.txt')).toBe('x = 2\n');
    });
  });

  describe('line endings, BOM and the end of the file', () => {
    it('CRLF file edited with an LF string keeps CRLF', async () => {
      put('w.txt', 'one\r\ntwo\r\nthree\r\n');
      const r = await edit({
        path: 'w.txt',
        old_string: 'one\ntwo',
        new_string: 'uno\ndos\ndos-b',
      });
      expect(r.isError).toBeFalsy();
      expect(readFileSync(p('w.txt'), 'utf8')).toBe('uno\r\ndos\r\ndos-b\r\nthree\r\n');
    });

    it('CRLF file: CRLF in the strings is the same as LF, and replace_all keeps every line end', async () => {
      put('w.txt', 'a\r\nb\r\na\r\nb\r\n');
      const r = await edit({
        path: 'w.txt',
        old_string: 'a\r\nb',
        new_string: 'x\r\ny',
        replace_all: true,
      });
      expect(r.isError).toBeFalsy();
      expect(readFileSync(p('w.txt'), 'utf8')).toBe('x\r\ny\r\nx\r\ny\r\n');
    });

    it('CRLF file without a final newline stays without one', async () => {
      put('w.txt', 'a\r\nb');
      await edit({ path: 'w.txt', old_string: 'b', new_string: 'c\nd' });
      expect(readFileSync(p('w.txt'), 'utf8')).toBe('a\r\nc\r\nd');
    });

    it('CRLF file: a lone CR in a string is refused, the file is untouched', async () => {
      put('w.txt', 'a\r\nb\r\n');
      const r = await edit({ path: 'w.txt', old_string: 'a', new_string: 'x\ry' });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/carriage return/i);
      expect(readFileSync(p('w.txt'), 'utf8')).toBe('a\r\nb\r\n');
    });

    it('CRLF file: the diff is shown without CR noise', async () => {
      put('w.txt', 'a\r\nb\r\n');
      const ctx = await ctxWith();
      const s = await editFileTool.describe(
        editFileTool.parse({ path: 'w.txt', old_string: 'b', new_string: 'c' }),
        ctx,
      );
      expect(s.diff).toContain('-b\n+c');
      expect(s.diff).not.toContain('\r');
      expect(s.summary).toMatch(/CRLF/);
    });

    it('LF file: CRLF in the strings is turned into LF, so no mixed endings appear', async () => {
      put('l.txt', 'a\nb\nc\n');
      const r = await edit({ path: 'l.txt', old_string: 'a\r\nb', new_string: 'x\r\ny' });
      expect(r.isError).toBeFalsy();
      expect(readFileSync(p('l.txt'), 'utf8')).toBe('x\ny\nc\n');
    });

    it('a file with mixed line endings is refused (never guessed), unchanged', async () => {
      const body = 'a\r\nb\nc\r\n';
      put('m.txt', body);
      const r = await edit({ path: 'm.txt', old_string: 'b', new_string: 'x' });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/mixed line endings/i);
      expect(r.content).toMatch(/2 CRLF/);
      expect(r.content).toMatch(/1 LF/);
      expect(readFileSync(p('m.txt'), 'utf8')).toBe(body);
      // CRLF plus a lone CR is mixed too
      put('m2.txt', 'a\r\nb\rc\r\n');
      expect((await edit({ path: 'm2.txt', old_string: 'a', new_string: 'x' })).isError).toBe(true);
    });

    it('a file with lone CR line ends only (old Mac) is edited byte for byte', async () => {
      put('cr.txt', 'a\rb\rc\r');
      const r = await edit({ path: 'cr.txt', old_string: 'b\rc', new_string: 'B\rC' });
      expect(r.isError).toBeFalsy();
      expect(readFileSync(p('cr.txt'), 'utf8')).toBe('a\rB\rC\r');
    });

    it('keeps a UTF-8 BOM, and does not need it in old_string', async () => {
      put('bom.txt', '\ufeffhello\nworld\n');
      const r = await edit({ path: 'bom.txt', old_string: 'hello', new_string: 'hi' });
      expect(r.isError).toBeFalsy();
      expect(readFileSync(p('bom.txt'))).toEqual(
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hi\nworld\n')]),
      );
      // a BOM + CRLF file
      put('bom2.txt', '\ufeffa\r\nb\r\n');
      await edit({ path: 'bom2.txt', old_string: 'a\nb', new_string: 'x\ny' });
      expect(readFileSync(p('bom2.txt'), 'utf8')).toBe('\ufeffx\r\ny\r\n');
    });

    it('trailing newline: untouched by an edit elsewhere, kept absent, and editable at the very end', async () => {
      put('n1.txt', 'a\nb');
      await edit({ path: 'n1.txt', old_string: 'b', new_string: 'c' });
      expect(text('n1.txt')).toBe('a\nc');
      put('n2.txt', 'a\nb\n');
      await edit({ path: 'n2.txt', old_string: 'b', new_string: 'c' });
      expect(text('n2.txt')).toBe('a\nc\n');
      // the edit may add or remove the final newline explicitly
      put('n3.txt', 'a\nb\n');
      await edit({ path: 'n3.txt', old_string: 'b\n', new_string: 'b' });
      expect(text('n3.txt')).toBe('a\nb');
      put('n4.txt', 'a\nb');
      await edit({ path: 'n4.txt', old_string: 'b', new_string: 'b\n' });
      expect(text('n4.txt')).toBe('a\nb\n');
      // deleting text leaves the rest alone
      put('n5.txt', 'keep\ndrop\nkeep2\n');
      await edit({ path: 'n5.txt', old_string: 'drop\n', new_string: '' });
      expect(text('n5.txt')).toBe('keep\nkeep2\n');
    });

    it('the diff marks a missing final newline', async () => {
      put('n.txt', 'a\nb');
      const ctx = await ctxWith();
      const s = await editFileTool.describe(
        editFileTool.parse({ path: 'n.txt', old_string: 'b', new_string: 'b\n' }),
        ctx,
      );
      expect(s.diff).toContain('No newline at end of file');
    });
  });

  describe('what is refused', () => {
    it('refuses binary files, UTF-16 text, invalid UTF-8 and files over 2 MiB', async () => {
      put('bin.dat', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]));
      const bin = await edit({ path: 'bin.dat', old_string: 'PNG', new_string: 'x' });
      expect(bin.isError).toBe(true);
      expect(bin.content).toMatch(/binary/);
      put('u16.txt', Buffer.from('\ufeffhello', 'utf16le'));
      const u16 = await edit({ path: 'u16.txt', old_string: 'hello', new_string: 'x' });
      expect(u16.content).toMatch(/UTF-16/);
      const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
      put('latin1.txt', latin);
      const l1 = await edit({ path: 'latin1.txt', old_string: 'caf', new_string: 'x' });
      expect(l1.isError).toBe(true);
      expect(l1.content).toMatch(/not valid UTF-8/);
      expect(readFileSync(p('latin1.txt'))).toEqual(latin);
      put('big.txt', 'a'.repeat(MAX_WRITE_BYTES) + 'b');
      const big = await edit({ path: 'big.txt', old_string: 'b', new_string: 'x' });
      expect(big.isError).toBe(true);
      expect(big.content).toMatch(/too large/);
      expect(statSync(p('big.txt')).size).toBe(MAX_WRITE_BYTES + 1);
    });

    it('refuses an edit that makes the file larger than 2 MiB, before building it', async () => {
      put('g.txt', 'x'.repeat(100_000));
      const r = await edit({
        path: 'g.txt',
        old_string: 'x',
        new_string: 'y'.repeat(100),
        replace_all: true,
      });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/too large|larger than/);
      expect(text('g.txt')).toBe('x'.repeat(100_000));
    });

    it('edits a file of nearly 2 MiB in reasonable time, with a million matches', async () => {
      put('h.txt', 'ab'.repeat(MAX_WRITE_BYTES / 4));
      const t0 = Date.now();
      const r = await edit({ path: 'h.txt', old_string: 'a', new_string: 'A', replace_all: true });
      expect(r.isError).toBeFalsy();
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(text('h.txt').startsWith('AbAb')).toBe(true);
      const amb = await edit({ path: 'h.txt', old_string: 'b', new_string: 'B' });
      expect(amb.isError).toBe(true);
      expect(amb.content.length).toBeLessThan(600);
    });

    it('a missing file points to write_file; a directory is refused', async () => {
      const r = await edit({ path: 'nope.txt', old_string: 'a', new_string: 'b' });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/does not exist/);
      expect(r.content).toContain('write_file');
      expect(existsSync(p('nope.txt'))).toBe(false);
      mkdirSync(p('dir'));
      const d = await edit({ path: 'dir', old_string: 'a', new_string: 'b' });
      expect(d.isError).toBe(true);
      expect(d.content).toMatch(/directory/);
    });

    it('refuses a read-only file, a FIFO and a protected path' + POSIX_ONLY, async () => {
      if (isWin) return;
      const ro = put('ro.txt', 'keep\n');
      chmodSync(ro, 0o444);
      const r = await edit({ path: 'ro.txt', old_string: 'keep', new_string: 'x' });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/read-only/);
      expect(text('ro.txt')).toBe('keep\n');
      execFileSync('mkfifo', [p('fifo')]);
      const f = await edit({ path: 'fifo', old_string: 'a', new_string: 'b' });
      expect(f.isError).toBe(true);
      expect(f.content).toMatch(/not a regular file/);
      mkdirSync(join(box.home, '.ssh'), { recursive: true });
      writeFileSync(join(box.home, '.ssh', 'config'), 'Host x\n');
      const s = await edit({
        path: join(box.home, '.ssh', 'config'),
        old_string: 'x',
        new_string: 'y',
      });
      expect(s.isError).toBe(true);
      expect(s.content).toMatch(/protected/);
      expect(readFileSync(join(box.home, '.ssh', 'config'), 'utf8')).toBe('Host x\n');
    });

    it(
      'does not follow a symlink out of the workspace; follows one that stays inside' + POSIX_ONLY,
      async () => {
        if (isWin) return;
        writeFileSync(join(box.outside, 'v.txt'), 'precious\n');
        symlinkSync(join(box.outside, 'v.txt'), p('evil.txt'));
        const r = await edit({ path: 'evil.txt', old_string: 'precious', new_string: 'gone' });
        expect(r.isError).toBe(true);
        expect(r.content).toMatch(/symbolic link/);
        expect(readFileSync(join(box.outside, 'v.txt'), 'utf8')).toBe('precious\n');
        put('real.txt', 'inner\n');
        symlinkSync(p('real.txt'), p('good.txt'));
        const ok = await edit({ path: 'good.txt', old_string: 'inner', new_string: 'edited' });
        expect(ok.isError).toBeFalsy();
        expect(text('real.txt')).toBe('edited\n');
      },
    );

    it('a symlink swapped in after the preview is not followed' + POSIX_ONLY, async () => {
      if (isWin) return;
      put('f.txt', 'v1\n');
      writeFileSync(join(box.outside, 'f.txt'), 'v1\n');
      const ctx = await ctxWith();
      const args = editFileTool.parse({ path: 'f.txt', old_string: 'v1', new_string: 'v2' });
      const s = await editFileTool.describe(args, ctx);
      execFileSync('rm', [p('f.txt')]);
      symlinkSync(join(box.outside, 'f.txt'), p('f.txt'));
      const r = await editFileTool.run(args, { ...ctx, fingerprint: s.fingerprint as string });
      expect(r.isError).toBe(true);
      expect(readFileSync(join(box.outside, 'f.txt'), 'utf8')).toBe('v1\n');
    });

    it(
      'does not write through a hard link: the other name keeps its content, and the preview says so' +
        POSIX_ONLY,
      async () => {
        if (isWin) return;
        put('h1.txt', 'shared\n');
        linkSync(p('h1.txt'), p('h2.txt'));
        const ctx = await ctxWith();
        const s = await editFileTool.describe(
          editFileTool.parse({ path: 'h1.txt', old_string: 'shared', new_string: 'changed' }),
          ctx,
        );
        expect(s.summary).toMatch(/hard link/);
        await edit({ path: 'h1.txt', old_string: 'shared', new_string: 'changed' });
        expect(text('h1.txt')).toBe('changed\n');
        expect(text('h2.txt')).toBe('shared\n');
      },
    );
  });

  describe('writing', () => {
    it('is atomic and keeps the mode', async () => {
      const f = put('run.sh', '#!/bin/sh\necho old\n');
      if (!isWin) chmodSync(f, 0o750);
      const ino = statSync(f).ino;
      const r = await edit({ path: 'run.sh', old_string: 'old', new_string: 'new' });
      expect(r.isError).toBeFalsy();
      if (!isWin) {
        expect(statSync(f).mode & 0o777).toBe(0o750);
        expect(statSync(f).ino).not.toBe(ino);
      }
      noTemps();
    });

    it('calls beforeWrite before the rename and afterWrite after, with the real path', async () => {
      const f = put('t.txt', 'old\n');
      const seen: string[] = [];
      const cp = recordingCheckpoint(seen, {
        beforeWrite: (real) => {
          seen.push(`before sees ${readFileSync(real, 'utf8').trim()}`);
          return Promise.resolve();
        },
        afterWrite: (real) => {
          seen.push(`after sees ${readFileSync(real, 'utf8').trim()}`);
          return Promise.resolve();
        },
      });
      await edit({ path: 't.txt', old_string: 'old', new_string: 'new' }, cp);
      expect(seen).toEqual(['before sees old', 'after sees new']);
      expect(readFileSync(f, 'utf8')).toBe('new\n');
    });

    it('a rejecting beforeWrite leaves the file untouched and says nothing was written', async () => {
      put('t.txt', 'old\n');
      const cp = recordingCheckpoint([], {
        beforeWrite: () => Promise.reject(new Error('too large to checkpoint')),
      });
      const r = await edit({ path: 't.txt', old_string: 'old', new_string: 'new' }, cp);
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/nothing was written/i);
      expect(text('t.txt')).toBe('old\n');
      noTemps();
    });

    it('describe changes nothing and offers a diff, the real path, the fingerprint and the flags', async () => {
      put('.husky/pre-commit', 'echo hi\n');
      const before = statSync(p('.husky/pre-commit')).mtimeMs;
      const ctx = await ctxWith();
      const s = await editFileTool.describe(
        editFileTool.parse({ path: '.husky/pre-commit', old_string: 'hi', new_string: 'pwned' }),
        ctx,
      );
      expect(text('.husky/pre-commit')).toBe('echo hi\n');
      expect(statSync(p('.husky/pre-commit')).mtimeMs).toBe(before);
      expect(s.paths).toEqual([p('.husky/pre-commit')]);
      expect(s.diff).toContain('-echo hi');
      expect(s.diff).toContain('+echo pwned');
      expect(s.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(s.summary).toContain('exec_config');
    });

    it('the file changed between describe and run: error and nothing written', async () => {
      const f = put('c.txt', 'v1 target\n');
      const ctx = await ctxWith();
      const args = editFileTool.parse({ path: 'c.txt', old_string: 'target', new_string: 'mine' });
      const s = await editFileTool.describe(args, ctx);
      // another change that leaves old_string in place
      writeFileSync(f, 'v2 target\n');
      const r = await editFileTool.run(args, { ...ctx, fingerprint: s.fingerprint as string });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/changed after/i);
      expect(r.content).toContain('read_file');
      expect(readFileSync(f, 'utf8')).toBe('v2 target\n');
      // and one that removes it
      writeFileSync(f, 'v3 other\n');
      const r2 = await editFileTool.run(args, { ...ctx, fingerprint: s.fingerprint as string });
      expect(r2.isError).toBe(true);
      expect(r2.content).toMatch(/changed after/i);
      expect(readFileSync(f, 'utf8')).toBe('v3 other\n');
      // same size, same mtime: the content hash still catches it
      writeFileSync(f, 'v1 target\n');
      const s3 = await editFileTool.describe(args, ctx);
      const st = statSync(f);
      writeFileSync(f, 'vX target\n');
      execFileSync('touch', ['-d', `@${st.mtimeMs / 1000}`, f]);
      const r3 = await editFileTool.run(args, { ...ctx, fingerprint: s3.fingerprint as string });
      expect(r3.isError).toBe(true);
      expect(readFileSync(f, 'utf8')).toBe('vX target\n');
      noTemps();
    });

    it('a change during the checkpoint is caught by the check after it', async () => {
      const f = put('race.txt', 'a target b\n');
      const cp = recordingCheckpoint([], {
        beforeWrite: () => {
          writeFileSync(f, 'a target c\n');
          return Promise.resolve();
        },
      });
      const r = await edit({ path: 'race.txt', old_string: 'target', new_string: 'mine' }, cp);
      expect(r.isError).toBe(true);
      expect(readFileSync(f, 'utf8')).toBe('a target c\n');
    });

    it('refuses to run without a preview', async () => {
      put('f.txt', 'x\n');
      const ctx = await ctxWith();
      const r = await editFileTool.run(
        editFileTool.parse({ path: 'f.txt', old_string: 'x', new_string: 'y' }),
        ctx,
      );
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/preview/i);
      expect(text('f.txt')).toBe('x\n');
    });

    it('honours an abort', async () => {
      put('f.txt', 'x\n');
      const ac = new AbortController();
      const ctx = await makeCtx(box, { signal: ac.signal });
      const args = editFileTool.parse({ path: 'f.txt', old_string: 'x', new_string: 'y' });
      const s = await editFileTool.describe(args, ctx);
      ac.abort();
      const r = await editFileTool.run(args, { ...ctx, fingerprint: s.fingerprint as string });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/abort/i);
      expect(text('f.txt')).toBe('x\n');
    });

    it('counts hidden characters that the edit introduces', async () => {
      put('f.txt', 'x\n');
      const ctx = await ctxWith();
      const s = await editFileTool.describe(
        editFileTool.parse({ path: 'f.txt', old_string: 'x', new_string: 'a\u202eb\u200b' }),
        ctx,
      );
      expect(s.summary).toMatch(/2 hidden or control characters/);
    });

    it('result messages carry paths and counts, not content', async () => {
      const secret = 'sk-live-0123456789abcdef0123456789abcdef';
      put('f.txt', `KEY=old\n`);
      const r = await edit({ path: 'f.txt', old_string: 'old', new_string: secret });
      expect(r.content).not.toContain(secret);
      expect(r.content).not.toContain(box.base);
    });
  });
});
