// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  createPasteGuard,
  cleanPaste,
  MAX_PASTE_CHARS,
  PASTE_END,
  PASTE_START,
} from './paste-guard.ts';
import { PassThrough } from 'node:stream';
import { createGuardedStdin } from './guarded-stdin.ts';

const wrap = (s: string): string => `${PASTE_START}${s}${PASTE_END}`;

describe('createPasteGuard', () => {
  it('passes typed text through untouched', () => {
    const g = createPasteGuard();
    expect(g.feed('hello', 0)).toBe('hello');
    expect(g.feed('\x1b[A', 1)).toBe('\x1b[A');
    expect(g.feed('\r', 2)).toBe('\r');
  });

  it('re-emits a paste as one clean, well-formed paste', () => {
    const g = createPasteGuard();
    expect(g.feed(`${PASTE_START}a\r\nb\x1b[2Jc${PASTE_END}`, 0)).toBe(wrap('a\nb[2Jc'));
  });

  it('ends the paste at the FIRST end marker; the rest is ignored (sliding quiet window)', () => {
    const g = createPasteGuard({ quietMs: 200 });
    expect(g.feed(`${PASTE_START}junk${PASTE_END}y${PASTE_END}\r`, 0)).toBe(wrap('junk'));
    expect(g.feed('y', 150)).toBe(''); // still inside the window; it slides to 350
    expect(g.feed('y', 300)).toBe('');
    expect(g.feed('y', 600)).toBe('y');
  });

  it('keeps Ctrl-C alive in the quiet window', () => {
    const g = createPasteGuard();
    g.feed(wrap('x'), 0);
    expect(g.feed('a\x03b', 10)).toBe('\x03');
  });

  it('holds a marker split over chunks and a lone Escape for a moment', () => {
    const g = createPasteGuard({ holdMs: 12 });
    expect(g.feed('\x1b[20', 0)).toBe('');
    expect(g.feed('0~hi', 1)).toBe('');
    expect(g.feed(`there${PASTE_END}`, 2)).toBe(wrap('hithere'));
    const h = createPasteGuard({ holdMs: 12, quietMs: 0 });
    expect(h.feed('\x1b', 1000)).toBe('');
    expect(h.pending()).toBe(true);
    expect(h.tick(1005)).toBe('');
    expect(h.tick(1013)).toBe('\x1b');
    expect(h.pending()).toBe(false);
  });

  it('drops a stray end marker together with the typed text of its chunk', () => {
    const g = createPasteGuard();
    expect(g.feed(`tail of a paste${PASTE_END}\r`, 0)).toBe('');
    expect(g.feed('x', 100)).toBe('');
  });

  it('treats a start marker inside the quiet window as a violation, not a new paste', () => {
    const g = createPasteGuard();
    g.feed(wrap('a'), 0);
    expect(g.feed(`${PASTE_START}evil${PASTE_END}`, 10)).toBe('');
    expect(g.feed('y', 20)).toBe('');
  });

  it('closes a paste that never ends after the silence limit', () => {
    const g = createPasteGuard({ openMs: 1000 });
    expect(g.feed(`${PASTE_START}abc`, 0)).toBe('');
    expect(g.tick(500)).toBe('');
    expect(g.tick(1000)).toBe(wrap('abc'));
    expect(g.pending()).toBe(false);
  });

  it('caps a paste', () => {
    const g = createPasteGuard();
    g.feed(PASTE_START, 0);
    const out = g.feed(`${'a'.repeat(MAX_PASTE_CHARS + 50)}${PASTE_END}`, 1);
    expect(out.length).toBe(PASTE_START.length + MAX_PASTE_CHARS + PASTE_END.length);
  });

  it('reset drops what is held', () => {
    const g = createPasteGuard();
    g.feed(`${PASTE_START}abc`, 0);
    g.reset();
    expect(g.pending()).toBe(false);
    expect(g.feed('y', 20)).toBe('y');
  });

  it('says when it last threw input away', () => {
    const g = createPasteGuard({ quietMs: 200 });
    expect(g.lastDroppedAt()).toBe(0);
    g.feed(wrap('x'), 50);
    expect(g.lastDroppedAt()).toBe(50);
    g.feed('y', 120);
    expect(g.lastDroppedAt()).toBe(120);
    g.feed('y', 400);
    expect(g.lastDroppedAt()).toBe(120);
  });

  it('cleanPaste keeps tabs and newlines, drops the rest of the controls', () => {
    expect(cleanPaste('a\tb\r\nc\rd\x00\x07\x7f\u0085e')).toBe('a\tb\nc\nde');
  });
});

describe('GuardedStdin', () => {
  it('forwards guarded text, delegates raw mode, and stops on dispose', async () => {
    const real = Object.assign(new PassThrough(), {
      isTTY: true,
      modes: [] as boolean[],
      setRawMode(on: boolean) {
        this.modes.push(on);
      },
    });
    const g = createGuardedStdin(real);
    expect(g.isTTY).toBe(true);
    g.setRawMode(true);
    expect(real.modes).toEqual([true]);
    real.write(`${PASTE_START}a${PASTE_END}y`);
    await new Promise((r) => setTimeout(r, 5));
    expect(g.read()).toBe(wrap('a'));
    g.dispose();
    expect(real.listenerCount('data')).toBe(0);
  });

  it('discardPending drops unread input', async () => {
    const real = new PassThrough();
    const g = createGuardedStdin(real);
    real.write('abc');
    await new Promise((r) => setTimeout(r, 5));
    g.discardPending();
    expect(g.read()).toBeNull();
    g.dispose();
  });
});
