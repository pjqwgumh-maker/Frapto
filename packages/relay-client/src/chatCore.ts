// SPDX-License-Identifier: Apache-2.0
//
// The streaming chat client: POST <relay>/v1/chat/completions (OpenAI format, relay/internal/server/chat.go)
// and turn the event stream into ChatEvents.
//
// Rules this file keeps (the plan's Task 5 and Global Constraints):
//  - The token goes only into the `Authorization` header (`authHeaders` reveals it to send it; `safeText`
//    reveals it only to scrub it out of server text). No URL, body, error or log ever holds it; error texts
//    are fixed or scrubbed (`safeText`). Text from the network is also stripped of control and bidi
//    characters here, but the visible text deltas, `partialText` and `done.error` are the upstream's words:
//    consumers must still run them through agent-core's createDisplay / createRedactor before showing or storing.
//  - A 401 means the token may have rotated (it does at every relay start): the connection is re-discovered
//    once (`refresh`) and the call is sent once more. A second 401 is an error. Never a loop.
//  - Tool calls are handed out only with a finished answer. A stream that broke, went quiet, broke a cap, or
//    carried an error (`finish_reason: "error"`, `frapto.partial`, an `error` object) never yields a tool call:
//    `done.toolCalls` is [] when `partial`, and an interrupted stream throws instead of yielding `done`.
//  - Stopping because the caller aborted (AbortError) is a different thing from the stream failing
//    (StreamInterrupted: the outcome is unknown, the caller may retry once) and from the relay refusing
//    (RelayHttpError) or being unreachable (RelayNetworkError).
//    A call that runs past its total time (`limits.totalTimeoutMs`) is a StreamInterrupted('total_timeout') on a
//    timer of its own, never an AbortError and never mistaken for the idle or first-byte timers.
//  - Nothing is buffered without bound (sse.ts caps; tool-call count, per-call arguments and kept text are capped).
//  - http targets (always the loopback relay) bypass any proxy (the Node entry's default transport, directFetch.ts);
//    redirects are refused. This file holds the client itself and is shared by the Node and the browser entries:
//    it imports no node:* module and uses no Buffer (bytes.ts).

import type { Secret } from '@frapto/api-client';
import { byteLength, concatBytes, exceedsBytes } from './bytes';
import type { RelayConnection } from './connection';
import { RelayHttpError, RelayNetworkError, StreamInterrupted, type RelayAttempt } from './errors';
import { chunksOf, parseSseChunks, SseLimitError, type SseLimits } from './sse';

export interface ToolCall {
  id: string;
  name: string;
  argsJson: string;
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  maxTokens?: number;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  estimated?: boolean;
}

export interface RelayMeta {
  requestId?: string;
  route?: string;
  target?: string;
  attempts?: number;
  fallbackReason?: string;
}

export type ChatEvent =
  | { type: 'meta'; meta: RelayMeta }
  | { type: 'text'; delta: string }
  | {
      type: 'done';
      finishReason: 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'error' | 'other';
      toolCalls: ToolCall[];
      usage?: Usage;
      partial: boolean;
      error?: { type: string; message: string };
    };

export interface ChatBackend {
  stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<ChatEvent>;
}

/** Caps; every one can be lowered, none is unlimited. */
export interface ChatLimits extends SseLimits {
  /** Arguments of one tool call, in bytes. Default 1 MiB. */
  maxToolArgsBytes?: number;
  /** Tool calls in one message. Default 128. */
  maxToolCalls?: number;
  /**
   * How long to wait for the relay's answer headers. The relay answers only after the first upstream chunk and
   * tries its fallback targets one after the other (each up to its own first-token timeout, 30 s by default),
   * so this must outlast the whole chain. Default 300_000.
   */
  firstByteTimeoutMs?: number;
  /**
   * The longest one call may take, from sending the request to the last byte of the answer (wall clock, so also
   * while the caller is busy with an event). The idle timer cannot see a stream that keeps trickling bytes: this
   * one can. When it passes the call ends as StreamInterrupted('total_timeout') (unless the answer was already
   * complete, which is then handed over like after any broken connection); it is neither an AbortError (that is
   * the caller stopping) nor 'idle'. One clock for the whole call: the retry after a 401 does not restart it.
   * Default 1_200_000 (20 minutes).
   */
  totalTimeoutMs?: number;
}

