// SPDX-License-Identifier: Apache-2.0
//
// A diff as plain lines for a person to read (Phase 4b T17). The diff belongs to the AI (a proposed change, or the text of an
// approval request); it is drawn as text and never as anything else, and reading it must never throw, never run long and never
// produce more than a fixed amount of output, whatever the text is. So:
//
//  - nothing here throws: a value that is not a string is an empty diff, a header it cannot read is a note;
//  - the work is bounded: at most MAX_DIFF_INPUT_CHARS characters are read (the protocol's own cap on a diff), at most
//    MAX_KEPT_LINES lines are kept, a line shows at most MAX_DIFF_LINE_CHARS characters, at most MAX_DIFF_FILES files are
//    listed. What is left out is COUNTED, and `incomplete` says so: a cut diff is never drawn as if it were the whole one;
//  - hidden, reversing and control characters (and ESC, so no terminal sequence) become visible marks like `⟦U+202E⟧` before
//    anything reaches the page. A mark the author typed by hand is itself marked, so no text can pass for one of ours. Text the
//    server already escaped (`\u{202E}`) holds no such character and is left as it is: nothing is processed twice;
//  - a hunk header's counts are advice. They tell a removed line that starts with "-- " from a file header, but a count that is
//    wrong, huge or missing never stops anything: lines still show as what they look like and `countsOff` says so;
//  - a line that cannot be placed is a note (`meta`), never an addition or a removal;
//  - each file header is read for the path; the path is checked against the folder the person chose (`placeOf`), and a path that
//    leaves it, climbs with `..` or hides something is FLAGGED, never hidden or corrected.
import type { ApprovalRequest } from '@frapto/app-server-client';
import { MAX_ACTION_DIFF_CHARS } from '@frapto/app-server-protocol';
import type { PatchLine } from '../ui/Patch';
import { HIDDEN_CHAR } from './hidden';

/** Lines shown before "show the rest" (plan D13). */
export const DIFF_FIRST_LINES = 80;
/** Characters of a diff that are read: the protocol's own cap on a diff. */
export const MAX_DIFF_INPUT_CHARS: number = MAX_ACTION_DIFF_CHARS;
/** A diff this long is not read at all ("too large"): an honest server never sends it. */
export const TOO_LARGE_CHARS = MAX_DIFF_INPUT_CHARS * 4;
/** Lines kept in memory (and shown when the person asks for all of them). */
export const MAX_KEPT_LINES = 5000;
/** Characters of one line that are shown. */
export const MAX_DIFF_LINE_CHARS = 1000;
/** Files listed for one diff. */
export const MAX_DIFF_FILES = 50;
/** Characters of a path that are read and shown. */
export const MAX_PATH_CHARS = 1000;

// ---------- visible marks ----------

export interface MarkedText {
  text: string;
  /** Characters turned into marks. */
  hidden: number;
  /** The text was cut at the cap (a `…` ends it). */
  cut: boolean;
  /** Characters of the input that were not looked at after the cut. */
  dropped: number;
}

const hex = (cp: number): string => cp.toString(16).toUpperCase().padStart(4, '0');

/**
 * The text with every hidden, reversing or control character replaced by a visible mark (`⟦U+202E⟧`), cut to `cap` characters
 * (never inside a surrogate pair or a mark). The brackets themselves are marked too, so a typed lookalike cannot pass for a mark.
 * Total: anything that is not a string is the empty text.
 */
export function markHidden(text: string, cap: number): MarkedText {
  if (typeof text !== 'string') return { text: '', hidden: 0, cut: false, dropped: 0 };
  if (!Number.isInteger(cap) || cap < 1)
    return { text: text === '' ? '' : '…', hidden: 0, cut: text !== '', dropped: text.length };
  let out = '';
  let hidden = 0;
  let used = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    let piece = ch;
    let isHidden = false;
    if (cp === 0x27e6 || cp === 0x27e7) piece = `⟦U+${hex(cp)}⟧`;
    else if (HIDDEN_CHAR.test(ch)) {
      piece = `⟦U+${hex(cp)}⟧`;
      isHidden = true;
    }
    if (out.length + piece.length > cap)
      return { text: out + '…', hidden, cut: true, dropped: text.length - used };
    out += piece;
    used += ch.length;
    if (isHidden) hidden++;
  }
  return { text: out, hidden, cut: false, dropped: 0 };
}

