// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { decideKey, type KeyFacts } from './keys';

const enter = (over: Partial<KeyFacts> = {}): KeyFacts => ({
  key: 'Enter',
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  repeat: false,
  isComposing: false,
  keyCode: 13,
  ...over,
});

describe('decideKey: what a key does in the message field', () => {
  it('Enter sends; Ctrl+Enter and Cmd+Enter send too', () => {
    expect(decideKey(enter(), false)).toBe('send');
    expect(decideKey(enter({ ctrlKey: true }), false)).toBe('send');
    expect(decideKey(enter({ metaKey: true }), false)).toBe('send');
  });

  it('Shift+Enter and Alt+Enter are left to the field (a new line)', () => {
    expect(decideKey(enter({ shiftKey: true }), false)).toBe('default');
    expect(decideKey(enter({ altKey: true }), false)).toBe('default');
    // Shift wins over Ctrl: Ctrl+Shift+Enter is not a send
    expect(decideKey(enter({ shiftKey: true, ctrlKey: true }), false)).toBe('default');
  });

  it('Enter that confirms an IME conversion is left alone, by each of the three signs', () => {
    // the flag the page keeps from compositionstart to compositionend
    expect(decideKey(enter(), true)).toBe('default');
    // the event says so itself
    expect(decideKey(enter({ isComposing: true }), false)).toBe('default');
    // Safari sends compositionend first and then the Enter keydown with keyCode 229 and isComposing false
    expect(decideKey(enter({ keyCode: 229 }), false)).toBe('default');
    // also with Ctrl held
    expect(decideKey(enter({ ctrlKey: true, isComposing: true }), false)).toBe('default');
  });

  it('a held Enter (auto-repeat) is swallowed: it neither sends again nor adds a line', () => {
    expect(decideKey(enter({ repeat: true }), false)).toBe('swallow');
    expect(decideKey(enter({ repeat: true, ctrlKey: true }), false)).toBe('swallow');
  });

  it('a held Shift+Enter keeps adding lines', () => {
    expect(decideKey(enter({ shiftKey: true, repeat: true }), false)).toBe('default');
  });

  it('a composing Enter that repeats is still left to the IME, not swallowed', () => {
    expect(decideKey(enter({ repeat: true, isComposing: true }), false)).toBe('default');
  });

  it('Escape asks to disconnect, except while an IME is composing (Escape cancels the conversion)', () => {
    const esc = (over: Partial<KeyFacts> = {}): KeyFacts =>
      enter({ key: 'Escape', keyCode: 27, ...over });
    expect(decideKey(esc(), false)).toBe('escape');
    expect(decideKey(esc(), true)).toBe('default');
    expect(decideKey(esc({ isComposing: true }), false)).toBe('default');
  });

  it('other keys are not the field logic', () => {
    expect(decideKey(enter({ key: 'a', keyCode: 65 }), false)).toBe('default');
    expect(decideKey(enter({ key: ' ', keyCode: 32 }), false)).toBe('default');
    expect(decideKey(enter({ key: 'Process', keyCode: 229 }), false)).toBe('default');
  });
});