export interface RelayBackendOptions {
  fetch?: typeof fetch;
  /** Once the answer has started: no byte (not even a comment) for this long ends the call as StreamInterrupted('idle'). Default 90_000. */
  idleTimeoutMs?: number;
  /** Re-discovers the relay after a 401 (the token rotates at every relay start). */
  refresh?: () => Promise<RelayConnection>;
  limits?: ChatLimits;
  /** Sent as User-Agent (the relay records it as the client name). Default "frapto-cli"; pass `frapto-cli/<version>`. */
  userAgent?: string;
}

export const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 300_000;
export const DEFAULT_TOTAL_TIMEOUT_MS = 1_200_000;
/** The longest delay setTimeout holds; a larger one would fire after 1 ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;
/** What a tool call is called when the model gave no usable name; the loop answers it as an unknown tool. */
export const INVALID_TOOL_NAME = 'invalid_tool_name';
/** What providers accept back in `tool_calls[].function.name`; one odd name in the history would fail every later turn. */
const TOOL_NAME_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_ARGS_DEPTH = 64;
const DEFAULT_USER_AGENT = 'frapto-cli';
const DEFAULT_MAX_TOOL_ARGS_BYTES = 1024 * 1024;
const DEFAULT_MAX_TOOL_CALLS = 128;
/** The relay refuses request bodies over this (relay/internal/server: 32 MiB). */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
/** Visible text kept for `StreamInterrupted.partialText`. */
const MAX_PARTIAL_TEXT = 1024 * 1024;
/** After finish_reason only the usage chunk and [DONE] are expected: do not wait the whole idle time for them. */
const TRAILER_WAIT_MS = 10_000;
const MAX_ERROR_BODY = 64 * 1024;
const MAX_ERROR_MESSAGE = 500;

// ---------------------------------------------------------------- text hygiene

/**
 * C0 (except tab and newline), DEL, C1, and the invisible format characters that can reorder or hide text
 * (zero-width and bidi marks and overrides, line/paragraph separators, BOM): an escape sequence or a spoofed
 * line in a server's text must not survive.
 */
const CONTROL =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const TOKEN_SHAPE = /frl_[A-Za-z0-9]{16,}/g;

/**
 * Text that came from the network and may be shown or put in an error: the token (and anything shaped like
 * one) replaced, control characters removed, cut at `max` characters (never in the middle of a surrogate pair).
 */
export function safeText(s: string, secret: Secret, max: number): string {
  const token = secret.reveal();
  const redact = (t: string): string => {
    const r = token.length >= 8 ? t.split(token).join('[redacted]') : t;
    return r.replace(TOKEN_SHAPE, '[redacted]');
  };
  // before AND after the control characters go: a token they split only shows up once they are stripped
  return cut(redact(redact(s).replace(CONTROL, '')), max);
}

/**
 * True when `s` holds the configured token itself or something shaped like one. For the fields of an answer that are
 * taken as they are because they look harmless (a type name, an id): a token fits those shapes too, and a token
 * without the `frl_` prefix has no shape of its own, so only the exact value can be recognised.
 */
export function carriesToken(s: string, secret: Secret): boolean {
  const token = secret.reveal();
  return (token.length >= 8 && s.includes(token)) || new RegExp(TOKEN_SHAPE.source).test(s);
}

/** `s` cut at `max` UTF-16 units without leaving half a surrogate pair. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  const out = s.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? out.slice(0, -1) : out;
}

// ---------------------------------------------------------------- the request

function buildBody(req: ChatRequest): string {
  const messages = req.messages.map((m) => {
    switch (m.role) {
      case 'system':
      case 'user':
        return { role: m.role, content: m.content };
      case 'assistant':
        return {
          role: 'assistant',
          content: m.content,
          ...(m.toolCalls && m.toolCalls.length > 0
            ? {
                tool_calls: m.toolCalls.map((c) => ({
                  id: c.id,
                  type: 'function',
                  function: { name: c.name, arguments: c.argsJson },
                })),
              }
            : {}),
        };
      case 'tool':
        return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
  });
  return JSON.stringify({
    model: req.model,
    messages,
    stream: true,
    // Always asked for: the relay passes it through, and usage is how the loop counts its token budget.
    stream_options: { include_usage: true },
    ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
    ...(req.tools && req.tools.length > 0
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
        }
      : {}),
  });
}

/** Where the token is revealed to be sent (the other place is `safeText`, to scrub it out of text). */
function authHeaders(conn: RelayConnection, userAgent: string): Record<string, string> {
  return {
    authorization: `Bearer ${conn.token.reveal()}`,
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'user-agent': userAgent,
  };
}

const abortError = (): DOMException => new DOMException('The operation was aborted.', 'AbortError');