// ---------- where a path points ----------

export type PathPlace = 'inside' | 'outside' | 'traversal' | 'unsafe' | 'unknown';
const PLACE_RANK: Readonly<Record<PathPlace, number>> = {
  inside: 0,
  unknown: 1,
  outside: 2,
  traversal: 3,
  unsafe: 4,
};

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:/;
const DRIVE = /^[A-Za-z]:(\/|$)/;
const DOTS = /^\.\.[ .]*$/;

/**
 * Where a path from a diff header points, against the folder the person chose (an absolute path, or nothing when it is not
 * known here). Checked by the text alone: a link on the disk is not followed, and the tool's own guard is the real one. It is
 * a flag for the person, never a permission.
 *  - `unsafe`: empty, a hidden or control character, or a scheme (`file:`), or too long to read;
 *  - `traversal`: a `..` segment anywhere (also as `%2e%2e`), even when it lands back inside;
 *  - `outside`: absolute and not under the folder, or `~`;
 *  - `unknown`: absolute, and the folder is not known;
 *  - `inside`: the rest.
 */
export function placeOf(path: string, workspace: string | undefined): PathPlace {
  if (typeof path !== 'string' || path === '' || path.length > 4096) return 'unsafe';
  if (HIDDEN_CHAR.test(path) || SCHEME.test(path)) return 'unsafe';
  const p = path.replace(/\\/g, '/');
  const segments = p.split('/');
  for (const s of segments) if (DOTS.test(s) || s.toLowerCase() === '%2e%2e') return 'traversal';
  if (p === '~' || p.startsWith('~/')) return 'outside';
  const absolute = p.startsWith('/') || DRIVE.test(p);
  if (!absolute) return 'inside';
  if (typeof workspace !== 'string' || workspace === '') return 'unknown';
  const windows = DRIVE.test(p) || DRIVE.test(workspace.replace(/\\/g, '/'));
  const norm = (s: string) => {
    const t = s.replace(/\\/g, '/').replace(/\/+$/, '');
    return windows ? t.toLowerCase() : t;
  };
  const a = norm(p);
  const w = norm(workspace);
  return a === w || a.startsWith(w + '/') ? 'inside' : 'outside';
}

// ---------- the parse ----------

export type DiffState = 'empty' | 'text' | 'binary' | 'too_large';
export type FileChange =
  'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'mode' | 'binary';

export interface DiffFile {
  /** The path as shown (marks for hidden characters, cut at MAX_PATH_CHARS). */
  path: string;
  /** For a rename or a copy, the old path as shown. */
  oldPath?: string;
  change: FileChange;
  added: number;
  removed: number;
  /** The worst of where the paths point. */
  place: PathPlace;
}

export interface ParsedDiff {
  state: DiffState;
  /** The lines kept (at most MAX_KEPT_LINES), each one cleaned and capped. */
  lines: PatchLine[];
  files: DiffFile[];
  /** Lines read (after the limit on characters). */
  total: number;
  added: number;
  removed: number;
  /** Characters turned into marks, over the kept lines and the paths. */
  hidden: number;
  /** Lines cut at MAX_DIFF_LINE_CHARS. */
  cutLines: number;
  /** Characters of the diff as it came. */
  inputChars: number;
  /** Characters past MAX_DIFF_INPUT_CHARS were not read. */
  inputCut: boolean;
  /** Lines read but not kept (past MAX_KEPT_LINES). */
  linesDropped: number;
  filesDropped: number;
  /** The diff's own last line says that it left lines out. */
  serverCut: boolean;
  /** A hunk header's counts did not match its lines (or could not be read). */
  countsOff: boolean;
  /** The whole change is NOT on the screen: the approval must not read as a complete preview. */
  incomplete: boolean;
}

interface Acc {
  path: string;
  oldPath: string | undefined;
  change: FileChange;
  added: number;
  removed: number;
  git: boolean;
  paired: boolean;
}

