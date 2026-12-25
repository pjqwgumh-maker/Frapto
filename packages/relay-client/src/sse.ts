// SPDX-License-Identifier: Apache-2.0
//
// A server-sent-events reader (WHATWG HTML §9.2.6) that yields the `data` of each event.
//
// - Lines end in LF, CRLF or a bare CR, wherever the chunk boundaries fall (a CRLF may arrive in two
//   pieces, a multibyte UTF-8 character too: the decoder keeps state between chunks).
// - `data:` lines of one event are joined with "\n"; `event`, `id`, `retry` and comment lines (":") are
//   read and dropped; a leading byte order mark is dropped.
// - An event that is not finished by a blank line when the stream ends is discarded, never dispatched:
//   a connection that broke in the middle of an event must not look like a complete one.
// - Nothing is buffered without bound: a line, one event's data and the whole stream each have a cap,
//   and the reader pulls one chunk at a time (a slow consumer slows the socket down).

/**
 * Caps. `maxTotalBytes` counts bytes read; the line and event caps count UTF-16 code units, so in bytes they
 * allow up to 3x as much (a unit is at most 3 UTF-8 bytes).
 */
export interface SseLimits {
  /** One line, before its line end. Default 1 MiB. */
  maxLineBytes?: number;
  /** The `data` of one event, all its lines. Default 1 MiB. */
  maxEventBytes?: number;
  /** Everything read from the body. Default 64 MiB (every token travels in a ~250-byte JSON envelope). */
  maxTotalBytes?: number;
}

export const DEFAULT_SSE_LIMITS = {
  maxLineBytes: 1024 * 1024,
  maxEventBytes: 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
} as const;

/** A cap in {@link SseLimits} was exceeded. The message names the cap, never the data. */
export class SseLimitError extends Error {
  readonly limit: 'line' | 'event' | 'total';
  constructor(limit: 'line' | 'event' | 'total') {
    super(`the event stream exceeded its ${limit} size limit`);
    this.name = 'SseLimitError';
    this.limit = limit;
  }
}

/** The core: bytes in, data payloads out. `parseSse` is this over a web stream. */
export async function* parseSseChunks(
  source: AsyncIterable<Uint8Array>,
  limits: SseLimits = {},
): AsyncGenerator<string, void, undefined> {
  const maxLine = limits.maxLineBytes ?? DEFAULT_SSE_LIMITS.maxLineBytes;
  const maxEvent = limits.maxEventBytes ?? DEFAULT_SSE_LIMITS.maxEventBytes;
  const maxTotal = limits.maxTotalBytes ?? DEFAULT_SSE_LIMITS.maxTotalBytes;

  const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
  let total = 0;
  let atStart = true;
  let lastWasCr = false;
  let line = ''; // the unfinished line
  let data: string[] = []; // `data` values of the event being read
  let dataBytes = 0;
  let hasData = false;

  // Returns the payload to dispatch, if the line was the blank one that ends an event.
  const onLine = (l: string): string | undefined => {
    if (l === '') {
      if (!hasData) return undefined;
      const out = data.join('\n');
      data = [];
      dataBytes = 0;
      hasData = false;
      return out;
    }
    if (l.charCodeAt(0) === 0x3a) return undefined; // ":" comment
    const colon = l.indexOf(':');
    const field = colon < 0 ? l : l.slice(0, colon);
    if (field !== 'data') return undefined;
    let value = colon < 0 ? '' : l.slice(colon + 1);
    if (value.charCodeAt(0) === 0x20) value = value.slice(1);
    dataBytes += value.length + 1;
    if (dataBytes > maxEvent) throw new SseLimitError('event');
    data.push(value);
    hasData = true;
    return undefined;
  };

  for await (const bytes of source) {
    total += bytes.byteLength;
    if (total > maxTotal) throw new SseLimitError('total');
    let text = decoder.decode(bytes, { stream: true });
    if (atStart && text !== '') {
      atStart = false;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    let from = 0;
    if (lastWasCr && text.charCodeAt(0) === 0x0a) from = 1; // the LF half of a CRLF split in two chunks
    if (text !== '') lastWasCr = false;
    for (let i = from; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c !== 0x0a && c !== 0x0d) continue;
      if (line.length + (i - from) > maxLine) throw new SseLimitError('line');
      const payload = onLine(line + text.slice(from, i));
      line = '';
      if (c === 0x0d) {
        if (text.charCodeAt(i + 1) === 0x0a) i++;
        else if (i + 1 === text.length) lastWasCr = true;
      }
      from = i + 1;
      if (payload !== undefined) yield payload;
    }
    if (line.length + (text.length - from) > maxLine) throw new SseLimitError('line');
    line += text.slice(from);
  }
  // End of body: an unfinished line and an unfinished event are dropped on purpose.
}

/** The chunks of a web stream, one read at a time; leaving early (or failing) cancels the stream. */
export async function* chunksOf(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array, void, undefined> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Data payloads of an event stream, one per event (see the header for the rules). Stopping early cancels `body`. */
export function parseSse(
  body: ReadableStream<Uint8Array>,
  limits?: SseLimits,
): AsyncIterable<string> {
  return parseSseChunks(chunksOf(body), limits);
}