// ---------------------------------------------------------------- error answers

export async function readCapped(res: Response, cap: number): Promise<string | null> {
  if (res.body === null) return '';
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const c of chunksOf(res.body)) {
      total += c.byteLength;
      if (total > cap) return null;
      parts.push(c);
    }
  } catch {
    return null;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(concatBytes(parts));
}

export async function httpError(res: Response, token: Secret): Promise<RelayHttpError> {
  const status = res.status;
  const fallbackMessage = `HTTP ${status}`;
  const raw = await readCapped(res, MAX_ERROR_BODY);
  let type = 'http_error';
  let message = fallbackMessage;
  let attempts: RelayAttempt[] | undefined;
  if (raw !== null) {
    try {
      const err = (JSON.parse(raw) as { error?: unknown } | null)?.error;
      if (typeof err === 'object' && err !== null) {
        const e = err as Record<string, unknown>;
        if (
          typeof e['type'] === 'string' &&
          /^[A-Za-z0-9_.-]{1,64}$/.test(e['type']) &&
          !carriesToken(e['type'], token)
        ) {
          type = e['type'];
        }
        if (typeof e['message'] === 'string') {
          message = safeText(e['message'], token, MAX_ERROR_MESSAGE) || fallbackMessage;
        }
        if (Array.isArray(e['attempts'])) {
          attempts = [];
          for (const a of e['attempts'].slice(0, 32)) {
            const r = a as Record<string, unknown> | null;
            if (r && typeof r['target'] === 'string' && typeof r['class'] === 'string') {
              attempts.push({
                target: safeText(r['target'], token, 200),
                class: safeText(r['class'], token, 64),
              });
            }
          }
        }
      }
    } catch {
      // not JSON: the status line is all there is
    }
  }
  return new RelayHttpError(status, type, message, attempts);
}

const NOT_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/** The text of a transport error is never forwarded (it can quote the URL); only a recognised code is. */
export function networkError(e: unknown): RelayNetworkError {
  const own = (e as { code?: unknown } | null)?.code;
  if (typeof own === 'string' && own.startsWith('ERR_INVALID_')) {
    // node refused to build the request (a header value with CR/LF, say): nothing was sent
    return new RelayNetworkError(
      'The request could not be built: the relay address or token is not valid in a header.',
      own,
      false,
    );
  }
  const cause = (e as { cause?: unknown } | null)?.cause as
    { code?: unknown; message?: unknown } | undefined;
  const code =
    typeof cause?.code === 'string' && /^[A-Z0-9_]{3,40}$/.test(cause.code)
      ? cause.code
      : undefined;
  if (code === undefined && typeof cause?.message === 'string' && /redirect/i.test(cause.message)) {
    return new RelayNetworkError(
      'The relay address answered with a redirect, which is refused.',
      undefined,
      false,
    );
  }
  return new RelayNetworkError(
    `Could not reach the relay (${code ?? 'network error'}).`,
    code,
    code === undefined || !NOT_CONNECTED.has(code),
  );
}

// ---------------------------------------------------------------- tool arguments

export type ParsedToolArguments =
  { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * A pass over text that JSON.parse accepted, without recursion: the first of 'deep' (more than
 * MAX_ARGS_DEPTH levels), 'reserved' (a key that is `__proto__`, `constructor` or `prototype`, however it
 * is spelled) or 'duplicate' (a key twice in one object; JSON.parse keeps the last, so what the user was
 * shown and what ran could differ), else 'ok'. Run on text JSON.parse refused, it can still report 'deep'.
 */
function scanArguments(text: string): 'ok' | 'deep' | 'reserved' | 'duplicate' {
  const stack: (Set<string> | null)[] = []; // an object's keys so far; null for an array
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      let j = i + 1;
      while (j < text.length) {
        const d = text.charCodeAt(j);
        if (d === 0x5c) j += 2;
        else if (d === 0x22) break;
        else j++;
      }
      const top = stack[stack.length - 1];
      if (top) {
        let k = j + 1;
        while (k < text.length && /\s/.test(text[k]!)) k++;
        if (text.charCodeAt(k) === 0x3a) {
          let key: string;
          try {
            key = JSON.parse(text.slice(i, j + 1)) as string;
          } catch {
            return 'ok'; // not valid JSON: the caller reports that
          }
          if (RESERVED_KEYS.has(key)) return 'reserved';
          if (top.has(key)) return 'duplicate';
          top.add(key);
        }
      }
      i = j;
    } else if (c === 0x7b || c === 0x5b) {
      stack.push(c === 0x7b ? new Set() : null);
      if (stack.length > MAX_ARGS_DEPTH) return 'deep';
    } else if (c === 0x7d || c === 0x5d) {
      stack.pop();
    }
  }
  return 'ok';
}