const HUNK = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@/;
const SERVER_CUT = /^… \(\d+ more lines?\b/;
const EXTENDED = [
  'index ',
  'old mode ',
  'new mode ',
  'new file mode ',
  'deleted file mode ',
  'similarity index ',
  'dissimilarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
  'Binary files ',
  'GIT binary patch',
];

const empty = (state: DiffState, inputChars: number): ParsedDiff => ({
  state,
  lines: [],
  files: [],
  total: 0,
  added: 0,
  removed: 0,
  hidden: 0,
  cutLines: 0,
  inputChars,
  inputCut: false,
  linesDropped: 0,
  filesDropped: 0,
  serverCut: false,
  countsOff: false,
  incomplete: state === 'too_large' || state === 'binary',
});

/** The path of a `---` / `+++` header: without the timestamp after a tab, without quotes; null for /dev/null. */
function headerPath(rest: string): string | null {
  let s = rest;
  const tab = s.indexOf('\t');
  if (tab >= 0) s = s.slice(0, tab);
  s = s.trimEnd();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  return s === '/dev/null' ? null : s.slice(0, MAX_PATH_CHARS);
}

const rawPath = (s: string): string => s.slice(0, MAX_PATH_CHARS);

/** Reads a unified diff (plain or git). Total and bounded; see the top of the file. */
export function parseDiff(diff: string, opts: { workspace?: string | undefined } = {}): ParsedDiff {
  if (typeof diff !== 'string') return empty('empty', 0);
  const inputChars = diff.length;
  if (inputChars > TOO_LARGE_CHARS) return empty('too_large', inputChars);
  let text = diff;
  let inputCut = false;
  if (text.length > MAX_DIFF_INPUT_CHARS) {
    text = text.slice(0, MAX_DIFF_INPUT_CHARS);
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    inputCut = true;
  }
  if (text.trim() === '') return empty('empty', inputChars);

  // Mostly control characters: data, not a diff. Said once, not drawn as a wall of marks.
  const sample = text.slice(0, 4000);
  if (sample.length >= 32) {
    let odd = 0;
    for (let i = 0; i < sample.length; i++) {
      const c = sample.charCodeAt(i);
      if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127 || c === 0xfffd) odd++;
    }
    if (odd / sample.length > 0.2) return { ...empty('binary', inputChars), inputCut };
  }

  const all = text.split(/\r\n|\r|\n/);
  if (all[all.length - 1] === '') all.pop();

  const lines: PatchLine[] = [];
  const accs: Acc[] = [];
  let cur: Acc | undefined;
  let total = 0;
  let added = 0;
  let removed = 0;
  let hidden = 0;
  let cutLines = 0;
  let linesDropped = 0;
  let filesDropped = 0;
  let serverCut = false;
  let countsOff = false;
  let oldLeft = 0;
  let newLeft = 0;
  let skipBinary = false;
  let droppedGit = false;

  const push = (kind: PatchLine['kind'], raw: string): void => {
    total++;
    if (lines.length >= MAX_KEPT_LINES) {
      linesDropped++;
      return;
    }
    const m = markHidden(raw, MAX_DIFF_LINE_CHARS);
    lines.push({ kind, text: m.text });
    hidden += m.hidden;
    if (m.cut) cutLines++;
  };
  const startFile = (path: string, oldPath: string | undefined, git: boolean): void => {
    droppedGit = false;
    if (accs.length >= MAX_DIFF_FILES) {
      filesDropped++;
      cur = undefined;
      droppedGit = git;
      return;
    }
    cur = { path, oldPath, change: 'modified', added: 0, removed: 0, git, paired: false };
    accs.push(cur);
  };
  const endHunk = (): void => {
    if (oldLeft > 0 || newLeft > 0) countsOff = true;
    oldLeft = 0;
    newLeft = 0;
  };

  for (let i = 0; i < all.length; i++) {
    const raw = all[i] as string;
    if (skipBinary) {
      if (raw.startsWith('diff ')) skipBinary = false;
      else continue;
    }
    const c = raw.charCodeAt(0); // NaN for an empty line
    const isAdd = c === 43;
    const isDel = c === 45;

    // 1. a line of an open hunk, as its counts say
    if (oldLeft > 0 || newLeft > 0) {
      if (isAdd && newLeft > 0) {
        newLeft--;
        added++;
        if (cur) cur.added++;
        push('add', raw.slice(1));
        continue;
      }
      if (isDel && oldLeft > 0) {
        oldLeft--;
        removed++;
        if (cur) cur.removed++;
        push('del', raw.slice(1));
        continue;
      }
      if ((c === 32 || raw === '') && oldLeft > 0 && newLeft > 0) {
        oldLeft--;
        newLeft--;
        push('ctx', raw.slice(1));
        continue;
      }
      if (c === 92) {
        push('meta', raw);
        continue;
      }
      // a line that no hunk has: the counts promised more
      if (!isAdd && !isDel && c !== 32 && raw !== '') endHunk();
    }

    // 2. structure
    if (raw.startsWith('@@')) {
      endHunk();
      const m = HUNK.exec(raw);
      if (m) {
        oldLeft = m[2] === undefined ? 1 : Number(m[2]);
        newLeft = m[4] === undefined ? 1 : Number(m[4]);
        if (cur && cur.change === 'mode') cur.change = 'modified';
      } else countsOff = true;
      push('meta', raw);
      continue;
    }
    if (raw.startsWith('diff ')) {
      endHunk();
      push('meta', raw);
      let path = '';
      let old: string | undefined;
      const g = /^diff --git a\/(.*) b\/(.*)$/.exec(raw.slice(0, 2 * MAX_PATH_CHARS + 20));
      if (g) {
        path = rawPath(g[2] as string);
        old = rawPath(g[1] as string);
        if (old === path) old = undefined;
      } else path = rawPath(raw.slice(5));
      startFile(path, old, true);
      if (cur && old !== undefined) cur.oldPath = old;
      continue;
    }
    if (isDel && raw.startsWith('--- ') && (all[i + 1] ?? '').startsWith('+++ ')) {
      endHunk();
      const o = headerPath(raw.slice(4));
      const n = headerPath((all[i + 1] as string).slice(4));
      push('meta', raw);
      push('meta', all[i + 1] as string);
      i++;
      let path: string;
      let change: FileChange | undefined;
      let oldPath: string | undefined;
      if (o !== null && n !== null) {
        const both = o.startsWith('a/') && n.startsWith('b/');
        path = both ? n.slice(2) : n;
        oldPath = both ? o.slice(2) : o;
        if (oldPath === path) oldPath = undefined;
      } else if (o === null && n !== null) {
        path = n.startsWith('b/') ? n.slice(2) : n;
        change = 'added';
      } else if (o !== null) {
        path = o.startsWith('a/') ? o.slice(2) : o;
        change = 'deleted';
      } else path = '';
      if (droppedGit)
        droppedGit = false; // the header pair of a file that was already counted as dropped
      else if (!(cur && cur.git && !cur.paired)) startFile(path, undefined, false);
      if (cur) {
        cur.paired = true;
        if (path !== '') cur.path = path;
        if (oldPath !== undefined && cur.change !== 'renamed') cur.oldPath = oldPath;
        if (change) cur.change = change;
      }
      continue;
    }
    if (!isAdd && !isDel && c !== 32 && raw !== '') {
      const ext = EXTENDED.find((p) => raw.startsWith(p));
      if (ext !== undefined) {
        push('meta', raw);
        if (ext === 'GIT binary patch') {
          if (!cur) startFile('', undefined, false);
          if (cur) cur.change = 'binary';
          skipBinary = true;
        } else if (ext === 'Binary files ') {
          if (!cur) {
            const m = /^Binary files (.*) and (.*) differ/.exec(
              raw.slice(0, 2 * MAX_PATH_CHARS + 40),
            );
            const b = m ? (m[2] as string) : '';
            startFile(b.startsWith('b/') ? b.slice(2) : b, undefined, false);
          }
          if (cur) cur.change = 'binary';
        } else if (cur) {
          const v = rawPath(raw.slice(ext.length));
          if (ext === 'new file mode ') cur.change = 'added';
          else if (ext === 'deleted file mode ') cur.change = 'deleted';
          else if (ext === 'rename from ') {
            cur.oldPath = v;
            cur.change = 'renamed';
          } else if (ext === 'rename to ') {
            cur.path = v;
            cur.change = 'renamed';
          } else if (ext === 'copy from ') {
            cur.oldPath = v;
            cur.change = 'copied';
          } else if (ext === 'copy to ') {
            cur.path = v;
            cur.change = 'copied';
          } else if ((ext === 'old mode ' || ext === 'new mode ') && cur.change === 'modified')
            cur.change = 'mode';
        }
        continue;
      }
      if (c === 92) {
        push('meta', raw);
        continue;
      }
      if (SERVER_CUT.test(raw)) serverCut = true;
      push('meta', raw);
      continue;
    }
    // 3. a line that looks like a change, outside any hunk's count: shown as what it looks like
    if (isAdd) {
      added++;
      if (cur) cur.added++;
      push('add', raw.slice(1));
    } else if (isDel) {
      removed++;
      if (cur) cur.removed++;
      push('del', raw.slice(1));
    } else push('ctx', raw.slice(1));
  }
  if ((oldLeft > 0 || newLeft > 0) && !inputCut && !serverCut) countsOff = true;

  const files: DiffFile[] = accs.map((a) => {
    const shownPath = markHidden(a.path, MAX_PATH_CHARS);
    hidden += shownPath.hidden;
    let place = placeOf(a.path, opts.workspace);
    const f: DiffFile = {
      path: shownPath.text,
      change: a.change,
      added: a.added,
      removed: a.removed,
      place,
    };
    if (a.oldPath !== undefined) {
      const o = markHidden(a.oldPath, MAX_PATH_CHARS);
      hidden += o.hidden;
      f.oldPath = o.text;
      const po = placeOf(a.oldPath, opts.workspace);
      if (PLACE_RANK[po] > PLACE_RANK[place]) place = po;
      f.place = place;
    }
    return f;
  });

  let state: DiffState = 'text';
  let keep = lines;
  if (files.length > 0 && files.every((f) => f.change === 'binary') && added + removed === 0) {
    state = 'binary';
    keep = [];
  }
  const incomplete =
    state !== 'text' ||
    inputCut ||
    cutLines > 0 ||
    linesDropped > 0 ||
    filesDropped > 0 ||
    serverCut ||
    files.some((f) => f.change === 'binary');
  return {
    state,
    lines: keep,
    files,
    total,
    added,
    removed,
    hidden,
    cutLines,
    inputChars,
    inputCut,
    linesDropped,
    filesDropped,
    serverCut,
    countsOff,
    incomplete,
  };
}

