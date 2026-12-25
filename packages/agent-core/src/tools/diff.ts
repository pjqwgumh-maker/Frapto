// SPDX-License-Identifier: Apache-2.0
//
// A unified diff (three lines of context) for the approval screen. It is a PREVIEW for a person: bounded in size
// and in time whatever the files look like, and it never throws on odd text.
//
//   * identical text           -> "" (callers say "no change" themselves)
//   * more than 2,000 lines on either side -> one line, "path: N lines → M lines (too large to show a diff)"
//   * line-based LCS on what is left after the common head and tail are cut off; when that middle part is still
//     too big for the table (a million cells) the middle is shown as "all removed, all added", which is a valid
//     (if not minimal) diff
//   * more than `maxLines` lines of diff (default 80): the first ones, then "… (K more lines)"
//   * one line is shown with at most 200 characters ("… [+N chars]"): a minified file must not become a
//     200,000-character approval screen. Hidden characters are NOT handled here (the loop shows them escaped and
//     counts them); text cut away here is not shown at all, so the write tools count hidden characters over the
//     whole new text themselves and say so in the summary.
//   * a final line without a newline is a different line from the same text with one, and is marked
//     "\ No newline at end of file" as `diff` does.

export const DIFF_MAX_FILE_LINES = 2000;
export const DIFF_DEFAULT_MAX_LINES = 80;
const CONTEXT = 3;
const MAX_LINE_CHARS = 200;
const MAX_TABLE_CELLS = 1_000_000;

interface Line {
  /** Text without its newline. */
  text: string;
  /** The last line of a file that does not end in a newline. */
  noEol: boolean;
}

function splitLines(s: string): Line[] {
  if (s === '') return [];
  const parts = s.split('\n');
  const endsWithNewline = parts[parts.length - 1] === '';
  if (endsWithNewline) parts.pop();
  return parts.map((text, i) => ({ text, noEol: !endsWithNewline && i === parts.length - 1 }));
}

const same = (a: Line, b: Line): boolean => a.text === b.text && a.noEol === b.noEol;

type Op = { k: ' ' | '-' | '+'; line: Line };

function script(a: Line[], b: Line[]): Op[] {
  let head = 0;
  while (head < a.length && head < b.length && same(a[head] as Line, b[head] as Line)) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    same(a[a.length - 1 - tail] as Line, b[b.length - 1 - tail] as Line)
  ) {
    tail++;
  }
  const ops: Op[] = [];
  for (let i = 0; i < head; i++) ops.push({ k: ' ', line: a[i] as Line });

  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  const n = am.length;
  const m = bm.length;
  if (n === 0 || m === 0 || (n + 1) * (m + 1) > MAX_TABLE_CELLS) {
    for (const l of am) ops.push({ k: '-', line: l });
    for (const l of bm) ops.push({ k: '+', line: l });
  } else {
    // lcs[i][j] = length of the LCS of am[i..] and bm[j..]
    const w = m + 1;
    const lcs = new Uint16Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] = same(am[i] as Line, bm[j] as Line)
          ? (lcs[(i + 1) * w + j + 1] as number) + 1
          : Math.max(lcs[(i + 1) * w + j] as number, lcs[i * w + j + 1] as number);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (same(am[i] as Line, bm[j] as Line)) {
        ops.push({ k: ' ', line: am[i] as Line });
        i++;
        j++;
      } else if ((lcs[(i + 1) * w + j] as number) >= (lcs[i * w + j + 1] as number)) {
        ops.push({ k: '-', line: am[i] as Line });
        i++;
      } else {
        ops.push({ k: '+', line: bm[j] as Line });
        j++;
      }
    }
    for (; i < n; i++) ops.push({ k: '-', line: am[i] as Line });
    for (; j < m; j++) ops.push({ k: '+', line: bm[j] as Line });
  }
  for (let i = a.length - tail; i < a.length; i++) ops.push({ k: ' ', line: a[i] as Line });
  return ops;
}

function shownLine(k: string, l: Line): string {
  const t =
    l.text.length > MAX_LINE_CHARS
      ? `${l.text.slice(0, MAX_LINE_CHARS).replace(/[\ud800-\udbff]$/, '')}… [+${l.text.length - MAX_LINE_CHARS} chars]`
      : l.text;
  return `${k}${t}${l.noEol ? '\n\\ No newline at end of file' : ''}`;
}

export function makeDiff(
  before: string,
  after: string,
  path: string,
  maxLines: number = DIFF_DEFAULT_MAX_LINES,
): string {
  if (before === after) return '';
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length > DIFF_MAX_FILE_LINES || b.length > DIFF_MAX_FILE_LINES) {
    return `${path}: ${a.length} lines → ${b.length} lines (too large to show a diff)`;
  }
  const ops = script(a, b);

  // hunks: runs of changes with CONTEXT unchanged lines around them (runs closer than 2 x CONTEXT merge)
  const out: string[] = [`--- a/${path}`, `+++ b/${path}`];
  let i = 0;
  let aLine = 1; // 1-based line number in `a` / `b` of ops[i]
  let bLine = 1;
  const advance = (op: Op): void => {
    if (op.k !== '+') aLine++;
    if (op.k !== '-') bLine++;
  };
  while (i < ops.length) {
    if ((ops[i] as Op).k === ' ') {
      advance(ops[i] as Op);
      i++;
      continue;
    }
    // a change starts at i: back up over up to CONTEXT lines of context
    let start = i;
    let back = 0;
    while (start > 0 && back < CONTEXT && (ops[start - 1] as Op).k === ' ') {
      start--;
      back++;
    }
    const hunkA = aLine - back;
    const hunkB = bLine - back;
    // extend until CONTEXT x 2 + 1 unchanged lines in a row (or the end)
    let end = i;
    let quiet = 0;
    let lastChange = i;
    while (end < ops.length) {
      if ((ops[end] as Op).k === ' ') {
        quiet++;
        if (quiet > CONTEXT * 2) break;
      } else {
        quiet = 0;
        lastChange = end;
      }
      end++;
    }
    const stop = Math.min(ops.length, lastChange + 1 + CONTEXT);
    let na = 0;
    let nb = 0;
    const body: string[] = [];
    for (let p = start; p < stop; p++) {
      const op = ops[p] as Op;
      body.push(shownLine(op.k, op.line));
      if (op.k !== '+') na++;
      if (op.k !== '-') nb++;
    }
    out.push(`@@ -${na === 0 ? hunkA - 1 : hunkA},${na} +${nb === 0 ? hunkB - 1 : hunkB},${nb} @@`);
    // a "\ No newline" marker is a continuation of the line before it: keep it with that line
    out.push(...body.join('\n').split('\n'));
    // move the cursor to `stop`
    for (let p = i; p < stop; p++) advance(ops[p] as Op);
    i = stop;
  }

  const cap = Math.max(1, Math.floor(maxLines));
  if (out.length <= cap) return out.join('\n');
  return [...out.slice(0, cap), `… (${out.length - cap} more lines)`].join('\n');
}
