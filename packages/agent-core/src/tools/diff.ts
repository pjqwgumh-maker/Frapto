// SPDX-License-Identifier: Apache-2.0
//
// A unified diff (three lines of context) for the approval screen. It is a PREVIEW for a person: bounded in size
// and in time whatever the files look like, it never throws on odd text, and it never hides an addition without
// saying so.
//
//   * identical text           -> "" (callers say "no change" themselves)
//   * the common head and tail are cut off; what is left is compared by
//       1. a line-based LCS while its table stays under a million cells (exact and minimal),
//       2. else Myers' O(ND) algorithm with a budget (also minimal; fails only when the files differ almost
//          everywhere),
//       3. else "all removed, all added" (valid, not minimal).
//     No size limit gives up with a one-line message: a file of 3,000 lines gets a diff like a file of 30.
//   * `maxLines` (default 80) bounds the output. When a hunk does not fit, the room is shared between its removed
//     and its added lines (so the added text is visible first), and the last line says how much was left out:
//     "… (K more lines; N changed lines in H hunks not shown)". `DiffPreview.complete` is false then.
//   * a line is shown with at most 200 characters ("… [+N chars]"): a minified file must not become a
//     200,000-character approval screen. Such cut lines are counted (`cutLines`) and also make the preview
//     incomplete. Hidden characters are NOT handled here (the loop shows them escaped and counts them); the write
//     tools count them over the whole new text themselves.
//   * a final line without a newline is a different line from the same text with one, and is marked
//     "\ No newline at end of file" as `diff` does.
//
// `editDiffPreview` builds the diff of an edit from the POSITIONS of the replacements (the lines they touch plus
// context), without comparing the two texts: the changed lines of an edit are known, so they are always shown,
// however large the file is or how repetitive its lines are.

export const DIFF_DEFAULT_MAX_LINES = 80;
const CONTEXT = 3;
const MAX_LINE_CHARS = 200;
const MAX_TABLE_CELLS = 1_000_000;
/** Myers: edit distance and work (diagonal steps) it may spend before the all-removed/all-added fallback. */
const MYERS_MAX_D = 1000;
const MYERS_MAX_WORK = 30_000_000;

export interface DiffPreview {
  /** The diff, `""` for identical texts. */
  text: string;
  /** Every added and removed line is in `text`, in full (nothing cut at the line bound or at 200 characters). */
  complete: boolean;
  /** Added or removed lines that are not in `text`. */
  hiddenChanged: number;
  /** Hunks with at least one changed line that is not in `text`. */
  hiddenHunks: number;
  /** Shown changed lines that were cut at 200 characters. */
  cutLines: number;
}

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

/** 1-based line numbers of the first op of the hunk in the old and the new text. */
interface Hunk {
  a: number;
  b: number;
  ops: Op[];
}

// ------------------------------------------------------------------------------------------ comparing

/** Myers' greedy algorithm. Returns the script ('=' keep, '-' delete from a, '+' insert from b) or undefined. */
function myers(a: Int32Array, b: Int32Array): Array<'=' | '-' | '+'> | undefined {
  const n = a.length;
  const m = b.length;
  const maxD = Math.min(n + m, MYERS_MAX_D);
  const off = maxD + 1;
  const v = new Int32Array(2 * off + 3);
  const trace: Int32Array[] = [];
  let work = 0;
  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v[off + k - 1] as number) < (v[off + k + 1] as number))) {
        x = v[off + k + 1] as number;
      } else {
        x = (v[off + k - 1] as number) + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
        work++;
      }
      v[off + k] = x;
      work++;
      if (x >= n && y >= m) return backtrack(trace, n, m, off);
    }
    if (work > MYERS_MAX_WORK) return undefined;
  }
  return undefined;
}

function backtrack(trace: Int32Array[], n: number, m: number, off: number): Array<'=' | '-' | '+'> {
  const script: Array<'=' | '-' | '+'> = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d] as Int32Array;
    const k = x - y;
    const down = k === -d || (k !== d && (v[off + k - 1] as number) < (v[off + k + 1] as number));
    const prevK = down ? k + 1 : k - 1;
    const prevX = v[off + prevK] as number;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      script.push('=');
      x--;
      y--;
    }
    if (d > 0) script.push(x === prevX ? '+' : '-');
    x = prevX;
    y = prevY;
  }
  return script.reverse();
}