/**
 * The arguments of a tool call as an object, or why they are unusable. The stream hands `argsJson` over as the
 * model wrote it (it may be cut off, or not an object); a call whose arguments are not `ok` must not run, and
 * the reason goes back to the model as the tool result. The model's text is never part of `error`.
 *
 * Besides JSON validity and "is an object" it refuses what makes the same text mean two things: a duplicate
 * key (last would win silently), the keys `__proto__` / `constructor` / `prototype` (they turn into prototype
 * changes when a consumer copies the object with Object.assign or a spread), and nesting deeper than 64.
 * It does not check numbers (`1e999` is Infinity, integers above 2^53 lose digits) or the tool's schema:
 * the tool validates its own fields.
 */
export function parseToolArguments(argsJson: string): ParsedToolArguments {
  let v: unknown;
  try {
    v = JSON.parse(argsJson);
  } catch {
    if (scanArguments(argsJson) === 'deep') {
      return { ok: false, error: 'The arguments are nested too deeply.' };
    }
    return { ok: false, error: 'The arguments are not valid JSON (they may have been cut off).' };
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    return { ok: false, error: 'The arguments must be a JSON object.' };
  }
  switch (scanArguments(argsJson)) {
    case 'deep':
      return { ok: false, error: 'The arguments are nested too deeply.' };
    case 'reserved':
      return {
        ok: false,
        error: 'The arguments use a reserved key name (__proto__, constructor or prototype).',
      };
    case 'duplicate':
      return { ok: false, error: 'The arguments repeat a key.' };
    default:
      return { ok: true, value: v as Record<string, unknown> };
  }
}

// ---------------------------------------------------------------- assembling chunks

interface Slot {
  key: number;
  rawId: string | undefined;
  name: string;
  args: string;
  argBytes: number;
  /** `arguments` has been seen as a string at least once (even ""). */
  argsSeen: boolean;
  /** `arguments: null` has been seen (and no text since). */
  sawNull: boolean;
}

type FinishReason = Extract<ChatEvent, { type: 'done' }>['finishReason'];
/**
 * The finish_reason values that mean "the model has finished". A Map, never an object (a value such as
 * "constructor" must not find a function). Anything else ("", "other", a new provider's word) is not an end:
 * it neither stops the wait for more nor excuses a broken stream. "error" is handled as a failure.
 */
