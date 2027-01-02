// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  DIFF_FIRST_LINES,
  MAX_DIFF_INPUT_CHARS,
  MAX_DIFF_LINE_CHARS,
  MAX_KEPT_LINES,
  markHidden,
  markIncomplete,
  parseDiff,
  parseDiffLines,
  placeOf,
} from './diffLines';

const BASIC = [
  '--- a/README.md',
  '+++ b/README.md',
  '@@ -1,3 +1,3 @@',
  ' # Frapto',
  '-Teh quick brown fox',
  '+The quick brown fox',
  ' jumps.',
].join('\n');

const kinds = (d: string) => parseDiff(d).lines.map((l) => l.kind);

describe('markHidden: reversing, hidden and control characters become visible marks', () => {
  it('marks BiDi controls, zero width, NUL, C1, ESC and lone surrogates', () => {
    const m = markHidden('a\u202Eb\u2066c\u2069d\u200Be\u0000f\u0085g\u001bh\ud800i', 1000);
    expect(m.text).toBe(
      'a⟦U+202E⟧b⟦U+2066⟧c⟦U+2069⟧d⟦U+200B⟧e⟦U+0000⟧f⟦U+0085⟧g⟦U+001B⟧h⟦U+D800⟧i',
    );
    expect(m.hidden).toBe(8);
  });
  it('leaves text the server already escaped exactly as it is (no double processing)', () => {
    const s = 'x \\u{202E} y \\u{200B} \\n <b>';
    const m = markHidden(s, 1000);
    expect(m.text).toBe(s);
    expect(m.hidden).toBe(0);
  });
  it('a literal mark written by the author cannot pass for one of ours', () => {
    expect(markHidden('⟦U+202E⟧', 1000).text).toBe('⟦U+27E6⟧U+202E⟦U+27E7⟧');
  });
  it('keeps tabs and plain text, cuts at the cap without splitting a pair or a mark', () => {
    expect(markHidden('a\tb', 10).text).toBe('a\tb');
    const cut = markHidden('😀'.repeat(10), 5);
    expect(cut.text).toBe('😀😀…');
    expect(cut.cut).toBe(true);
    const m = markHidden('ab\u202Ecd', 8);
    expect(m.text).toBe('ab…');
  });
  it('is total', () => {
    expect(markHidden(undefined as never, 10)).toEqual({
      text: '',
      hidden: 0,
      cut: false,
      dropped: 0,
    });
    expect(markHidden('abc', 0).text).toBe('…');
  });
});

describe('parseDiff: the shape agent-core writes', () => {
  it('sorts lines into notes, context, removals and additions', () => {
    expect(kinds(BASIC)).toEqual(['meta', 'meta', 'meta', 'ctx', 'del', 'add', 'ctx']);
    const d = parseDiff(BASIC);
    expect(d.lines[4]!.text).toBe('Teh quick brown fox');
    expect(d.added).toBe(1);
    expect(d.removed).toBe(1);
    expect(d.state).toBe('text');
    expect(d.incomplete).toBe(false);
  });
  it('"\\ No newline at end of file" is a note', () => {
    expect(
      kinds('@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file'),
    ).toEqual(['meta', 'del', 'meta', 'add', 'meta']);
  });
  it('the last line "… (K more lines; ...)" is a note that says the diff is cut', () => {
    const d = parseDiff(
      '@@ -1,2 +1,2 @@\n-a\n+b\n… (40 more lines; 12 changed lines in 3 hunks not shown)',
    );
    expect(d.lines[3]!.kind).toBe('meta');
    expect(d.serverCut).toBe(true);
    expect(d.incomplete).toBe(true);
    expect(d.added).toBe(1);
  });
  it('a removed line that starts with "-- " inside a hunk is a removal, not a header', () => {
    const d = parseDiff('@@ -1 +1 @@\n--- old comment\n+++ new comment');
    expect(d.lines.map((l) => l.kind)).toEqual(['meta', 'del', 'add']);
    expect(d.files).toHaveLength(0);
  });
  it('a line it cannot place is a note, never a change', () => {
    expect(kinds('@@ -1 +1 @@\nsomething else')).toEqual(['meta', 'meta']);
  });
  it('an empty context line (a tool that trims spaces) is context', () => {
    expect(kinds('@@ -1,3 +1,3 @@\n a\n\n b')).toEqual(['meta', 'ctx', 'ctx', 'ctx']);
  });
  it('CRLF, lone CR and LF all end a line; a trailing newline adds no line', () => {
    expect(kinds('@@ -1 +1 @@\r\n-a\r\n+b\r\n')).toEqual(['meta', 'del', 'add']);
    expect(kinds('@@ -1 +1 @@\r-a\r+b')).toEqual(['meta', 'del', 'add']);
    expect(parseDiff('@@ -1 +1 @@\r\n-a\r\n+b\r\n').lines[1]!.text).toBe('a');
  });
  it('empty and blank are "empty"; nothing that is not a string throws', () => {
    expect(parseDiff('').state).toBe('empty');
    expect(parseDiff('\n\n').state).toBe('empty');
    for (const v of [undefined, null, 5, {}, [], Symbol('x')])
      expect(parseDiff(v as never).state).toBe('empty');
  });
});