/** The ops that turn `am` into `bm` (both non-empty, without a common head or tail). */
function middleOps(am: Line[], bm: Line[]): Op[] {
  const n = am.length;
  const m = bm.length;
  const ops: Op[] = [];
  const allReplaced = (): Op[] => [
    ...am.map((line): Op => ({ k: '-', line })),
    ...bm.map((line): Op => ({ k: '+', line })),
  ];
  if (n === 0 || m === 0) return allReplaced();
  if ((n + 1) * (m + 1) <= MAX_TABLE_CELLS) {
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
    return ops;
  }
  // too big for the table: Myers on integer ids
  const ids = new Map<string, number>();
  const idOf = (l: Line): number => {
    const key = l.noEol ? `${l.text}\0` : l.text;
    let id = ids.get(key);
    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    }
    return id;
  };
  const script = myers(Int32Array.from(am, idOf), Int32Array.from(bm, idOf));
  if (script === undefined) return allReplaced();
  let i = 0;
  let j = 0;
  for (const s of script) {
    if (s === '=') {
      ops.push({ k: ' ', line: am[i] as Line });
      i++;
      j++;
    } else if (s === '-') {
      ops.push({ k: '-', line: am[i] as Line });
      i++;
    } else {
      ops.push({ k: '+', line: bm[j] as Line });
      j++;
    }
  }
  return ops;
}

// ------------------------------------------------------------------------------------------ hunks

/** Group ops (starting at 0-based line `aBase` / `bBase`) into hunks of changes with `CONTEXT` lines around them. */
function hunksOf(ops: Op[], aBase: number, bBase: number): Hunk[] {
  const hunks: Hunk[] = [];
  let i = 0;
  let aLine = aBase + 1; // 1-based line number in `a` / `b` of ops[i]
  let bLine = bBase + 1;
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
    hunks.push({ a: hunkA, b: hunkB, ops: ops.slice(start, stop) });
    for (let p = i; p < stop; p++) advance(ops[p] as Op);
    i = stop;
  }
  return hunks;
}

// ------------------------------------------------------------------------------------------ rendering

const isCut = (l: Line): boolean => l.text.length > MAX_LINE_CHARS;

function opLines(op: Op): string[] {
  const t = isCut(op.line)
    ? `${op.line.text.slice(0, MAX_LINE_CHARS).replace(/[\ud800-\udbff]$/, '')}… [+${op.line.text.length - MAX_LINE_CHARS} chars]`
    : op.line.text;
  return op.line.noEol ? [`${op.k}${t}`, '\\ No newline at end of file'] : [`${op.k}${t}`];
}

const cost = (op: Op): number => (op.line.noEol ? 2 : 1);
const changedOf = (ops: readonly Op[]): number => ops.filter((o) => o.k !== ' ').length;

function headerOf(h: Hunk): string {
  let na = 0;
  let nb = 0;
  for (const op of h.ops) {
    if (op.k !== '+') na++;
    if (op.k !== '-') nb++;
  }
  return `@@ -${na === 0 ? h.a - 1 : h.a},${na} +${nb === 0 ? h.b - 1 : h.b},${nb} @@`;
}

/**
 * Which ops of a hunk to show in `room` lines: in order, but a block of changes that does not fit gives half of
 * what is left to its removed lines and half to its added lines (a cut never shows only one side).
 */
function select(ops: readonly Op[], room: number): boolean[] {
  const keep = ops.map(() => false);
  let rem = room;
  let i = 0;
  while (i < ops.length && rem > 0) {
    const op = ops[i] as Op;
    if (op.k === ' ') {
      if (cost(op) > rem) break;
      keep[i] = true;
      rem -= cost(op);
      i++;
      continue;
    }
    let e = i;
    let blockCost = 0;
    while (e < ops.length && (ops[e] as Op).k !== ' ') {
      blockCost += cost(ops[e] as Op);
      e++;
    }
    if (blockCost <= rem) {
      for (let p = i; p < e; p++) keep[p] = true;
      rem -= blockCost;
      i = e;
      continue;
    }
    const minus: number[] = [];
    const plus: number[] = [];
    for (let p = i; p < e; p++) ((ops[p] as Op).k === '-' ? minus : plus).push(p);
    let takeMinus = Math.min(minus.length, Math.ceil(rem / 2));
    const takePlus = Math.min(plus.length, rem - takeMinus);
    takeMinus = Math.min(minus.length, rem - takePlus);
    for (const p of minus.slice(0, takeMinus)) keep[p] = true;
    for (const p of plus.slice(0, takePlus)) keep[p] = true;
    break;
  }
  return keep;
}

