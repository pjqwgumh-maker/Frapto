// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { detectTheme, textWidth } from './theme.ts';

const tty = (depth: number) => ({ isTTY: true, getColorDepth: () => depth });
const utf8 = { LANG: 'en_US.UTF-8' };

describe('detectTheme', () => {
  it('picks truecolor, 16 colours or none from the terminal', () => {
    expect(detectTheme(utf8, tty(24)).color).toBe('truecolor');
    expect(detectTheme(utf8, tty(8)).color).toBe('truecolor');
    expect(detectTheme(utf8, tty(4)).color).toBe('ansi16');
    expect(detectTheme(utf8, tty(1)).color).toBe('none');
    expect(detectTheme({ ...utf8, COLORTERM: 'truecolor' }, tty(4)).color).toBe('truecolor');
  });

  it('NO_COLOR, TERM=dumb and FORCE_COLOR=0 switch colour off; an empty NO_COLOR does not', () => {
    expect(detectTheme({ ...utf8, NO_COLOR: '1' }, tty(24)).color).toBe('none');
    expect(detectTheme({ ...utf8, NO_COLOR: '' }, tty(24)).color).toBe('truecolor');
    expect(detectTheme({ ...utf8, TERM: 'dumb' }, tty(24)).color).toBe('none');
    expect(detectTheme({ ...utf8, FORCE_COLOR: '0' }, tty(24)).color).toBe('none');
  });

  it('draws ASCII unless the locale is UTF-8, and always for TERM=dumb', () => {
    expect(detectTheme(utf8, tty(24)).glyph('done')).toBe('✓');
    expect(detectTheme({ LANG: 'C' }, tty(24)).glyph('done')).toBe('+');
    expect(detectTheme({}, tty(24)).unicode).toBe(false);
    expect(detectTheme({ LC_ALL: 'ja_JP.eucJP', LANG: 'ja_JP.UTF-8' }, tty(24)).unicode).toBe(
      false,
    );
    expect(detectTheme({ ...utf8, TERM: 'dumb' }, tty(24)).unicode).toBe(false);
    expect(detectTheme({ LANG: 'C', FRAPTO_UNICODE: '1' }, tty(24)).unicode).toBe(true);
    expect(detectTheme({ ...utf8, FRAPTO_ASCII: '1' }, tty(24)).unicode).toBe(false);
  });

  it('every glyph has an ASCII form and the two sets share no ambiguity between states', () => {
    const a = detectTheme({ LANG: 'C' }, tty(1));
    const states = ['running', 'waiting', 'done', 'failed', 'declined'] as const;
    expect(new Set(states.map((s) => a.glyph(s))).size).toBe(states.length);
    const u = detectTheme(utf8, tty(24));
    expect(new Set(states.map((s) => u.glyph(s))).size).toBe(states.length);
    for (const g of ['bar', 'user', 'caret', 'ellipsis', 'warn'] as const) {
      expect(/^[\x20-\x7e]+$/.test(a.glyph(g))).toBe(true);
    }
  });

  it('a screen reader means plain text: ASCII, no colour, no motion', () => {
    const t = detectTheme({ ...utf8, INK_SCREEN_READER: 'true' }, tty(24));
    expect(t).toMatchObject({ plain: true, unicode: false, color: 'none', motion: false });
  });

  it('motion needs a TTY and is switched off by FRAPTO_REDUCE_MOTION', () => {
    expect(detectTheme(utf8, tty(24)).motion).toBe(true);
    expect(detectTheme(utf8, { isTTY: false }).motion).toBe(false);
    expect(detectTheme({ ...utf8, FRAPTO_REDUCE_MOTION: '1' }, tty(24)).motion).toBe(false);
  });

  it('roles: colour only on the roles that mean something, the gate band is the only inverse', () => {
    const t = detectTheme(utf8, tty(24));
    expect(t.paint('body')).toEqual({});
    expect(t.paint('gate').color).toBeDefined();
    const inverse = (
      ['proof', 'gate', 'kept', 'struck', 'quiet', 'band', 'strong', 'body'] as const
    ).filter((r) => t.paint(r).inverse === true);
    expect(inverse).toEqual(['band']);
    const none = detectTheme({ ...utf8, NO_COLOR: '1' }, tty(24));
    for (const r of [
      'proof',
      'gate',
      'kept',
      'struck',
      'quiet',
      'band',
      'strong',
      'body',
    ] as const) {
      expect(none.paint(r).color).toBeUndefined();
    }
    // without colour the title of the gate is still the one reversed thing on the screen (reverse video is not colour)
    expect(none.paint('band').inverse).toBe(true);
    const inverseNone = (
      ['proof', 'gate', 'kept', 'struck', 'quiet', 'strong', 'body'] as const
    ).filter((r) => none.paint(r).inverse === true);
    expect(inverseNone).toEqual([]);
  });
});

describe('textWidth', () => {
  it('caps wide terminals and never goes below a usable width', () => {
    expect(textWidth(200)).toBe(100);
    expect(textWidth(80)).toBe(80);
    expect(textWidth(10)).toBe(20);
  });
});
