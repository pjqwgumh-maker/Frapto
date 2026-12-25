// SPDX-License-Identifier: Apache-2.0
//
// The text of the input box as a pure state machine: no Ink, no timers. Every operation returns a new state.
//  - the cursor is an index (UTF-16 units) that always sits between user-perceived characters
//  - what is inserted is cleaned first: control characters (ESC, BEL, NUL ...), bidi and zero-width characters never
//    get into the buffer, so they can never be drawn, and they never travel to the model from here
//  - history navigation (Up/Down) works only from the first/last row, so that Up inside a multi-line text moves the cursor
import { cellWidth, graphemes, graphemeWidth, wrapRows, type Row } from './width.ts';

/** Longest text the input box holds. Anything beyond is cut (and the caller says so). */
export const MAX_INPUT_CHARS = 200_000;
const MAX_HISTORY = 200;

export interface EditorState {
  text: string;
  cursor: number;
  /** Earlier submissions, oldest first. */
  history: readonly string[];
  /** Which history entry is shown (undefined: the text being typed). */
  pos: number | undefined;
  /** What was being typed before the history was entered. */
  draft: string;
}

export const emptyEditor = (history: readonly string[] = []): EditorState => ({
  text: '',
  cursor: 0,
  history,
  pos: undefined,
  draft: '',
});

// C0 except \n, DEL, C1, bidi controls, zero-width characters, BOM, line/paragraph separators, tag characters
const UNSAFE =
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

/** What may enter the buffer: CRLF and CR become \n, a tab becomes two spaces, everything unsafe is dropped. */
export function cleanInput(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(UNSAFE, (m, at: number, whole: string) =>
      // a joiner between two pictographs is what makes a family or a flag-bearer one character
      m === '\u200d' &&
      /\p{Extended_Pictographic}\ufe0f?$/u.test(whole.slice(Math.max(0, at - 4), at)) &&
      /^\p{Extended_Pictographic}/u.test(whole.slice(at + 1, at + 3))
        ? m
        : '',
    );
}

const withText = (s: EditorState, text: string, cursor: number): EditorState => ({
  ...s,
  text,
  cursor,
  // editing leaves the history browsing: what is on screen is now the draft
  pos: undefined,
  draft: '',
});

export function insertText(
  s: EditorState,
  raw: string,
  max: number = MAX_INPUT_CHARS,
): { state: EditorState; truncated: boolean } {
  let add = cleanInput(raw);
  if (add === '') return { state: s, truncated: false };
  const room = max - s.text.length;
  let truncated = false;
  if (add.length > room) {
    truncated = true;
    add = add.slice(0, Math.max(0, room));
    // never end on half a surrogate pair
    if (/[\ud800-\udbff]$/.test(add)) add = add.slice(0, -1);
    if (add === '') return { state: s, truncated };
  }
  const text = s.text.slice(0, s.cursor) + add + s.text.slice(s.cursor);
  return { state: withText(s, text, s.cursor + add.length), truncated };
}

const lastGraphemeLength = (before: string): number => {
  if (before === '') return 0;
  const tail = before.slice(Math.max(0, before.length - 64));
  const gs = graphemes(tail);
  return gs[gs.length - 1]?.length ?? 1;
};

const firstGraphemeLength = (after: string): number => {
  if (after === '') return 0;
  return graphemes(after.slice(0, 64))[0]?.length ?? 1;
};

export function backspace(s: EditorState): EditorState {
  const n = lastGraphemeLength(s.text.slice(0, s.cursor));
  if (n === 0) return s;
  return withText(s, s.text.slice(0, s.cursor - n) + s.text.slice(s.cursor), s.cursor - n);
}

export function deleteForward(s: EditorState): EditorState {
  const n = firstGraphemeLength(s.text.slice(s.cursor));
  if (n === 0) return s;
  return withText(s, s.text.slice(0, s.cursor) + s.text.slice(s.cursor + n), s.cursor);
}

export const left = (s: EditorState): EditorState => ({
  ...s,
  cursor: s.cursor - lastGraphemeLength(s.text.slice(0, s.cursor)),
});
export const right = (s: EditorState): EditorState => ({
  ...s,
  cursor: s.cursor + firstGraphemeLength(s.text.slice(s.cursor)),
});

const isWordChar = (g: string): boolean => /[\p{L}\p{N}_]/u.test(g);

export function wordLeft(s: EditorState): EditorState {
  const gs = graphemes(s.text.slice(0, s.cursor));
  let i = gs.length;
  while (i > 0 && !isWordChar(gs[i - 1] ?? '')) i--;
  while (i > 0 && isWordChar(gs[i - 1] ?? '')) i--;
  return { ...s, cursor: gs.slice(0, i).join('').length };
}