interface Rest {
  hunks: number;
  changed: number;
  lines: number;
}

function render(hunks: Hunk[], path: string, maxLines: number, rest: Rest): DiffPreview {
  const cap = Math.max(1, Math.floor(maxLines));
  const out: string[] = [`--- a/${path}`, `+++ b/${path}`];
  let hiddenChanged = rest.changed;
  let hiddenHunks = rest.hunks;
  let hiddenLines = rest.lines;
  let cutLines = 0;
  let full = false;
  for (const h of hunks) {
    const total = 1 + h.ops.reduce((n, op) => n + cost(op), 0);
    const changed = changedOf(h.ops);
    const room = cap - out.length - 1;
    if (!full && out.length + total <= cap) {
      out.push(headerOf(h));
      for (const op of h.ops) {
        out.push(...opLines(op));
        if (op.k !== ' ' && isCut(op.line)) cutLines++;
      }
      continue;
    }
    full = true;
    if (room < 1) {
      hiddenHunks++;
      hiddenChanged += changed;
      hiddenLines += total;
      continue;
    }
    const keep = select(h.ops, room);
    out.push(headerOf(h));
    let shownBody = 0;
    let notShownChanged = 0;
    h.ops.forEach((op, i) => {
      if (keep[i] === true) {
        const ls = opLines(op);
        out.push(...ls);
        shownBody += ls.length;
        if (op.k !== ' ' && isCut(op.line)) cutLines++;
      } else if (op.k !== ' ') {
        notShownChanged++;
      }
    });
    hiddenLines += total - 1 - shownBody;
    hiddenChanged += notShownChanged;
    if (notShownChanged > 0) hiddenHunks++;
  }
  if (hiddenLines > 0 || hiddenChanged > 0) {
    out.push(
      hiddenChanged > 0
        ? `… (${hiddenLines} more lines; ${hiddenChanged} changed lines in ${hiddenHunks} ${hiddenHunks === 1 ? 'hunk' : 'hunks'} not shown)`
        : `… (${hiddenLines} more lines)`,
    );
  }
  return {
    text: out.join('\n'),
    complete: hiddenChanged === 0 && cutLines === 0,
    hiddenChanged,
    hiddenHunks,
    cutLines,
  };
}

const EMPTY: DiffPreview = {
  text: '',
  complete: true,
  hiddenChanged: 0,
  hiddenHunks: 0,
  cutLines: 0,
};

// ------------------------------------------------------------------------------------------ the two entry points

/** The diff of two texts, with what it could not show. */
export function diffPreview(
  before: string,
  after: string,
  path: string,
  maxLines: number = DIFF_DEFAULT_MAX_LINES,
): DiffPreview {
  if (before === after) return EMPTY;
  const a = splitLines(before);
  const b = splitLines(after);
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
  const ctxBefore = Math.min(CONTEXT, head);
  const ctxAfter = Math.min(CONTEXT, tail);
  const ops: Op[] = [];
  for (let i = head - ctxBefore; i < head; i++) ops.push({ k: ' ', line: a[i] as Line });
  ops.push(...middleOps(a.slice(head, a.length - tail), b.slice(head, b.length - tail)));
  for (let i = a.length - tail; i < a.length - tail + ctxAfter; i++) {
    ops.push({ k: ' ', line: a[i] as Line });
  }
  return render(hunksOf(ops, head - ctxBefore, head - ctxBefore), path, maxLines, {
    hunks: 0,
    changed: 0,
    lines: 0,
  });
}

/** `diffPreview(...).text`: the diff as a string. */
export function makeDiff(
  before: string,
  after: string,
  path: string,
  maxLines: number = DIFF_DEFAULT_MAX_LINES,
): string {
  return diffPreview(before, after, path, maxLines).text;
}

/**
 * The diff of an edit: `matches` are the (ascending, non-overlapping) offsets in `work` where `oldLength`
 * characters were replaced by `newText`. Built from those positions: every replacement is shown as the whole
 * lines it touches (before and after) plus context, whatever the size of the file.
 */
