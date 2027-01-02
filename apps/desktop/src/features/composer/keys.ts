// SPDX-License-Identifier: Apache-2.0
//
// What a key does in the message field. Kept as one pure function of the facts of the key event, so the
// rules can be tested without a browser: jsdom cannot run a real input method, but it can be asked what
// the page decides for each combination of signs a real one produces.

/** The parts of a keyboard event the decision reads. */
export interface KeyFacts {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  /** The key is held down and the keyboard is repeating it. */
  repeat: boolean;
  isComposing: boolean;
  keyCode: number;
}

export type KeyDecision =
  /** Send the message. */
  | 'send'
  /** Escape: stop waiting for the answer (when one is coming). */
  | 'escape'
  /** Not ours: let the field do what it does (a line break, a letter, confirming an IME conversion). */
  | 'default'
  /** Ours, and nothing is to happen: the key is consumed (a held Enter must not send again, nor add lines). */
  | 'swallow';

/**
 * Is an input method converting text? Three signs, because no browser gives all three:
 *  - the page's own flag, between compositionstart and compositionend;
 *  - `isComposing` on the event (Chrome and Firefox: the Enter that confirms a conversion still has it);
 *  - keyCode 229 (Safari fires compositionend BEFORE that Enter, and gives it isComposing false, but 229).
 */
export function isComposingKey(
  e: Pick<KeyFacts, 'isComposing' | 'keyCode'>,
  flag: boolean,
): boolean {
  return flag || e.isComposing || e.keyCode === 229;
}

/**
 * `composing` is the page's own flag (see isComposingKey).
 *  - Enter sends; Ctrl+Enter and Cmd+Enter too. Shift+Enter and Alt+Enter are line breaks, left to the field.
 *  - An Enter that confirms an IME conversion is never a send (a Japanese user presses it all the time).
 *  - A held Enter (`repeat`) is swallowed: one press is one send.
 *  - Escape asks to disconnect, unless it is cancelling a conversion.
 */
export function decideKey(e: KeyFacts, composing: boolean): KeyDecision {
  if (isComposingKey(e, composing)) return 'default';
  if (e.key === 'Escape') return 'escape';
  if (e.key !== 'Enter') return 'default';
  if (e.shiftKey || e.altKey) return 'default';
  return e.repeat ? 'swallow' : 'send';
}