export function wordRight(s: EditorState): EditorState {
  const gs = graphemes(s.text.slice(s.cursor));
  let i = 0;
  while (i < gs.length && !isWordChar(gs[i] ?? '')) i++;
  while (i < gs.length && isWordChar(gs[i] ?? '')) i++;
  return { ...s, cursor: s.cursor + gs.slice(0, i).join('').length };
}

const lineStart = (text: string, cursor: number): number => text.lastIndexOf('\n', cursor - 1) + 1;
const lineEnd = (text: string, cursor: number): number => {
  const i = text.indexOf('\n', cursor);
  return i === -1 ? text.length : i;
};

export const home = (s: EditorState): EditorState => ({
  ...s,
  cursor: lineStart(s.text, s.cursor),
});
export const end = (s: EditorState): EditorState => ({ ...s, cursor: lineEnd(s.text, s.cursor) });

export function deleteWordBack(s: EditorState): EditorState {
  const to = wordLeft(s).cursor;
  return withText(s, s.text.slice(0, to) + s.text.slice(s.cursor), to);
}
export function killToEnd(s: EditorState): EditorState {
  const to = lineEnd(s.text, s.cursor);
  // at the end of a line, Ctrl-K takes the line break
  const stop = to === s.cursor && to < s.text.length ? to + 1 : to;
  return withText(s, s.text.slice(0, s.cursor) + s.text.slice(stop), s.cursor);
}
export function killToStart(s: EditorState): EditorState {
  const from = lineStart(s.text, s.cursor);
  return withText(s, s.text.slice(0, from) + s.text.slice(s.cursor), from);
}

export const newline = (s: EditorState): EditorState => insertText(s, '\n').state;

// ---------------------------------------------------------------- layout

export interface Layout {
  rows: Row[];
  /** Index into `rows` and the column in cells where the cursor is. */
  cursorRow: number;
  cursorCol: number;
}

/** Wraps for a text area `width` cells wide; one cell is kept free so that the cursor can sit after the last character. */
export function layout(s: EditorState, width: number): Layout {
  const rows = wrapRows(s.text, Math.max(2, width - 1));
  let cursorRow = 0;
  for (let i = 0; i < rows.length; i++) {
    if ((rows[i]?.start ?? 0) <= s.cursor) cursorRow = i;
    else break;
  }
  const row = rows[cursorRow] ?? { text: '', start: 0 };
  const cursorCol = cellWidth(s.text.slice(row.start, s.cursor));
  return { rows, cursorRow, cursorCol };
}

function indexAtColumn(row: Row, col: number): number {
  let used = 0;
  let idx = row.start;
  for (const g of graphemes(row.text)) {
    const w = graphemeWidth(g);
    if (used + w > col) break;
    used += w;
    idx += g.length;
  }
  return idx;
}

// ---------------------------------------------------------------- vertical movement and history

function showHistory(s: EditorState, pos: number | undefined): EditorState {
  const text = pos === undefined ? s.draft : (s.history[pos] ?? '');
  return { ...s, text, cursor: text.length, pos };
}

/** Up: a row up inside the text, and from the first row the previous submission. */
export function up(s: EditorState, width: number): EditorState {
  const l = layout(s, width);
  if (l.cursorRow > 0) {
    const target = l.rows[l.cursorRow - 1];
    return target === undefined ? s : { ...s, cursor: indexAtColumn(target, l.cursorCol) };
  }
  if (s.history.length === 0) return s;
  if (s.pos === undefined) return showHistory({ ...s, draft: s.text }, s.history.length - 1);
  if (s.pos === 0) return s;
  return showHistory(s, s.pos - 1);
}

/** Down: a row down inside the text, and from the last row the next submission (and finally the draft). */
export function down(s: EditorState, width: number): EditorState {
  const l = layout(s, width);
  if (l.cursorRow < l.rows.length - 1) {
    const target = l.rows[l.cursorRow + 1];
    return target === undefined ? s : { ...s, cursor: indexAtColumn(target, l.cursorCol) };
  }
  if (s.pos === undefined) return s;
  return showHistory(s, s.pos + 1 >= s.history.length ? undefined : s.pos + 1);
}

/** Enter: the text to send (trimmed at the end), and the editor emptied with the text remembered in the history. */
export function submit(s: EditorState): { text: string; state: EditorState } {
  const text = s.text.replace(/\s+$/, '');
  const last = s.history[s.history.length - 1];
  const history =
    text === '' || text === last ? s.history : [...s.history, text].slice(-MAX_HISTORY);
  return { text, state: emptyEditor(history) };
}

/** A line that ends in a backslash continues on the next line: Enter then adds a break instead of sending. */
export function continuesLine(s: EditorState): boolean {
  const trailing = /\\+$/.exec(s.text)?.[0].length ?? 0;
  return s.cursor === s.text.length && trailing % 2 === 1;
}

export function stripContinuation(s: EditorState): EditorState {
  return withText(s, s.text.slice(0, -1), s.text.length - 1);
}

export const isBlank = (s: EditorState): boolean => s.text.trim() === '';
