// SPDX-License-Identifier: Apache-2.0
//
// Owns the bracketed-paste state of the terminal input, BEFORE Ink sees a byte.
//
// Why: Ink ends a paste at the first `ESC[201~` and reads everything after it as ordinary keys. A pasted text that
// carries its own end marker ("junk ESC[201~ y ESC[201~", or "/approval full-auto confirm ESC[201~ CR") therefore
// types the rest of itself: an approval, a command, a prompt. So this machine, not Ink, decides what is a paste:
//
//  - between `ESC[200~` and the FIRST `ESC[201~` everything is inert text (escapes and control characters removed,
//    CR and CRLF turned into LF, capped); Ink gets it back as one clean, well-formed paste
//  - an end or a start marker anywhere else is a protocol violation: it is dropped, with the typed text of its chunk
//    (that text is the tail of a paste whose start was lost), and a quiet window begins
//  - after every paste (and every violation) all input but Ctrl-C is dropped until the terminal has been quiet for
//    `quietMs`: the window slides, so a long tail pasted after the end marker never reaches the keys either
//  - a paste that never ends is closed after `openMs` without input
//
// Pure: time comes in as an argument; `GuardedStdin` (guarded-stdin.ts) is the stream around it.

export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';
export const MAX_PASTE_CHARS = 1_048_576;

export interface PasteGuard {
  /** One chunk of input (decoded text) in; the text for Ink out (may be empty). */
  feed(chunk: string, now: number): string;
  /**
   * Time passes with no input: releases a held partial marker (a lone Escape key) after `holdMs`, and closes a paste
   * that never ended after `openMs`. Returns text for Ink, if any.
   */
  tick(now: number): string;
  /** Throws away what is held: a partial marker and a paste in progress. */
  reset(): void;
  /** Whether a held partial marker or an open paste needs `tick` to be called. */
  pending(): boolean;
  /** When input was last thrown away (a paste ended, a violation, a key in a quiet window); 0 when never. */
  lastDroppedAt(): number;
}

export interface PasteGuardOptions {
  quietMs?: number;
  holdMs?: number;
  openMs?: number;
}

// everything but tab and newline: the paste is text for the editor, not terminal input
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** What may enter the editor of a paste: LF newlines, tabs and printable text. */
export function cleanPaste(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').replace(CONTROL, '');
}

/** The longest tail of `s` that is a proper prefix of a marker (it may be the start of one). */
function markerTail(s: string): number {
  const max = Math.min(s.length, PASTE_START.length - 1);
  for (let n = max; n >= 1; n--) {
    const tail = s.slice(s.length - n);
    if (PASTE_START.startsWith(tail) || PASTE_END.startsWith(tail)) return n;
  }
  return 0;
}

export function createPasteGuard(o: PasteGuardOptions = {}): PasteGuard {
  const quietMs = o.quietMs ?? 200;
  const holdMs = o.holdMs ?? 12;
  const openMs = o.openMs ?? 1000;
  let inPaste = false;
  let inner = '';
  let carry = '';
  let carryAt = 0;
  let quietUntil = 0;
  let seenAt = 0;
  let droppedAt = 0;

  const quiet = (now: number): boolean => now < quietUntil;
  const slide = (now: number): void => {
    quietUntil = now + quietMs;
    droppedAt = now;
  };
  const closePaste = (now: number): string => {
    const text = inner;
    inPaste = false;
    inner = '';
    slide(now);
    return text === '' ? '' : `${PASTE_START}${text}${PASTE_END}`;
  };
  const addInner = (s: string): void => {
    if (s === '') return;
    const room = MAX_PASTE_CHARS - inner.length;
    const clean = cleanPaste(s);
    inner += clean.length > room ? clean.slice(0, Math.max(0, room)) : clean;
  };

  /** Typed text outside a paste: kept when the terminal is not in a quiet window (Ctrl-C always is). */
  const typed = (s: string, now: number): string => {
    if (s === '') return '';
    if (!quiet(now)) return s;
    let keep = '';
    let dropped = false;
    for (const ch of s) {
      if (ch === '\x03') keep += ch;
      else dropped = true;
    }
    if (dropped) slide(now);
    return keep;
  };

  function feed(chunk: string, now: number): string {
    seenAt = now;
    const s = carry + chunk;
    carry = '';
    const parts: { paste: boolean; text: string }[] = [];
    let stray = false;
    let i = 0;
    while (i < s.length) {
      if (inPaste) {
        const end = s.indexOf(PASTE_END, i);
        if (end === -1) {
          const rest = s.slice(i);
          const hold = markerTail(rest);
          addInner(rest.slice(0, rest.length - hold));
          carry = rest.slice(rest.length - hold);
          carryAt = now;
          i = s.length;
        } else {
          addInner(s.slice(i, end));
          const text = closePaste(now);
          if (text !== '') parts.push({ paste: true, text });
          i = end + PASTE_END.length;
        }
        continue;
      }
      const a = s.indexOf(PASTE_START, i);
      const b = s.indexOf(PASTE_END, i);
      const next = a === -1 ? b : b === -1 ? a : Math.min(a, b);
      if (next === -1) {
        const rest = s.slice(i);
        const hold = markerTail(rest);
        const text = rest.slice(0, rest.length - hold);
        parts.push({ paste: false, text: typed(text, now) });
        carry = rest.slice(rest.length - hold);
        carryAt = now;
        i = s.length;
        continue;
      }
      parts.push({ paste: false, text: typed(s.slice(i, next), now) });
      if (next === a && !quiet(now)) {
        inPaste = true;
        inner = '';
      } else {
        // an end marker outside a paste, or a start right after one: nothing real sends these
        stray = true;
        slide(now);
      }
      i = next + PASTE_START.length;
    }
    if (stray) for (const p of parts) if (!p.paste) p.text = '';
    return parts.map((p) => p.text).join('');
  }

  function tick(now: number): string {
    if (inPaste) {
      if (now - seenAt >= openMs) {
        carry = '';
        return closePaste(now);
      }
      return '';
    }
    if (carry !== '' && now - carryAt >= holdMs) {
      const text = carry;
      carry = '';
      return typed(text, now);
    }
    return '';
  }

  return {
    feed,
    tick,
    reset() {
      inPaste = false;
      inner = '';
      carry = '';
    },
    pending: () => inPaste || carry !== '',
    lastDroppedAt: () => droppedAt,
  };
}
