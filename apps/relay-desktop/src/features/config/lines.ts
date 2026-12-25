// SPDX-License-Identifier: Apache-2.0

/** Lines of a text without the final newline's empty line. CRLF counts as one break. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** A region where `a` and `b` differ: a[aStart,aEnd) became b[bStart,bEnd). */
export interface Hunk {
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

/** Above this many cells the middle is not compared line by line: it becomes one hunk. */
const MAX_CELLS = 4_000_000;

/** Line hunks between two texts: shared head and tail trimmed, longest common subsequence between. */
export function hunks(a: readonly string[], b: readonly string[]): Hunk[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (n === 0 && m === 0) return [];
  const whole = (): Hunk[] => [{ aStart: head, aEnd: head + n, bStart: head, bEnd: head + m }];
  if (n === 0 || m === 0 || (n + 1) * (m + 1) > MAX_CELLS) return whole();

  // lcs[i][j]: length of the common subsequence of a[head+i..] and b[head+j..].
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] =
        a[head + i] === b[head + j]
          ? (lcs[(i + 1) * w + j + 1] as number) + 1
          : Math.max(lcs[(i + 1) * w + j] as number, lcs[i * w + j + 1] as number);
    }
  }
  const out: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: Hunk | null = null;
  const close = () => {
    if (open) out.push(open);
    open = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[head + i] === b[head + j]) {
      close();
      i++;
      j++;
    } else {
      open ??= { aStart: head + i, aEnd: head + i, bStart: head + j, bEnd: head + j };
      const down = i < n ? (lcs[(i + 1) * w + j] as number) : -1;
      const right = j < m ? (lcs[i * w + j + 1] as number) : -1;
      if (i < n && (j >= m || down >= right)) {
        i++;
        open.aEnd = head + i;
      } else {
        j++;
        open.bEnd = head + j;
      }
    }
  }
  close();
  return out;
}

export interface DiffRow {
  kind: 'same' | 'theirs' | 'mine';
  text: string;
  /** 1-based line number on the server's side / on the user's side. */
  theirsLine?: number;
  mineLine?: number;
}

/** A unified listing of two texts: lines only the server has, lines only the user has, and the lines both share. */
export function diffRows(theirs: readonly string[], mine: readonly string[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let t = 0;
  let m = 0;
  for (const h of hunks(theirs, mine)) {
    while (t < h.aStart) {
      rows.push({ kind: 'same', text: theirs[t] as string, theirsLine: t + 1, mineLine: m + 1 });
      t++;
      m++;
    }
    for (; t < h.aEnd; t++)
      rows.push({ kind: 'theirs', text: theirs[t] as string, theirsLine: t + 1 });
    for (; m < h.bEnd; m++) rows.push({ kind: 'mine', text: mine[m] as string, mineLine: m + 1 });
  }
  while (t < theirs.length) {
    rows.push({ kind: 'same', text: theirs[t] as string, theirsLine: t + 1, mineLine: m + 1 });
    t++;
    m++;
  }
  return rows;
}

const sameLines = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((l, i) => l === b[i]);

/**
 * Three-way merge by lines: `mine` and `theirs` both started from `base`.
 * Regions only one side changed are taken from that side; regions both
 * changed are a conflict unless they changed to the same thing.
 */
/** Joins lines with the line ending of `like` (CRLF files stay CRLF), optionally ending with one. */
export function joinLike(lines: readonly string[], like: string, trailing: boolean): string {
  const eol = like.includes('\r\n') ? '\r\n' : '\n';
  return lines.join(eol) + (trailing ? eol : '');
}

export function merge3(
  base: readonly string[],
  mine: readonly string[],
  theirs: readonly string[],
): { ok: true; lines: string[] } | { ok: false } {
  if (sameLines(mine, base) || sameLines(mine, theirs)) return { ok: true, lines: [...theirs] };
  if (sameLines(theirs, base)) return { ok: true, lines: [...mine] };
  type Edit = { aStart: number; aEnd: number; lines: string[]; side: 'mine' | 'theirs' };
  const edits: Edit[] = [
    ...hunks(base, mine).map((h) => ({
      aStart: h.aStart,
      aEnd: h.aEnd,
      lines: mine.slice(h.bStart, h.bEnd) as string[],
      side: 'mine' as const,
    })),
    ...hunks(base, theirs).map((h) => ({
      aStart: h.aStart,
      aEnd: h.aEnd,
      lines: theirs.slice(h.bStart, h.bEnd) as string[],
      side: 'theirs' as const,
    })),
  ].sort((x, y) => x.aStart - y.aStart || x.aEnd - y.aEnd);

  const out: string[] = [];
  let at = 0;
  let prev: Edit | null = null;
  for (const e of edits) {
    if (prev && e.aStart < prev.aEnd) {
      // Overlap with the previous edit: only fine when the two did the same thing.
      if (
        prev.side !== e.side &&
        prev.aStart === e.aStart &&
        prev.aEnd === e.aEnd &&
        sameLines(prev.lines, e.lines)
      ) {
        continue;
      }
      return { ok: false };
    }
    if (
      prev &&
      prev.side !== e.side &&
      prev.aStart === prev.aEnd &&
      e.aStart === e.aEnd &&
      e.aStart === prev.aStart &&
      sameLines(prev.lines, e.lines)
    ) {
      // Both sides inserted the very same lines at the very same place: once is enough.
      continue;
    }
    if (
      prev &&
      prev.side !== e.side &&
      e.aStart === prev.aEnd &&
      (e.aEnd === e.aStart || prev.aEnd === prev.aStart)
    ) {
      // An insertion right where the other side's change ends touches it: not safe to guess an order.
      if (prev.aEnd !== prev.aStart || e.aEnd !== e.aStart) return { ok: false };
    }
    for (; at < e.aStart; at++) out.push(base[at] as string);
    out.push(...e.lines);
    at = Math.max(at, e.aEnd);
    prev = e;
  }
  for (; at < base.length; at++) out.push(base[at] as string);
  return { ok: true, lines: out };
}
