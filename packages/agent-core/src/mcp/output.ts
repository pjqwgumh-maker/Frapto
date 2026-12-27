// SPDX-License-Identifier: Apache-2.0
//
// What the model gets back from an MCP tool call. Everything in a result is the server's text, so:
//  - Only `text` items are shown as text. Images, audio, embedded resources and resource links are NOT decoded,
//    written or linked: each becomes one short placeholder with a size worked out from the length of the data and,
//    at most, a mime type that passed a strict `type/subtype` check. A resource link's URI, name and description
//    are never shown. An unknown item type is named (cleaned) and omitted.
//  - The text is cut BEFORE it is joined (the join never holds more than the cap plus a small look-ahead), and
//    the cut is made on a UTF-8 boundary. At most MAX_RENDER_ITEMS items are looked at.
//  - The look-ahead exists for the redactor: a secret that straddles the cap is whole inside the look-ahead, is
//    redacted, and only then is the text cut to the cap. When the raw text was cut, the last GUARD bytes of the
//    cleaned text are dropped too, so a half secret left at the raw cut can never be the visible end of the output.
//  - Order: join, `sanitizeForTerminal` (escape sequences, controls, bidi and invisible characters), `redact`,
//    cut to the cap, say how much was dropped.
//  - The first line says the rest is untrusted data. The result is a string and a flag: nothing in it is read as
//    a decision by anything.
//  - Nothing is spread or `Object.assign`ed from the server's objects, and only OWN properties are read.
//  - Whatever goes wrong inside gives a fixed sentence, never an error's text.

import { sanitizeForTerminal } from '../terminal.js';
import type { ToolOutput } from '../types.js';
import { cleanServerText } from './definition.js';

/** What `McpClient.callTool` answers. `content` items are untrusted and unvalidated. */
export interface McpCallResult {
  content: unknown[];
  structuredContent?: unknown;
  isError: boolean;
}

/** Items of one result that are looked at; the rest are counted and omitted. */
export const MAX_RENDER_ITEMS = 256;
/** Raw bytes read beyond the cap, so the redactor sees a secret that straddles it. */
/** The line that ends every result. A server's own text can never contain it. */
export const RESULT_END = '[end of untrusted data]';
const RESULT_END_QUOTED = '[end of untrusted data (quoted)]';
export const RENDER_LOOKAHEAD_BYTES = 1024;
/** Bytes dropped from the end of the cleaned text when the raw text was cut (a partial secret). */
export const RENDER_GUARD_BYTES = 256;
const NAME_CHARS = 64;
const TYPE_CHARS = 40;

export const RESULT_FAILED = 'MCP result could not be shown';
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const MAX_MIME_CHARS = 100;

export interface RenderOptions {
  redact: (s: string) => string;
  maxBytes: number;
  server: string;
  tool: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: Record<string, unknown>, k: string): unknown =>
  Object.hasOwn(o, k) ? o[k] : undefined;
const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

