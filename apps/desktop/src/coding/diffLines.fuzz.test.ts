// SPDX-License-Identifier: Apache-2.0
//
// The diff reader against hostile and random input (seeded, bounded): it finishes, never throws, and what it returns is bounded
// and clean whatever went in. No timing is asserted; a reader that did not finish would not let these tests end.
import { describe, expect, it } from 'vitest';
import { HIDDEN_CHAR } from './hidden';
import {
  MAX_DIFF_FILES,
  MAX_DIFF_INPUT_CHARS,
  MAX_DIFF_LINE_CHARS,
  MAX_KEPT_LINES,
  MAX_PATH_CHARS,
  markHidden,
  markIncomplete,
  parseDiff,
  parseDiffLines,
  placeOf,
  type ParsedDiff,
} from './diffLines';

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

const PIECES = [
  '@@ -1,3 +1,3 @@',
  '@@ -0,0 +1 @@',
  '@@ -1,99999999999 +1,99999999999 @@',
  '@@@ -1 -1 +1 @@@',
  '@@',
  '--- a/x',
  '+++ b/x',
  '--- /dev/null',
  '+++ /dev/null',
  '--- a/../../etc/passwd',
  '+++ b/C:\\Windows\\x\t2020-01-01',
  'diff --git a/a b/b',
  'diff --git a/' + 'p'.repeat(3000) + ' b/q',
  'index 1..2 100644',
  'old mode 100644',
  'new mode 100755',
  'rename from a',
  'rename to ../b',
  'Binary files a and b differ',
  'GIT binary patch',
  'literal 3',
  '\\ No newline at end of file',
  '… (5 more lines; 2 changed lines in 1 hunk not shown)',
  '+<script>alert(1)</script>',
  '-<img src=x onerror=alert(1)>',
  ' javascript:alert(1)',
  '+\u202Eexe.txt\u2066\u2069\u200B\u200D\u0000\u0085\u001b[31m',
  '+⟦U+202E⟧⟦⟦⟧⟧',
  '+' + '\ud800',
  '+' + 'x'.repeat(5000),
  '',
  ' ',
  '+',
  '-',
];

function sample(r: () => number): string {
  const n = 1 + Math.floor(r() * 40);
  const eol = ['\n', '\r\n', '\r'];
  let s = '';
  for (let i = 0; i < n; i++)
    s += PIECES[Math.floor(r() * PIECES.length)]! + eol[Math.floor(r() * 3)]!;
  return r() < 0.5 ? s.slice(0, Math.floor(r() * s.length)) : s;
}

function randomCodeUnits(r: () => number, n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(Math.floor(r() * 0x10000));
  return s;
}

function randomBytes(r: () => number, n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(Math.floor(r() * 256));
  return s;
}

function check(d: ParsedDiff, input: string): void {
  expect(d.lines.length).toBeLessThanOrEqual(MAX_KEPT_LINES);
  expect(d.files.length).toBeLessThanOrEqual(MAX_DIFF_FILES);
  expect(d.total).toBeLessThanOrEqual(Math.min(input.length, MAX_DIFF_INPUT_CHARS) + 1);
  expect(d.added).toBeGreaterThanOrEqual(0);
  expect(d.removed).toBeGreaterThanOrEqual(0);
  for (const l of d.lines) {
    expect(['add', 'del', 'ctx', 'meta']).toContain(l.kind);
    expect(l.text.length).toBeLessThanOrEqual(MAX_DIFF_LINE_CHARS + 1);
    expect(HIDDEN_CHAR.test(l.text), JSON.stringify(l.text.slice(0, 40))).toBe(false);
  }
  for (const f of d.files) {
    expect(f.path.length).toBeLessThanOrEqual(MAX_PATH_CHARS + 1);
    expect(HIDDEN_CHAR.test(f.path)).toBe(false);
    expect(['inside', 'outside', 'traversal', 'unsafe', 'unknown']).toContain(f.place);
  }
  // nothing is left out without being said
  if (!d.incomplete && d.state === 'text') expect(d.lines.length).toBe(d.total);
  if (d.lines.length < d.total) expect(d.incomplete).toBe(true);
}

describe('parseDiff under fuzz', () => {
  it('grammar-built hostile diffs: bounded, clean, and never quietly cut', () => {
    const r = rng(20261231);
    for (let i = 0; i < 400; i++) {
      const s = sample(r);
      check(parseDiff(s, { workspace: i % 2 ? '/home/me/proj' : undefined }), s);
    }
  });
  it('random code units and random bytes', () => {
    const r = rng(7);
    for (let i = 0; i < 60; i++) {
      const s = randomCodeUnits(r, 1 + Math.floor(r() * 3000));
      check(parseDiff(s), s);
      const b = '@@ -1 +1 @@\n+' + randomBytes(r, 1 + Math.floor(r() * 3000));
      check(parseDiff(b), b);
    }
  });
  it('huge counts, nested markers and a million-character line', () => {
    const nested = '+' + '⟦U+202E⟧'.repeat(500) + '\u202E'.repeat(500);
    const d = parseDiff('@@ -1,18446744073709551615 +1,99999999 @@\n' + nested);
    check(d, nested);
    expect(parseDiff('@@ -1 +1 @@\n+' + 'x'.repeat(1_000_000)).state).toBe('too_large');
    const one = parseDiff('@@ -1 +1 @@\n+' + 'x'.repeat(700_000));
    expect(one.state).toBe('text');
    expect(one.lines[1]!.text.length).toBeLessThanOrEqual(MAX_DIFF_LINE_CHARS + 1);
    expect(one.incomplete).toBe(true);
    const all = parseDiff('x'.repeat(5_000_000));
    expect(all.state).toBe('too_large');
    const many = '\n'.repeat(MAX_DIFF_INPUT_CHARS + 10);
    expect(parseDiff(many).state).toBe('empty');
    const bare = '+\n'.repeat(MAX_DIFF_INPUT_CHARS);
    const b = parseDiff(bare);
    check(b, bare);
    expect(b.inputCut).toBe(true);
  });
  it('the other entry points are total over anything', () => {
    const r = rng(99);
    for (let i = 0; i < 100; i++) {
      const s = i % 3 === 0 ? sample(r) : randomCodeUnits(r, 200);
      expect(() => parseDiffLines(s, r() * 200 - 20)).not.toThrow();
      expect(() => markHidden(s, Math.floor(r() * 50) - 2)).not.toThrow();
      expect(() => placeOf(s, r() < 0.5 ? '/w' : undefined)).not.toThrow();
      expect(() => markIncomplete({ summary: { diff: s } } as never)).not.toThrow();
    }
    for (const v of [null, undefined, 0, NaN, [], {}, () => 1, Symbol('s'), 10n])
      expect(() => parseDiff(v as never)).not.toThrow();
  });
  it('markHidden never lets a hidden character through, whatever the cap', () => {
    const r = rng(5);
    for (let i = 0; i < 200; i++) {
      const s = randomCodeUnits(r, 100);
      const m = markHidden(s, 1 + Math.floor(r() * 300));
      expect(HIDDEN_CHAR.test(m.text)).toBe(false);
      expect(m.text.length).toBeLessThanOrEqual(301);
    }
  });
});