/** The first `limit` lines (default DIFF_FIRST_LINES; `Infinity` for all kept) and how many lines of the diff are not among them. */
export function parseDiffLines(
  diff: string,
  limit: number = DIFF_FIRST_LINES,
): { lines: PatchLine[]; omitted: number } {
  const d = parseDiff(diff);
  const n =
    limit === Infinity
      ? d.lines.length
      : Number.isInteger(limit) && limit > 0
        ? limit
        : DIFF_FIRST_LINES;
  const lines = d.lines.slice(0, n);
  return { lines, omitted: Math.max(0, d.total - lines.length) };
}

// ---------- the cache, and the request that says it is incomplete ----------

let last: { diff: string; workspace: string | undefined; out: ParsedDiff } | undefined;

/** `parseDiff` with a one-entry memory: the screen asks for the same diff several times while it draws. */
export function parseDiffCached(diff: string, workspace?: string): ParsedDiff {
  if (last && last.diff === diff && last.workspace === workspace) return last.out;
  const out = parseDiff(diff, { workspace });
  last = { diff, workspace, out };
  return out;
}

/**
 * The same request with `previewIncomplete` true when the screen cannot show its whole diff (cut, too long, binary, more files
 * than listed). An approval then reads as incomplete (one step more risk, the fixed warning) instead of as a full preview.
 * It never makes an incomplete request complete and never changes its argument. Total.
 */
export function markIncomplete<T extends ApprovalRequest>(req: T): T {
  try {
    const sum = (req as { summary?: unknown } | null | undefined)?.summary as
      { diff?: unknown; previewIncomplete?: unknown } | null | undefined;
    if (typeof sum !== 'object' || sum === null) return req;
    if (typeof sum.diff !== 'string' || sum.diff === '') return req;
    if (sum.previewIncomplete === true) return req;
    if (!parseDiffCached(sum.diff).incomplete) return req;
    return { ...req, summary: { ...sum, previewIncomplete: true } };
  } catch {
    return req;
  }
}
