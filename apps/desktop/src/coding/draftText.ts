// SPDX-License-Identifier: Apache-2.0
// What the message field may send, as one pure function (Phase 4b T19). The text is sent AS WRITTEN (only blank space at its ends
// is dropped, as the chat screen does). The one thing the protocol refuses as "not text" is a lone surrogate half; that is replaced
// with U+FFFD IN THE FIELD (so the person sees it) and the message is NOT sent in the same press. Invisible and direction-changing
// characters are never removed: they are only counted, so the person can be told they are there.
import {
  MAX_LINE_BYTES_IN,
  MAX_SEND_TEXT_BYTES,
  utf8ByteLength,
} from '@frapto/app-server-protocol';

/** The bytes the request around the text takes (method, ids, quotes), with room to spare. */
const ENVELOPE_BYTES = 1024;

export type DraftCheck =
  | { kind: 'empty' }
  | { kind: 'ok'; text: string }
  /** More UTF-8 bytes than `MAX_SEND_TEXT_BYTES`: `bytes` is the size, `over` the excess. */
  | { kind: 'too_long'; bytes: number; over: number }
  /** Within the byte limit, but escaped into a line the server would refuse. */
  | { kind: 'too_wide'; bytes: number }
  /** Unpaired halves of a character were replaced; the field is to show `text` and nothing is sent. */
  | { kind: 'fixed'; text: string; count: number };

export function fixLoneSurrogates(text: string): { text: string; count: number } {
  let count = 0;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        out += text[i]! + text[i + 1]!;
        i++;
      } else {
        out += '\ufffd';
        count++;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out += '\ufffd';
      count++;
    } else out += text[i]!;
  }
  return count === 0 ? { text, count: 0 } : { text: out, count };
}

export function checkDraft(raw: string): DraftCheck {
  const text = raw.trim();
  if (text === '') return { kind: 'empty' };
  const fixed = fixLoneSurrogates(text);
  if (fixed.count > 0) return { kind: 'fixed', text: fixed.text, count: fixed.count };
  const bytes = utf8ByteLength(text);
  if (bytes > MAX_SEND_TEXT_BYTES)
    return { kind: 'too_long', bytes, over: bytes - MAX_SEND_TEXT_BYTES };
  if (utf8ByteLength(JSON.stringify(text)) + ENVELOPE_BYTES > MAX_LINE_BYTES_IN)
    return { kind: 'too_wide', bytes };
  return { kind: 'ok', text };
}

/** Bidi controls, zero width and joiners, word joiner, BOM, C0/C1 controls (not LF or TAB) and the tag block. Not spaces. */
const INVISIBLE =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e0fff}]/gu;

export function countInvisible(text: string): number {
  return (text.match(INVISIBLE) ?? []).length;
}
