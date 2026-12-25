// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  MAX_INPUT_CHARS,
  backspace,
  cleanInput,
  continuesLine,
  deleteForward,
  deleteWordBack,
  down,
  emptyEditor,
  end,
  home,
  insertText,
  killToEnd,
  killToStart,
  layout,
  left,
  newline,
  stripContinuation,
  submit,
  up,
  wordLeft,
  wordRight,
  type EditorState,
} from './editor.ts';

const typed = (text: string, history: string[] = []): EditorState =>
  insertText(emptyEditor(history), text).state;

describe('cleanInput', () => {
  it('drops escape sequences bytes, bidi controls and zero-width characters; keeps text', () => {
    expect(cleanInput('a\u001b[31mb\u0007c')).toBe('a[31mbc');
    expect(cleanInput('x\u202ey\u2066z\u200bw\ufeff')).toBe('xyzw');
    expect(cleanInput('日本語 ok')).toBe('日本語 ok');
  });
  it('normalises line breaks and tabs', () => {
    expect(cleanInput('a\r\nb\rc\td')).toBe('a\nb\nc  d');
  });
});

describe('editing', () => {
  it('inserts at the cursor and moves it', () => {
    let s = typed('helo');
    s = left(s);
    s = insertText(s, 'l').state;
    expect(s.text).toBe('hello');
    expect(s.cursor).toBe(4);
  });

  it('moves and deletes by user-perceived character (emoji, combining marks, Japanese)', () => {
    let s = typed('a👨\u200d👩\u200d👧b');
    s = left(s); // before b
    s = backspace(s); // the whole family goes
    expect(s.text).toBe('ab');
    s = typed('e\u0301x');
    s = backspace(left(s)); // removes e + accent together
    expect(s.text).toBe('x');
    s = typed('日本語');
    s = backspace(s);
    expect(s.text).toBe('日本');
    s = deleteForward(home(s));
    expect(s.text).toBe('本');
  });

  it('home/end work on the current line, word moves skip punctuation', () => {
    let s = typed('one two\nthree four');
    expect(end(home(s)).cursor).toBe(s.text.length);
    s = { ...s, cursor: 5 };
    expect(home(s).cursor).toBe(0);
    expect(end(s).cursor).toBe(7);
    s = typed('foo, bar baz');
    expect(wordLeft(s).cursor).toBe(9);
    expect(wordRight(home(s)).cursor).toBe(3);
  });

  it('kill commands', () => {
    let s = { ...typed('hello world'), cursor: 5 };
    expect(killToEnd(s).text).toBe('hello');
    expect(killToStart(s).text).toBe(' world');
    expect(deleteWordBack(typed('hello world')).text).toBe('hello ');
    s = { ...typed('a\nb'), cursor: 1 };
    expect(killToEnd(s).text).toBe('ab'); // at a line end it takes the break
  });

  it('a multi-line text keeps its lines; newline() inserts a break', () => {
    const s = newline(typed('a'));
    expect(s.text).toBe('a\n');
    expect(layout(s, 20).rows).toHaveLength(2);
  });

  it('caps the text and says so, without splitting a surrogate pair', () => {
    const r = insertText(emptyEditor(), '😀'.repeat(MAX_INPUT_CHARS), MAX_INPUT_CHARS);
    expect(r.truncated).toBe(true);
    expect(r.state.text.length).toBeLessThanOrEqual(MAX_INPUT_CHARS);
    expect(/[\ud800-\udbff]$/.test(r.state.text)).toBe(false);
  });
});

describe('layout', () => {
  it('puts the cursor on the right row and cell with full-width characters', () => {
    const s = typed('日本語日本語');
    const l = layout(s, 7); // 6 usable cells: 3 characters per row
    expect(l.rows.map((r) => r.text)).toEqual(['日本語', '日本語']);
    expect(l.cursorRow).toBe(1);
    expect(l.cursorCol).toBe(6);
    expect(layout(left(s), 7).cursorCol).toBe(4);
  });
  it('a cursor at the end of a full row has a cell to sit in', () => {
    const l = layout(typed('abcd'), 5);
    expect(l.rows.map((r) => r.text)).toEqual(['abcd']);
    expect(l.cursorCol).toBe(4);
  });
});

describe('history and vertical movement', () => {
  it('Up from the first row walks back through submissions, Down returns to the draft', () => {
    let s = emptyEditor(['first', 'second']);
    s = insertText(s, 'draft').state;
    s = up(s, 40);
    expect(s.text).toBe('second');
    s = up(s, 40);
    expect(s.text).toBe('first');
    s = up(s, 40);
    expect(s.text).toBe('first');
    s = down(s, 40);
    expect(s.text).toBe('second');
    s = down(s, 40);
    expect(s.text).toBe('draft');
    s = down(s, 40);
    expect(s.text).toBe('draft');
  });
  it('Up and Down inside a multi-line text move the cursor between rows', () => {
    let s = { ...typed('abc\ndef', ['old']), cursor: 6 };
    s = up(s, 40);
    expect(s.text).toBe('abc\ndef');
    expect(s.cursor).toBe(2);
    s = down(s, 40);
    expect(s.cursor).toBe(6);
  });
  it('editing while browsing history makes the shown entry the draft', () => {
    let s = up(emptyEditor(['old']), 40);
    s = insertText(s, '!').state;
    expect(s.text).toBe('old!');
    expect(s.pos).toBeUndefined();
  });
  it('submit trims, clears, remembers (without repeating the last entry)', () => {
    const first = submit(typed('hello  \n'));
    expect(first.text).toBe('hello');
    expect(first.state.text).toBe('');
    expect(first.state.history).toEqual(['hello']);
    const again = submit(insertText(first.state, 'hello').state);
    expect(again.state.history).toEqual(['hello']);
    expect(submit(typed('   ')).state.history).toEqual([]);
  });
});

describe('line continuation', () => {
  it('a trailing single backslash continues the line; two do not', () => {
    expect(continuesLine(typed('echo \\'))).toBe(true);
    expect(continuesLine(typed('echo \\\\'))).toBe(false);
    expect(continuesLine(typed('echo'))).toBe(false);
    expect(stripContinuation(typed('echo \\')).text).toBe('echo ');
  });
});