export function editDiffPreview(
  work: string,
  matches: readonly number[],
  oldLength: number,
  newText: string,
  path: string,
  maxLines: number = DIFF_DEFAULT_MAX_LINES,
): DiffPreview {
  if (matches.length === 0) return EMPTY;
  const endsNl = work.endsWith('\n');
  const starts: number[] = [];
  if (work.length > 0) {
    starts.push(0);
    for (
      let i = work.indexOf('\n');
      i !== -1 && i + 1 < work.length;
      i = work.indexOf('\n', i + 1)
    ) {
      starts.push(i + 1);
    }
  }
  const L = starts.length;
  const lineAt = (offset: number): number => {
    let lo = 0;
    let hi = L - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const lineOp = (k: ' ' | '-', i: number): Op => ({
    k,
    line: {
      text: work.slice(
        starts[i] as number,
        i + 1 < L ? (starts[i + 1] as number) - 1 : endsNl ? work.length - 1 : work.length,
      ),
      noEol: i === L - 1 && !endsNl,
    },
  });
  const afterNewline = (from: number): number => {
    const i = work.indexOf('\n', from);
    return i === -1 ? work.length : i + 1;
  };

  const cap = Math.max(1, Math.floor(maxLines));
  const hunks: Hunk[] = [];
  const rest: Rest = { hunks: 0, changed: 0, lines: 0 };
  let delta = 0; // lines added minus lines removed by the groups before the current one

  interface Open {
    a0: number; // 0-based line of ops[0]
    delta0: number;
    ops: Op[];
    end: number; // 0-based line after the last changed line
  }
  let cur: Open | undefined;
  const close = (): void => {
    if (cur === undefined) return;
    const after = Math.min(CONTEXT, L - cur.end);
    for (let i = 0; i < after; i++) cur.ops.push(lineOp(' ', cur.end + i));
    const h: Hunk = { a: cur.a0 + 1, b: cur.a0 + 1 + cur.delta0, ops: cur.ops };
    if (hunks.length < cap) {
      hunks.push(h);
    } else {
      rest.hunks++;
      rest.changed += changedOf(h.ops);
      rest.lines += 1 + h.ops.length;
    }
    cur = undefined;
  };

  let mi = 0;
  while (mi < matches.length) {
    const m1 = matches[mi] as number;
    const S = starts[lineAt(m1)] as number;
    let last = mi;
    // the end of the region: after the newline of the line the last match ends in
    const endOf = (lastMatch: number): number => {
      const e = (matches[lastMatch] as number) + oldLength;
      return e > 0 && work.charCodeAt(e - 1) === 10 ? e : afterNewline(e);
    };
    const built = (E: number): string => {
      const parts: string[] = [];
      let at = S;
      for (let p = mi; p <= last; p++) {
        const m = matches[p] as number;
        parts.push(work.slice(at, m), newText);
        at = m + oldLength;
      }
      parts.push(work.slice(at, E));
      return parts.join('');
    };
    let E = endOf(last);
    let addedText = '';
    for (;;) {
      while (last + 1 < matches.length && (matches[last + 1] as number) < E) {
        last++;
        // (only a match that reaches past the region can move its end: no rescan of a long line per match)
        if ((matches[last] as number) + oldLength > E) E = Math.max(E, endOf(last));
      }
      addedText = built(E);
      if (addedText === '' || addedText.endsWith('\n') || E >= work.length) break;
      E = afterNewline(E); // the text would run into the next line: that line is part of the change
    }
    const sLine = lineAt(S);
    const eLine = E >= work.length ? L : lineAt(E);
    const removed: Op[] = [];
    for (let i = sLine; i < eLine; i++) removed.push(lineOp('-', i));
    const added: Op[] = splitLines(addedText).map((line): Op => ({ k: '+', line }));

    if (cur !== undefined && sLine - cur.end > CONTEXT * 2) close();
    if (cur === undefined) {
      const before = Math.min(CONTEXT, sLine);
      cur = { a0: sLine - before, delta0: delta, ops: [], end: sLine };
      for (let i = sLine - before; i < sLine; i++) cur.ops.push(lineOp(' ', i));
    } else {
      for (let i = cur.end; i < sLine; i++) cur.ops.push(lineOp(' ', i));
    }
    cur.ops.push(...removed, ...added);
    cur.end = eLine;
    delta += added.length - removed.length;
    mi = last + 1;
  }
  close();
  return render(hunks, path, maxLines, rest);
}