describe('parseDiff: git headers, renames, modes, binary', () => {
  const GIT = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1111111..2222222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1 +1 @@',
    '-x',
    '+y',
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1 @@',
    '+hello',
  ].join('\n');
  it('lists each file with its change, its counts and where it sits', () => {
    const d = parseDiff(GIT);
    expect(d.files.map((f) => [f.path, f.change, f.added, f.removed, f.place])).toEqual([
      ['src/a.ts', 'modified', 1, 1, 'inside'],
      ['new.txt', 'added', 1, 0, 'inside'],
    ]);
    expect(d.lines.filter((l) => l.kind === 'meta').length).toBe(10);
  });
  it('a rename with no content change has no lines to show but is a file', () => {
    const d = parseDiff(
      'diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt',
    );
    expect(d.state).toBe('text');
    expect(d.files[0]).toMatchObject({ path: 'new.txt', oldPath: 'old.txt', change: 'renamed' });
    expect(d.added + d.removed).toBe(0);
  });
  it('a mode-only change is a file with change "mode"', () => {
    const d = parseDiff('diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755');
    expect(d.files[0]).toMatchObject({ path: 'run.sh', change: 'mode' });
  });
  it('a deleted file', () => {
    const d = parseDiff(
      'diff --git a/x b/x\ndeleted file mode 100644\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone',
    );
    expect(d.files[0]).toMatchObject({ path: 'x', change: 'deleted', removed: 1 });
  });
  it('binary: "Binary files differ" and "GIT binary patch" are "cannot show"', () => {
    const a = parseDiff('diff --git a/i.png b/i.png\nBinary files a/i.png and b/i.png differ');
    expect(a.state).toBe('binary');
    expect(a.files[0]).toMatchObject({ path: 'i.png', change: 'binary' });
    expect(a.incomplete).toBe(true);
    const b = parseDiff(
      [
        'diff --git a/i.bin b/i.bin',
        'GIT binary patch',
        'literal 5',
        'zcmZQzU|?',
        '',
        'literal 0',
        'HcmV?d00001',
      ].join('\n'),
    );
    expect(b.state).toBe('binary');
    expect(b.lines.some((l) => l.kind === 'add' || l.kind === 'del')).toBe(false);
  });
  it('text that is mostly control characters is "binary", not a wall of marks', () => {
    const junk =
      '@@ -1 +1 @@\n+' + Array.from({ length: 300 }, (_, i) => String.fromCharCode(i % 8)).join('');
    const d = parseDiff(junk);
    expect(d.state).toBe('binary');
    expect(d.lines).toEqual([]);
    expect(d.incomplete).toBe(true);
  });
  it('a path that is hostile in a header is a flagged file, never dropped', () => {
    const d = parseDiff('--- a/../../etc/passwd\n+++ b/../../etc/passwd\n@@ -1 +1 @@\n-x\n+y');
    expect(d.files[0]!.place).toBe('traversal');
    expect(d.files[0]!.path).toBe('../../etc/passwd');
  });
  it('a hostile header with marks, huge text and junk stays bounded and visible', () => {
    const d = parseDiff(
      `--- a/${'x'.repeat(50_000)}\u202E\n+++ b/${'y'.repeat(50_000)}\n@@ -1 +1 @@\n-a\n+b`,
    );
    expect(d.files[0]!.path.length).toBeLessThanOrEqual(1001);
    expect(d.lines[0]!.text.length).toBeLessThanOrEqual(MAX_DIFF_LINE_CHARS + 1);
  });
  it('more than 50 files: 50 are listed, the rest counted, and the diff is incomplete', () => {
    const many = Array.from(
      { length: 70 },
      (_, i) => `diff --git a/f${i} b/f${i}\n--- a/f${i}\n+++ b/f${i}\n@@ -1 +1 @@\n-a\n+b`,
    ).join('\n');
    const d = parseDiff(many);
    expect(d.files).toHaveLength(50);
    expect(d.filesDropped).toBe(20);
    expect(d.incomplete).toBe(true);
  });
});