const FINISH = new Map<string, FinishReason>([
  ['stop', 'stop'],
  ['tool_calls', 'tool_calls'],
  ['function_call', 'tool_calls'],
  ['length', 'length'],
  ['content_filter', 'content_filter'],
]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

class Assembler {
  text = '';
  /** A recognised, final finish_reason (or 'error' once the stream failed). */
  finish: FinishReason | undefined;
  /** A finish_reason we do not know was sent (reported as 'other' if the answer is complete by other signs). */
  sawOtherFinish = false;
  usage: Usage | undefined;
  partial = false;
  error: { type: string; message: string } | undefined;
  private slots: Slot[] = [];
  private byIndex = new Map<number, Slot>();
  private last: Slot | undefined;
  private nextKey = 0;

  constructor(
    private readonly secret: Secret,
    private readonly maxArgs: number,
    private readonly maxCalls: number,
  ) {}

  /** The answer ended properly: a recognised finish_reason and no error. */
  get complete(): boolean {
    return this.finish !== undefined && !this.partial;
  }

  private interrupted(reason: StreamInterrupted['reason'], message: string): StreamInterrupted {
    return new StreamInterrupted(reason, message, this.text);
  }

  /** Reads one data payload (not empty, not [DONE]); returns the text delta it carried ('' if none). */
  feed(data: string): string {
    let chunk: unknown;
    try {
      chunk = JSON.parse(data);
    } catch {
      throw this.interrupted('invalid_data', 'The relay sent data that is not valid JSON.');
    }
    if (!isObj(chunk))
      throw this.interrupted('invalid_data', 'The relay sent an event that is not a JSON object.');

    // Any non-null `error` value counts (even "" or {}): when in doubt the answer is treated as failed.
    const err = chunk['error'];
    if (err !== undefined && err !== null) this.fail(err);
    if (isObj(chunk['frapto']) && chunk['frapto']['partial'] === true) this.fail(undefined);

    let delta = '';
    const choices = chunk['choices'];
    if (Array.isArray(choices)) {
      const choice = choices.find(
        (c) => isObj(c) && (c['index'] === 0 || c['index'] === undefined),
      );
      if (isObj(choice)) {
        const d = choice['delta'];
        if (isObj(d)) {
          if (typeof d['content'] === 'string') {
            delta = d['content'];
            if (this.text.length < MAX_PARTIAL_TEXT) {
              this.text = cut(this.text + delta, MAX_PARTIAL_TEXT);
            }
          }
          if (Array.isArray(d['tool_calls'])) for (const t of d['tool_calls']) this.toolDelta(t);
        }
        const fr = choice['finish_reason'];
        if (typeof fr === 'string' && fr !== '') {
          if (fr === 'error') this.fail(undefined);
          else {
            const known = FINISH.get(fr);
            if (known === undefined) this.sawOtherFinish = true;
            else this.finish ??= known;
          }
        }
      }
    }
    const u = chunk['usage'];
    if (isObj(u)) {
      const p = u['prompt_tokens'];
      const c = u['completion_tokens'];
      if (
        Number.isSafeInteger(p) &&
        Number.isSafeInteger(c) &&
        (p as number) >= 0 &&
        (c as number) >= 0
      ) {
        this.usage = { promptTokens: p as number, completionTokens: c as number };
      }
    }
    return delta;
  }

  private fail(err: unknown): void {
    this.partial = true;
    this.finish = 'error';
    if (this.error !== undefined) return;
    let type = 'upstream_stream_error';
    let message = 'The upstream stream failed.';
    const e = isObj(err) ? err : undefined;
    if (e && typeof e['type'] === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(e['type']))
      type = e['type'];
    if (e && typeof e['message'] === 'string')
      message = safeText(e['message'], this.secret, MAX_ERROR_MESSAGE) || message;
    else if (typeof err === 'string')
      message = safeText(err, this.secret, MAX_ERROR_MESSAGE) || message;
    this.error = { type, message };
  }

  private slotFor(t: Record<string, unknown>): Slot {
    const index = t['index'];
    const id = typeof t['id'] === 'string' && t['id'] !== '' ? t['id'] : undefined;
    if (typeof index === 'number' && Number.isInteger(index) && index >= 0) {
      let slot = this.byIndex.get(index);
      // A provider that reuses an index for a second parallel call tells them apart by id.
      if (slot && id !== undefined && slot.rawId !== undefined && slot.rawId !== id)
        slot = undefined;
      if (!slot) {
        slot = this.create(this.byIndex.has(index) ? this.nextKey : index);
        this.byIndex.set(index, slot);
      }
      return slot;
    }
    if (id !== undefined) {
      // A provider without `index`: a new id starts a new call.
      return this.slots.find((s) => s.rawId === id) ?? this.create(this.nextKey);
    }
    return this.last ?? this.create(this.nextKey);
  }

  private create(key: number): Slot {
    if (this.slots.length >= this.maxCalls) {
      throw this.interrupted('too_large', 'The model sent too many tool calls in one message.');
    }
    const slot: Slot = {
      key,
      rawId: undefined,
      name: '',
      args: '',
      argBytes: 0,
      argsSeen: false,
      sawNull: false,
    };
    this.slots.push(slot);
    this.nextKey = Math.max(this.nextKey, key + 1);
    return slot;
  }

  private toolDelta(t: unknown): void {
    if (!isObj(t)) return;
    const slot = this.slotFor(t);
    this.last = slot;
    // Has this call been going on? (decided before this delta is applied)
    const started = slot.rawId !== undefined || slot.argsSeen || slot.args !== '';
    if (typeof t['id'] === 'string' && t['id'] !== '' && slot.rawId === undefined)
      slot.rawId = t['id'].slice(0, 256);
    const fn = t['function'];
    if (!isObj(fn)) return;
    const name = fn['name'];
    if (typeof name === 'string' && name !== '') {
      // A provider that repeats the whole name in every chunk must not double it; one that sends it in
      // pieces (possibly equal ones, before anything else has come) is joined.
      if (!(name === slot.name && started)) slot.name = (slot.name + name).slice(0, 256);
    }
    const a = fn['arguments'];
    let frag: string | undefined;
    if (typeof a === 'string') {
      slot.argsSeen = true;
      slot.sawNull = false;
      frag = a;
    } else if (a === null) {
      slot.sawNull = slot.args === '';
    } else if (a !== undefined) {
      // Not JSON text: an object (a provider that sends the value itself) or something that is no object at
      // all. Kept as JSON, so that parseToolArguments accepts the first and rejects the rest.
      slot.args = '';
      slot.argBytes = 0;
      slot.argsSeen = true;
      slot.sawNull = false;
      frag = JSON.stringify(a);
    }
    if (frag !== undefined) {
      slot.argBytes += byteLength(frag);
      if (slot.argBytes > this.maxArgs) {
        throw this.interrupted(
          'too_large',
          'The arguments of a tool call are larger than the allowed size.',
        );
      }
      slot.args += frag;
    }
  }

  /**
   * The finished tool calls. None when the stream failed, and none after `length` or `content_filter` (the
   * model was cut off: the last call may be incomplete, and a complete one is not worth acting on without
   * the rest). Names that no provider would accept back become INVALID_TOOL_NAME.
   */
  toolCalls(): ToolCall[] {
    if (this.partial || this.finish === 'length' || this.finish === 'content_filter') return [];
    const used = new Set<string>();
    const out: ToolCall[] = [];
    const slots = [...this.slots].sort((a, b) => a.key - b.key);
    for (const s of slots) {
      if (s.name === '' && s.args.trim() === '' && s.rawId === undefined && !s.sawNull) continue; // an empty shell
      let id =
        s.rawId !== undefined && /^[A-Za-z0-9_.:-]{1,128}$/.test(s.rawId) && !used.has(s.rawId)
          ? s.rawId
          : undefined;
      for (let n = out.length; id === undefined; n++) {
        if (!used.has(`call_${n}`)) id = `call_${n}`;
      }
      used.add(id);
      out.push({
        id,
        name: TOOL_NAME_SHAPE.test(s.name) ? s.name : INVALID_TOOL_NAME,
        argsJson: s.args.trim() === '' ? (s.sawNull ? 'null' : '{}') : s.args,
      });
    }
    return out;
  }
}

// ---------------------------------------------------------------- the backend

function metaOf(h: Headers, token: Secret): RelayMeta {
  const get = (name: string): string | undefined => {
    const v = h.get(name);
    if (v === null) return undefined;
    const s = safeText(v, token, 200);
    return s === '' ? undefined : s;
  };
  const attempts = Number(h.get('x-frapto-attempts'));
  const requestId = get('x-frapto-request-id');
  const route = get('x-frapto-route');
  const target = get('x-frapto-target');
  const fallbackReason = get('x-frapto-fallback-reason');
  return {
    ...(requestId !== undefined ? { requestId } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(Number.isInteger(attempts) && attempts >= 0 && attempts <= 1000 ? { attempts } : {}),
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
  };
}

/** Settles like `p`, or rejects with AbortError as soon as `signal` aborts (p is left to finish on its own). */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e instanceof Error ? e : new Error('refresh failed'));
      },
    );
  });
}