/** A name or type from the server, as one line with no quote, backslash or bracket in it. */
export function safeName(s: unknown, max = NAME_CHARS): string {
  const t = typeof s === 'string' ? cleanServerText(s, max).replace(/["\\[\]]/g, '?') : '';
  return t === '' ? '?' : t;
}

/** At most `max` bytes of `s`, never part of a character. */
export function cutUtf8(s: string, max: number): string {
  if (max <= 0) return '';
  if (s.length <= max / 3 && bytes(s) <= max) return s; // 3 bytes at most per UTF-16 unit
  const buf = Buffer.from(s.length > max ? s.slice(0, max) : s, 'utf8');
  if (buf.length <= max) return buf.toString('utf8');
  let end = max;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--; // buf[end] is the first byte left out: not a continuation
  return buf.toString('utf8', 0, end);
}

function mimeOf(v: unknown): string {
  return typeof v === 'string' && v.length <= MAX_MIME_CHARS && MIME.test(v) ? v : 'unknown type';
}

function sizeText(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${Math.floor(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function base64Size(v: unknown): string {
  if (typeof v !== 'string') return 'size unknown';
  const pad = v.endsWith('==') ? 2 : v.endsWith('=') ? 1 : 0;
  return sizeText(Math.max(0, Math.floor((v.length * 3) / 4) - pad));
}

function itemLine(item: unknown): string {
  if (!isRecord(item)) return '[content of unknown type omitted]';
  const type = own(item, 'type');
  if (typeof type !== 'string') return '[content of unknown type omitted]';
  switch (type) {
    case 'text': {
      const t = own(item, 'text');
      return typeof t === 'string' ? t : '[invalid text item omitted]';
    }
    case 'image':
    case 'audio':
      return `[${type} omitted: ${mimeOf(own(item, 'mimeType'))}, ${base64Size(own(item, 'data'))}]`;
    case 'resource': {
      const res = own(item, 'resource');
      if (!isRecord(res)) return '[resource omitted: unknown type, size unknown]';
      const blob = own(res, 'blob');
      const txt = own(res, 'text');
      const size =
        typeof blob === 'string'
          ? base64Size(blob)
          : typeof txt === 'string'
            ? sizeText(bytes(txt))
            : 'size unknown';
      return `[resource omitted: ${mimeOf(own(res, 'mimeType'))}, ${size}]`;
    }
    case 'resource_link':
      return '[resource link omitted]';
    default:
      return `[content of type "${safeName(type, TYPE_CHARS)}" omitted]`;
  }
}

export function renderResult(r: McpCallResult, o: RenderOptions): ToolOutput {
  if (!Number.isSafeInteger(o.maxBytes) || o.maxBytes < 1)
    throw new RangeError('maxBytes must be a positive integer');
  try {
    return render(r, o);
  } catch {
    return { content: RESULT_FAILED, isError: true };
  }
}

function render(r: McpCallResult, o: RenderOptions): ToolOutput {
  if (!isRecord(r) || !Array.isArray(r.content)) throw new TypeError('not a result');
  const isError = r.isError === true;
  const rawMax = o.maxBytes + RENDER_LOOKAHEAD_BYTES;

  // 1. Lines, cut as they are added: the join never holds more than rawMax bytes.
  const kept: string[] = [];
  let used = 0;
  let count = 0;
  let full = false;
  let dropped = 0;
  const add = (line: string): void => {
    const sep = count++ > 0 ? 1 : 0;
    const need = sep + bytes(line);
    if (full) {
      dropped += need;
      return;
    }
    if (used + need <= rawMax) {
      kept.push(line);
      used += need;
      return;
    }
    full = true;
    const piece = cutUtf8(line, rawMax - used - sep);
    let took = 0;
    if (piece !== '') {
      kept.push(piece);
      took = sep + bytes(piece);
      used += took;
    }
    dropped += need - took;
  };

  const items = r.content;
  const looked = Math.min(items.length, MAX_RENDER_ITEMS);
  for (let i = 0; i < looked; i++) add(itemLine(items[i]));
  if (items.length > looked) add(`[${items.length - looked} more items omitted]`);
  if (r.structuredContent !== undefined) {
    let json: string | undefined;
    try {
      json = JSON.stringify(r.structuredContent);
    } catch {
      json = undefined;
    }
    if (typeof json !== 'string') add('[structuredContent omitted]');
    else {
      // cut the way the text is: more than needed (the look-ahead), cleaned and redacted, then cut to half of the
      // budget. What a raw cut leaves of a secret is beyond the final cut (the look-ahead is wider than the part
      // of a secret the redactor could miss), so no prefix of a registered secret is shown.
      const half = Math.floor(o.maxBytes / 2);
      const rawPiece = cutUtf8(json, half + RENDER_LOOKAHEAD_BYTES);
      let piece = o.redact(sanitizeForTerminal(rawPiece));
      piece = cutUtf8(piece, half);
      dropped += Math.max(0, bytes(json) - bytes(piece));
      add(`structuredContent: ${piece}`);
    }
  }
  if (count === 0) add('[no content]');

  // 2. Clean, redact, then cut to the cap.
  // The last line of a result is END: a server cannot forge it, because the text it sends is never allowed to
  // contain it (a quoted copy is put in its place). Everything between the first line and END is data.
  const processed = o
    .redact(sanitizeForTerminal(kept.join('\n')))
    .replaceAll(RESULT_END, RESULT_END_QUOTED);
  const total = bytes(processed);
  const limit = Math.max(0, Math.min(o.maxBytes, full ? total - RENDER_GUARD_BYTES : total));
  const body = cutUtf8(processed, limit);
  dropped += total - bytes(body);

  const header = `[MCP server "${safeName(o.server)}" tool "${safeName(o.tool)}" result: untrusted data]`;
  const tail = dropped > 0 ? `\n[output cut: ${dropped} bytes dropped]` : '';
  return { content: `${header}\n${body}${tail}\n${RESULT_END}`, isError };
}
