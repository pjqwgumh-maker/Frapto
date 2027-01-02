// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { MAX_LINE_BYTES_IN, MAX_SEND_TEXT_BYTES } from '@frapto/app-server-protocol';
import { checkDraft, countInvisible, fixLoneSurrogates } from './draftText';

const utf8 = (s: string): number => new TextEncoder().encode(s).length;

describe('checkDraft', () => {
  it('blank or only spaces is empty', () => {
    expect(checkDraft('')).toEqual({ kind: 'empty' });
    expect(checkDraft(' \n\t\u3000 ')).toEqual({ kind: 'empty' });
  });
  it('sends the text without blank space at its ends, and otherwise exactly as written', () => {
    expect(checkDraft('  hello\n  world \n')).toEqual({ kind: 'ok', text: 'hello\n  world' });
    const odd = 'a\u200Eb\u0007c\u202Ed';
    expect(checkDraft(odd)).toEqual({ kind: 'ok', text: odd });
  });
  it('counts UTF-8 bytes, not characters: the limit is on the bytes', () => {
    const fits = 'あ'.repeat(Math.floor(MAX_SEND_TEXT_BYTES / 3)); // 524,286 bytes
    expect(checkDraft(fits).kind).toBe('ok');
    const r = checkDraft('あ'.repeat(Math.floor(MAX_SEND_TEXT_BYTES / 3) + 1)); // 524,289
    expect(r).toEqual({ kind: 'too_long', bytes: 524_289, over: 1 });
    const emoji = '😀'.repeat(MAX_SEND_TEXT_BYTES / 4 + 1);
    expect(emoji.length).toBeLessThan(MAX_SEND_TEXT_BYTES);
    expect(checkDraft(emoji)).toMatchObject({ kind: 'too_long', over: 4 });
  });
  it('exactly the limit is sent', () => {
    expect(checkDraft('a'.repeat(MAX_SEND_TEXT_BYTES)).kind).toBe('ok');
    expect(checkDraft('a'.repeat(MAX_SEND_TEXT_BYTES + 1))).toMatchObject({
      kind: 'too_long',
      over: 1,
    });
  });
  it('a text whose escaped line would not fit is refused before it is written', () => {
    const lines = '\u0001'.repeat(Math.floor(MAX_LINE_BYTES_IN / 6) + 10); // small in bytes, 6x when escaped
    expect(utf8(lines)).toBeLessThan(MAX_SEND_TEXT_BYTES);
    expect(checkDraft(lines)).toMatchObject({ kind: 'too_wide' });
  });
  it('a lone surrogate is not text: it is replaced, shown, and NOT sent in the same press', () => {
    const r = checkDraft('ab\ud800cd\udc00e');
    expect(r).toEqual({ kind: 'fixed', text: 'ab\ufffdcd\ufffde', count: 2 });
  });
});

describe('fixLoneSurrogates', () => {
  it('leaves pairs alone', () => {
    expect(fixLoneSurrogates('😀x')).toEqual({ text: '😀x', count: 0 });
  });
  it('replaces an unpaired half at either end and in between', () => {
    expect(fixLoneSurrogates('\ud83d')).toEqual({ text: '\ufffd', count: 1 });
    expect(fixLoneSurrogates('\ude00\ud83d😀')).toEqual({ text: '\ufffd\ufffd😀', count: 2 });
  });
});

describe('countInvisible', () => {
  it('counts bidi controls, zero width, controls and tags, not ordinary spaces or newlines', () => {
    expect(countInvisible('plain text\nwith\ttab and　ideographic space')).toBe(0);
    expect(countInvisible('a\u202Eb\u200Bc\u0007d\u2066e\u{E0041}')).toBe(5);
  });
  it('is 0 for an empty string', () => {
    expect(countInvisible('')).toBe(0);
  });
});