function positiveMs(name: string, v: number): number {
  if (!Number.isFinite(v) || v <= 0 || v > MAX_TIMER_MS)
    throw new TypeError(
      `${name} must be a positive number of milliseconds (at most ${MAX_TIMER_MS})`,
    );
  return v;
}

/**
 * The whole client, with the transport passed in. Nothing here reaches for a Node module: the Node entry
 * (chat.ts) supplies `proxyFreeFetch` as the default transport, the browser entry (browser.ts) requires one.
 */
export function createBackendCore(
  initial: RelayConnection,
  opts: RelayBackendOptions & { fetch: typeof fetch },
): ChatBackend {
  const doFetch = opts.fetch;
  const idleMs = positiveMs('idleTimeoutMs', opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
  const limits = opts.limits ?? {};
  const firstByteMs = positiveMs(
    'limits.firstByteTimeoutMs',
    limits.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  );
  const totalMs = positiveMs(
    'limits.totalTimeoutMs',
    limits.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS,
  );
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
  if (!/^[\x20-\x7e]{1,100}$/.test(userAgent))
    throw new TypeError('userAgent must be short printable ASCII');
  const maxArgs = limits.maxToolArgsBytes ?? DEFAULT_MAX_TOOL_ARGS_BYTES;
  const maxCalls = limits.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const sseLimits: SseLimits = {
    ...(limits.maxLineBytes !== undefined ? { maxLineBytes: limits.maxLineBytes } : {}),
    ...(limits.maxEventBytes !== undefined ? { maxEventBytes: limits.maxEventBytes } : {}),
    ...(limits.maxTotalBytes !== undefined ? { maxTotalBytes: limits.maxTotalBytes } : {}),
  };

  // The connection in use. A refresh replaces it for every later call; calls that fail with 401 at the same
  // moment share one refresh instead of each re-discovering.
  let conn = initial;
  let refreshing: Promise<RelayConnection> | undefined;
  const refreshFrom = (stale: RelayConnection): Promise<RelayConnection> => {
    if (conn !== stale) return Promise.resolve(conn); // someone already did
    refreshing ??= opts.refresh!().then(
      (c) => {
        conn = c;
        refreshing = undefined;
        return c;
      },
      (e: unknown) => {
        refreshing = undefined;
        throw e;
      },
    );
    return refreshing;
  };

  async function* stream(
    req: ChatRequest,
    signal: AbortSignal,
  ): AsyncGenerator<ChatEvent, void, undefined> {
    if (signal.aborted) throw abortError();
    const body = buildBody(req);
    if (exceedsBytes(body, MAX_REQUEST_BYTES)) {
      throw new RelayHttpError(
        413,
        'request_too_large',
        'The request is larger than the relay accepts (32 MiB).',
      );
    }

    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    // One timer, armed only while this client is waiting for the relay (for the headers, or for the next
    // read), never while the caller is busy with an event it was handed.
    let fired: StreamInterrupted['reason'] | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number, kind: 'first_byte' | 'idle') => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        fired ??= kind;
        ac.abort();
      }, ms);
    };
    const disarm = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    // The total deadline: its own timer, separate from the one above (which is re-armed at every read) and from
    // the caller's signal (which is the caller stopping). Armed once, when the call starts; it runs while the
    // caller is busy too, so time the consumer spends between two reads counts against the deadline (a consumer
    // that is busy for longer than the deadline gets total_timeout on its next read, even when the answer is
    // already buffered). It runs on setTimeout, i.e. monotonic time that does not advance while the machine is
    // suspended. Cleared as soon as nothing more is read, so it never outlives the answer.
    let totalTimer: ReturnType<typeof setTimeout> | undefined;
    const disarmTotal = () => {
      clearTimeout(totalTimer);
      totalTimer = undefined;
    };
    const totalInterrupted = (partialText = '') =>
      new StreamInterrupted(
        'total_timeout',
        'The relay call took longer than the total time allowed.',
        partialText,
      );
    let waitMs = idleMs;
    const asm = (c: RelayConnection) => new Assembler(c.token, maxArgs, maxCalls);
    let a = asm(conn);

    /** An error answer (the body is read under the idle timer); an abort wins over it. */
    const httpFailure = async (res: Response, c: RelayConnection): Promise<Error> => {
      arm(idleMs, 'idle');
      const e = await httpError(res, c.token);
      disarm();
      return signal.aborted ? abortError() : e;
    };

    try {
      totalTimer = setTimeout(() => {
        fired ??= 'total_timeout';
        ac.abort();
      }, totalMs);
      // not ref'd: a caller that abandons the generator without calling return() must not be kept alive for the
      // rest of the deadline by this timer alone (the idle timer and the socket keep a live call alive)
      totalTimer.unref?.();
      // ---- send (once, and once more after a 401)
      let res: Response;
      let refreshed = false;
      for (;;) {
        const used = conn;
        arm(firstByteMs, 'first_byte');
        try {
          res = await doFetch(`${used.baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: authHeaders(used, userAgent),
            body,
            redirect: 'error',
            signal: ac.signal,
          });
        } catch (e) {
          if (signal.aborted) throw abortError();
          if (fired === 'total_timeout') throw totalInterrupted();
          if (fired !== undefined) {
            throw new StreamInterrupted(fired, 'The relay did not answer in time.');
          }
          throw networkError(e);
        } finally {
          disarm();
        }
        if (res.status !== 401) break;
        if (opts.refresh === undefined || refreshed) throw await httpFailure(res, used);
        await res.body?.cancel().catch(() => undefined);
        refreshed = true;
        // a failure here (the relay is gone) surfaces as it is: no second try. The total deadline ends the
        // wait too (a refresh that never answers must not outlast it).
        try {
          await raceAbort(refreshFrom(used), ac.signal);
        } catch (e) {
          if (signal.aborted) throw abortError();
          if (fired === 'total_timeout') throw totalInterrupted();
          throw e;
        }
        a = asm(conn);
      }
      const secret = conn.token;
      if (!res.ok) throw await httpFailure(res, conn);
      if (!/^text\/event-stream\b/i.test(res.headers.get('content-type') ?? '')) {
        await res.body?.cancel().catch(() => undefined);
        throw new RelayHttpError(
          res.status,
          'invalid_response',
          'The relay answered with something other than an event stream.',
        );
      }
      yield { type: 'meta', meta: metaOf(res.headers, secret) };

      // ---- read
      let sawDone = false;
      const bytes = async function* () {
        if (res.body === null) return;
        const reader = res.body.getReader();
        try {
          for (;;) {
            arm(waitMs, 'idle');
            let r: ReadableStreamReadResult<Uint8Array>;
            try {
              r = await reader.read();
            } finally {
              disarm();
            }
            if (r.done) return;
            yield r.value;
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      };
      try {
        for await (const data of parseSseChunks(bytes(), sseLimits)) {
          const payload = data.trim();
          if (payload === '') continue; // a bare `data:` (an upstream heartbeat the relay passes on)
          if (payload === '[DONE]') {
            sawDone = true;
            break;
          }
          const delta = a.feed(payload);
          if (delta !== '') yield { type: 'text', delta };
          if (a.partial) break; // the relay ends a failed stream itself; nothing after it can be trusted
          // After the real end only the usage chunk and [DONE] are expected: do not wait the whole idle time.
          if (a.complete) waitMs = Math.min(idleMs, TRAILER_WAIT_MS);
        }
      } catch (e) {
        if (signal.aborted) throw abortError();
        // A broken connection after the answer was complete only costs the usage figures. Anything the
        // assembler or the parser found wrong is never excused: it may have left a call half-filled.
        const transportFailure = !(e instanceof StreamInterrupted) && !(e instanceof SseLimitError);
        if (!(a.complete && transportFailure)) {
          if (e instanceof StreamInterrupted) throw e;
          if (e instanceof SseLimitError) {
            throw new StreamInterrupted(
              'too_large',
              'The relay stream is larger than the allowed size.',
              a.text,
            );
          }
          if (fired === 'total_timeout') throw totalInterrupted(a.text);
          if (fired === 'idle')
            throw new StreamInterrupted('idle', 'The relay stopped sending data.', a.text);
          throw new StreamInterrupted(
            'dropped',
            'The connection to the relay broke before the answer was complete.',
            a.text,
          );
        }
      }
      disarmTotal(); // nothing more is read: the answer is as complete as it will get
      if (signal.aborted) throw abortError();

      if (a.partial) {
        yield {
          type: 'done',
          finishReason: 'error',
          toolCalls: [],
          partial: true,
          ...(a.usage ? { usage: a.usage } : {}),
          error: a.error ?? {
            type: 'upstream_stream_error',
            message: 'The upstream stream failed.',
          },
        };
        return;
      }
      if (a.finish === undefined) {
        if (!sawDone) {
          if (fired === 'total_timeout') throw totalInterrupted(a.text);
          throw new StreamInterrupted(
            fired === 'idle' ? 'idle' : 'dropped',
            'The relay stream ended before the answer was complete.',
            a.text,
          );
        }
        // [DONE] but no recognised finish_reason. The relay turns an openai-compatible upstream that simply
        // stopped sending (a clean EOF, no error) into exactly this (chat.go: the stream ends with done()); the
        // gemini and anthropic adapters report such a stop as an error chunk instead. So this is how a truncated
        // answer looks, and a tool call that was being written may be cut off mid-argument. The usage chunk,
        // which providers send only after generation has ended (we always ask for it), shows it was not cut.
        // Residual false positive: a provider that sends neither a finish_reason nor usage.
        if (a.usage !== undefined) {
          const toolCalls = a.toolCalls();
          yield {
            type: 'done',
            finishReason: a.sawOtherFinish ? 'other' : toolCalls.length > 0 ? 'tool_calls' : 'stop',
            toolCalls,
            usage: a.usage,
            partial: false,
          };
          return;
        }
        yield {
          type: 'done',
          finishReason: 'error',
          toolCalls: [],
          partial: true,
          error: {
            type: 'stream_incomplete',
            message: 'The stream ended without a finish reason.',
          },
        };
        return;
      }
      yield {
        type: 'done',
        finishReason: a.finish,
        toolCalls: a.toolCalls(),
        ...(a.usage ? { usage: a.usage } : {}),
        partial: false,
      };
    } finally {
      disarm();
      disarmTotal();
      signal.removeEventListener('abort', onAbort);
      ac.abort(); // closes the connection if the caller stopped early; harmless after a normal end
    }
  }

  return { stream };
}
