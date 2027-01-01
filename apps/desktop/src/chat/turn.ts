// SPDX-License-Identifier: Apache-2.0
//
// The state of one chat turn, as a pure reducer: no clock, no randomness, no I/O. The state holds codes and
// the answer text, never an Error object or a message (peer text). A turn that ended stays ended: late
// chunks, a second `done` or a late error are ignored, so the order in which a stream and a stop button
// deliver their news cannot turn a stopped answer into a complete one.

import { errorCodeOf, isAbortError, partialTextOf, type ErrorCode } from './errors';
import type { Stamp } from './stamp';

export type TurnStatus =
  'idle' | 'waiting' | 'streaming' | 'complete' | 'partial' | 'stopped' | 'unknown' | 'failed';

export interface TurnState {
  status: TurnStatus;
  text: string;
  stamp?: Stamp;
  errorCode?: ErrorCode;
  /** True when the answer was cut at the size limit (D11). */
  truncated: boolean;
}

export type TurnAction =
  | { type: 'send' }
  | { type: 'meta'; stamp: Stamp }
  | { type: 'text'; chunk: string }
  | { type: 'done'; finishReason: string; partial: boolean }
  | { type: 'stop' }
  | { type: 'error'; error: unknown }
  | { type: 'cap' };

/** D11: one answer is at most 256 KiB (UTF-8); more is cut off and the turn is a partial one. */
export const MAX_RESPONSE_BYTES = 256 * 1024;

export const IDLE_TURN: TurnState = { status: 'idle', text: '', truncated: false };

const running = (s: TurnState): boolean => s.status === 'waiting' || s.status === 'streaming';

export function isTerminal(status: TurnStatus): boolean {
  return status !== 'idle' && status !== 'waiting' && status !== 'streaming';
}

/** UTF-8 length of a string, as TextEncoder would produce it (a lone surrogate is U+FFFD: 3 bytes). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (
      c >= 0xd800 &&
      c <= 0xdbff &&
      i + 1 < s.length &&
      isLowSurrogate(s.charCodeAt(i + 1))
    ) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

const isLowSurrogate = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** The longest prefix of `s` that is at most `max` bytes in UTF-8, never ending inside a character. */
export function cutToBytes(s: string, max: number): string {
  let n = 0;
  for (let i = 0; i < s.length;) {
    const c = s.charCodeAt(i);
    let units = 1;
    let bytes: number;
    if (c < 0x80) bytes = 1;
    else if (c < 0x800) bytes = 2;
    else if (
      c >= 0xd800 &&
      c <= 0xdbff &&
      i + 1 < s.length &&
      isLowSurrogate(s.charCodeAt(i + 1))
    ) {
      bytes = 4;
      units = 2;
    } else bytes = 3;
    if (n + bytes > max) return s.slice(0, i);
    n += bytes;
    i += units;
  }
  return s;
}

function overCap(text: string): boolean {
  // 3 bytes per UTF-16 unit is the most a string can need, so a short string needs no counting.
  return text.length * 3 > MAX_RESPONSE_BYTES && utf8Length(text) > MAX_RESPONSE_BYTES;
}

function truncate(s: TurnState, text: string, errorCode: ErrorCode): TurnState {
  return {
    ...s,
    status: 'partial',
    text: cutToBytes(text, MAX_RESPONSE_BYTES),
    errorCode,
    truncated: true,
  };
}

export function turnReducer(s: TurnState, a: TurnAction): TurnState {
  switch (a.type) {
    case 'send':
      return running(s) ? s : { status: 'waiting', text: '', truncated: false };
    case 'meta':
      return running(s) ? { ...s, stamp: a.stamp } : s;
    case 'text': {
      if (!running(s) || a.chunk === '') return s;
      const text = s.text + a.chunk;
      return overCap(text) ? truncate(s, text, 'too_large') : { ...s, status: 'streaming', text };
    }
    case 'cap':
      return running(s) ? truncate(s, s.text, 'too_large') : s;
    case 'done': {
      if (!running(s)) return s;
      if (a.partial) return { ...s, status: 'partial', errorCode: 'interrupted' };
      if (a.finishReason === 'error') {
        return s.text === ''
          ? { ...s, status: 'failed', errorCode: 'upstream' }
          : { ...s, status: 'partial', errorCode: 'upstream' };
      }
      return { ...s, status: 'complete' };
    }
    case 'stop':
      return running(s) ? { ...s, status: 'stopped' } : s;
    case 'error': {
      if (!running(s)) return s;
      if (isAbortError(a.error)) return { ...s, status: 'stopped' };
      const { code, outcomeUnknown } = errorCodeOf(a.error);
      // What a broken stream had received is kept (never shortened below what already arrived).
      const carried = partialTextOf(a.error);
      const text = carried.length > s.text.length ? carried : s.text;
      if (overCap(text)) return truncate(s, text, code);
      if (text !== '') return { ...s, status: 'partial', text, errorCode: code };
      return { ...s, status: outcomeUnknown ? 'unknown' : 'failed', errorCode: code };
    }
  }
}
