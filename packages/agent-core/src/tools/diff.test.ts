// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { makeDiff } from './diff.js';

const nums = (n: number, f = (i: number) => `line ${i}`): string =>
  Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n';

describe('makeDiff', () => {
  it('identical text gives an empty diff', () => {
    expect(makeDiff('a\nb\n', 'a\nb\n', 'x.txt')).toBe('');
    expect(makeDiff('', '', 'x.txt')).toBe('');
    // also for text far over the summary threshold: nothing changed, nothing to say
    expect(makeDiff(nums(5000), nums(5000), 'big.txt')).toBe('');
  });

  it('added, removed and changed lines with three lines of context', () => {
    const before = nums(20);
    const after = before.replace('line 10\n', 'LINE TEN\n').replace('line 11\n', '');
    const d = makeDiff(before, after, 'src/a.txt');
    expect(d.split('\n')).toEqual([
      '--- a/src/a.txt',
      '+++ b/src/a.txt',
      '@@ -7,8 +7,7 @@',
      ' line 7',
      ' line 8',
      ' line 9',
      '-line 10',
      '-line 11',
      '+LINE TEN',
      ' line 12',
      ' line 13',
      ' line 14',
    ]);
  });

  it('shows a pure addition and a new file', () => {
    expect(makeDiff('a\nc\n', 'a\nb\nc\n', 'f').split('\n')).toEqual([
      '--- a/f',
      '+++ b/f',
      '@@ -1,2 +1,3 @@',
      ' a',
      '+b',
      ' c',
    ]);
    expect(makeDiff('', 'one\ntwo\n', 'new.txt').split('\n')).toEqual([
      '--- a/new.txt',
      '+++ b/new.txt',
      '@@ -0,0 +1,2 @@',
      '+one',
      '+two',
    ]);
    expect(makeDiff('gone\n', '', 'old.txt').split('\n')).toEqual([
      '--- a/old.txt',
      '+++ b/old.txt',
      '@@ -1,1 +0,0 @@',
      '-gone',
    ]);
  });

  it('splits distant changes into separate hunks', () => {
    const before = nums(40);
    const after = before.replace('line 3\n', 'three\n').replace('line 38\n', 'thirty-eight\n');
    const d = makeDiff(before, after, 'f');
    expect(d.match(/^@@ /gm)).toHaveLength(2);
    expect(d).toContain('@@ -1,6 +1,6 @@');
    expect(d).toContain('@@ -35,6 +35,6 @@');
    expect(d).not.toContain(' line 20');
  });

  it('marks a missing newline at the end of the file', () => {
    expect(makeDiff('a\nb', 'a\nb\n', 'f').split('\n')).toEqual([
      '--- a/f',
      '+++ b/f',
      '@@ -1,2 +1,2 @@',
      ' a',
      '-b',
      '\\ No newline at end of file',
      '+b',
    ]);
    expect(makeDiff('a\n', 'a\nz', 'f')).toContain('+z\n\\ No newline at end of file');
  });

  it('truncates with a count', () => {
    const d = makeDiff('', nums(500), 'f', 10);
    const lines = d.split('\n');
    expect(lines).toHaveLength(11);
    expect(lines[10]).toBe('… (493 more lines)');
    expect(lines[3]).toBe('+line 1');
    // default is 80 lines
    const dd = makeDiff('', nums(500), 'f').split('\n');
    expect(dd).toHaveLength(81);
    expect(dd[80]).toBe('… (423 more lines)');
    // exactly at the limit: no marker
    expect(makeDiff('', nums(7), 'f', 10)).not.toContain('more lines');
  });

  it('cuts very long lines so that the preview stays small', () => {
    const d = makeDiff('a\n', 'a\n' + 'x'.repeat(100_000) + '\n', 'f');
    expect(d.length).toBeLessThan(1000);
    expect(d).toMatch(/\+x{200,}… \[\+\d+ chars\]/);
  });

  it('huge files are summarised', () => {
    const d = makeDiff(nums(2500), nums(2500).replace('line 7\n', 'seven\n'), 'big.txt');
    expect(d).toBe('big.txt: 2500 lines → 2500 lines (too large to show a diff)');
    expect(makeDiff('a\n', nums(2001), 'g')).toBe(
      'g: 1 lines → 2001 lines (too large to show a diff)',
    );
    // 2,000 lines is still diffed
    expect(makeDiff(nums(2000), nums(2000).replace('line 7\n', 'seven\n'), 'ok')).toContain(
      '+seven',
    );
  });

  it('stays bounded in time when two large files differ everywhere', () => {
    const a = nums(2000, (i) => `a${i}`);
    const b = nums(2000, (i) => `b${i}`);
    const t0 = Date.now();
    const d = makeDiff(a, b, 'f', 20);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(d).toContain('-a1\n');
    expect(d).toContain('more lines)');
  });

  it('finds a minimal script on repeated lines', () => {
    const d = makeDiff('a\na\na\n', 'a\na\n', 'f').split('\n');
    expect(d.filter((l) => l.startsWith('-') && !l.startsWith('---'))).toHaveLength(1);
    expect(d.filter((l) => l.startsWith('+') && !l.startsWith('+++'))).toHaveLength(0);
  });
});