describe('parseDiff: counts in hunk headers are advice, not trust', () => {
  it('counts too large: the next file header still ends the hunk', () => {
    const d = parseDiff(
      'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,99 +1,99 @@\n-x\n+y\ndiff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-p\n+q',
    );
    expect(d.files.map((f) => f.path)).toEqual(['a', 'b']);
    expect(d.countsOff).toBe(true);
    expect(d.added).toBe(2);
  });
  it('counts too small: lines past the count are still shown as what they look like', () => {
    const d = parseDiff('@@ -1,1 +1,1 @@\n-a\n+b\n-c\n+d');
    expect(d.lines.map((l) => l.kind)).toEqual(['meta', 'del', 'add', 'del', 'add']);
  });
  it('a malformed or huge header is a note and breaks nothing', () => {
    for (const h of [
      '@@',
      '@@ -a +b @@',
      '@@ -1,99999999999999999999 +1 @@',
      '@@@ -1 -1 +1 @@@',
      '@@ -1,2 +1,2',
    ])
      expect(kinds(`${h}\n-a\n+b`).slice(1)).toEqual(['del', 'add']);
    expect(parseDiff('@@ -1,99999999999999999999 +1 @@\n-a').countsOff).toBe(true);
  });
  it('without a hunk header, the pair --- / +++ is a header only as a pair', () => {
    expect(parseDiff('--- a/x\n+++ b/x\n-y\n+z').files[0]!.path).toBe('x');
    expect(kinds('--- a/x\n+++ b/x\n-y\n+z')).toEqual(['meta', 'meta', 'del', 'add']);
  });
});

describe('parseDiff: limits', () => {
  it('reads at most MAX_DIFF_INPUT_CHARS and says so', () => {
    const big = '@@ -1 +1 @@\n' + '+line\n'.repeat(60_000);
    expect(big.length).toBeGreaterThan(MAX_DIFF_INPUT_CHARS);
    const d = parseDiff(big);
    expect(d.inputCut).toBe(true);
    expect(d.inputChars).toBe(big.length);
    expect(d.incomplete).toBe(true);
    expect(d.lines.length).toBeLessThanOrEqual(MAX_KEPT_LINES);
    expect(d.total).toBeLessThanOrEqual(MAX_DIFF_INPUT_CHARS);
  });
  it('keeps at most MAX_KEPT_LINES lines, counts the rest, and says so', () => {
    const d = parseDiff('@@ -1 +1 @@\n' + '+a\n'.repeat(MAX_KEPT_LINES + 500));
    expect(d.lines).toHaveLength(MAX_KEPT_LINES);
    expect(d.linesDropped).toBe(501);
    expect(d.added).toBe(MAX_KEPT_LINES + 500);
    expect(d.incomplete).toBe(true);
  });
  it('a line of 100,000 characters is cut, counted, and makes the diff incomplete', () => {
    const d = parseDiff('@@ -1 +1 @@\n+' + 'x'.repeat(100_000));
    expect(d.lines[1]!.text.length).toBeLessThanOrEqual(MAX_DIFF_LINE_CHARS + 1);
    expect(d.cutLines).toBe(1);
    expect(d.incomplete).toBe(true);
  });
  it('a diff far beyond any honest size is "too large" and is not read', () => {
    const d = parseDiff('+' + 'x'.repeat(MAX_DIFF_INPUT_CHARS * 5));
    expect(d.state).toBe('too_large');
    expect(d.lines).toEqual([]);
    expect(d.incomplete).toBe(true);
  });
});

describe('parseDiffLines: the first lines and how many are left', () => {
  const many = '@@ -1,200 +1,200 @@\n' + Array.from({ length: 200 }, (_, i) => `+l${i}`).join('\n');
  it('gives 80 lines by default and the number left out', () => {
    const r = parseDiffLines(many);
    expect(DIFF_FIRST_LINES).toBe(80);
    expect(r.lines).toHaveLength(80);
    expect(r.omitted).toBe(201 - 80);
  });
  it('gives all when asked; bad limits fall back to the default', () => {
    expect(parseDiffLines(many, Infinity).omitted).toBe(0);
    expect(parseDiffLines(many, NaN).lines).toHaveLength(80);
    expect(parseDiffLines(many, -3).lines).toHaveLength(80);
  });
});

describe('placeOf: where a file path points, against the folder that was chosen', () => {
  const ws = '/home/me/proj';
  it('relative paths are inside; traversal is flagged even if it lands inside', () => {
    expect(placeOf('src/a.ts', ws)).toBe('inside');
    expect(placeOf('./src/a.ts', ws)).toBe('inside');
    expect(placeOf('../other/a.ts', ws)).toBe('traversal');
    expect(placeOf('src/../a.ts', ws)).toBe('traversal');
    expect(placeOf('src\\..\\a.ts', ws)).toBe('traversal');
    expect(placeOf('src/%2e%2e/a.ts', ws)).toBe('traversal');
    expect(placeOf('a/.. /b', ws)).toBe('traversal');
  });
  it('absolute paths are inside only when under the folder (whole segments)', () => {
    expect(placeOf('/home/me/proj/a.ts', ws)).toBe('inside');
    expect(placeOf('/home/me/proj', ws)).toBe('inside');
    expect(placeOf('/home/me/proj2/a.ts', ws)).toBe('outside');
    expect(placeOf('/etc/passwd', ws)).toBe('outside');
    expect(placeOf('C:\\Windows\\x', ws)).toBe('outside');
    expect(placeOf('//server/share/x', ws)).toBe('outside');
    expect(placeOf('~/x', ws)).toBe('outside');
    expect(placeOf('/home/me/proj/../x', ws)).toBe('traversal');
  });
  it('a Windows folder is compared without regard to case and slashes', () => {
    expect(placeOf('c:/Users/me/Proj/a.ts', 'C:\\Users\\me\\proj')).toBe('inside');
    expect(placeOf('D:/x', 'C:\\Users\\me\\proj')).toBe('outside');
  });
  it('without a folder, an absolute path cannot be checked', () => {
    expect(placeOf('/etc/passwd', undefined)).toBe('unknown');
    expect(placeOf('src/a.ts', undefined)).toBe('inside');
    expect(placeOf('../a', undefined)).toBe('traversal');
  });
  it('control, hidden and empty paths are unsafe', () => {
    expect(placeOf('a\u202Eb', ws)).toBe('unsafe');
    expect(placeOf('a\u0000b', ws)).toBe('unsafe');
    expect(placeOf('', ws)).toBe('unsafe');
    expect(placeOf('file:///etc/passwd', ws)).toBe('unsafe');
    expect(placeOf(5 as never, ws)).toBe('unsafe');
  });
});

describe('markIncomplete: a request whose diff the screen cannot show whole says so', () => {
  const req = (diff: string, previewIncomplete = false) =>
    ({
      tool: 'edit_file',
      summary: { summary: 's', paths: ['a'], diff, previewIncomplete },
    }) as never;
  it('sets previewIncomplete when the diff is cut, and leaves a whole one alone', () => {
    const cut = req('@@ -1 +1 @@\n+' + 'x'.repeat(5000));
    expect(
      (markIncomplete(cut) as never as { summary: { previewIncomplete: boolean } }).summary
        .previewIncomplete,
    ).toBe(true);
    const whole = req(BASIC);
    expect(markIncomplete(whole)).toBe(whole);
  });
  it('never turns an incomplete request into a complete one, and never mutates', () => {
    const r = req(BASIC, true);
    expect(markIncomplete(r)).toBe(r);
    const cut = req('@@ -1 +1 @@\n+' + 'x'.repeat(5000));
    markIncomplete(cut);
    expect(
      (cut as never as { summary: { previewIncomplete: boolean } }).summary.previewIncomplete,
    ).toBe(false);
  });
  it('is total', () => {
    for (const v of [undefined, null, 1, {}, { summary: null }, { summary: { diff: 5 } }])
      expect(() => markIncomplete(v as never)).not.toThrow();
  });
});

describe('parseDiff: an input cut alone makes the diff incomplete', () => {
  it('many short lines past the input limit: no line dropped, none cut, still incomplete', () => {
    const lines = ['@@ -0,0 +1,4000 @@'];
    for (let i = 0; i < 4000; i++) lines.push('+' + 'x'.repeat(50));
    const text = lines.join('\n');
    expect(text.length).toBeGreaterThan(MAX_DIFF_INPUT_CHARS);
    const d = parseDiff(text, {});
    expect(d.inputCut).toBe(true);
    expect(d.linesDropped).toBe(0);
    expect(d.cutLines).toBe(0);
    expect(d.incomplete).toBe(true);
  });
});
