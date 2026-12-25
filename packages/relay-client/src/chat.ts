// SPDX-License-Identifier: Apache-2.0
//
// The streaming chat client: POST <relay>/v1/chat/completions (OpenAI format, relay/internal/server/chat.go)
// and turn the event stream into ChatEvents.
//
// Rules this file keeps (the plan's Task 5 and Global Constraints):
//  - The token is revealed in exactly one place (`authHeaders`) and goes only into `Authorization`. No URL,
//    body, error or log ever holds it; error texts are fixed or scrubbed (`safeText`).
//  - A 401 means the token may have rotated (it does at every relay start): the connection is re-discovered
//    once (`refresh`) and the call is sent once more. A second 401 is an error. Never a loop.
//  - Tool calls are handed out only with a finished answer. A stream that broke, went quiet, broke a cap, or
//    carried an error (`finish_reason: "error"`, `frapto.partial`, an `error` object) never yields a tool call:
//    `done.toolCalls` is [] when `partial`, and an interrupted stream throws instead of yielding `done`.
//  - Stopping because the caller aborted (AbortError) is a different thing from the stream failing
//    (StreamInterrupted: the outcome is unknown, the caller may retry once) and from the relay refusing
//    (RelayHttpError) or being unreachable (RelayNetworkError).
//  - Nothing is buffered without bound (sse.ts caps; tool-call count, per-call arguments and kept text are capped).
//  - http targets (always the loopback relay) bypass any proxy (directFetch.ts); redirects are refused.

import { directFetch, type DirectFetchInit } from './directFetch';
import type { RelayConnection } from './discovery';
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
}

export interface RelayBackendOptions {
  fetch?: typeof fetch;
  /** No byte (not even a comment) for this long ends the call as StreamInterrupted('idle'). Default 90_000. */
  idleTimeoutMs?: number;
  /** Re-discovers the relay after a 401 (the token rotates at every relay start). */
  refresh?: () => Promise<RelayConnection>;
  limits?: ChatLimits;
}

export const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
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

/** C0 (except tab and newline), DEL and C1 controls: an escape sequence in a server's text must not survive. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const TOKEN_SHAPE = /frl_[A-Za-z0-9]{16,}/g;

/**
 * Text that came from the network and may be shown or put in an error: the token (and anything shaped like
 * one) replaced, control characters removed, cut at `max` characters (never in the middle of a surrogate pair).
 */
function safeText(s: string, token: string, max: number): string {
  let out = s;
  if (token.length >= 8) out = out.split(token).join('[redacted]');
  out = out.replace(TOKEN_SHAPE, '[redacted]').replace(CONTROL, '');
  if (out.length > max) {
    out = out.slice(0, max);
    const last = out.charCodeAt(out.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  }
  return out;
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

/** The only place the token is revealed. */
function authHeaders(conn: RelayConnection): Record<string, string> {
  return {
    authorization: `Bearer ${conn.token.reveal()}`,
    'content-type': 'application/json',
    accept: 'text/event-stream',
  };
}

const defaultFetch: typeof fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return url.startsWith('http:')
    ? directFetch(url, init as DirectFetchInit)
    : globalThis.fetch(input, init);
};

const abortError = (): DOMException => new DOMException('The operation was aborted.', 'AbortError');

// ---------------------------------------------------------------- error answers

async function readCapped(res: Response, cap: number): Promise<string | null> {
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
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(parts));
}

async function httpError(res: Response, token: string): Promise<RelayHttpError> {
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
        if (typeof e['type'] === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(e['type'])) {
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
function networkError(e: unknown): RelayNetworkError {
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

/**
 * The arguments of a tool call as an object, or why they are unusable. The stream hands `argsJson` over as the
 * model wrote it (it may be cut off, or not an object); a call whose arguments are not `ok` must not run, and
 * the reason goes back to the model as the tool result. The model's text is never part of `error`.
 */
export function parseToolArguments(argsJson: string): ParsedToolArguments {
  let v: unknown;
  try {
    v = JSON.parse(argsJson);
  } catch {
    return { ok: false, error: 'The arguments are not valid JSON (they may have been cut off).' };
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    return { ok: false, error: 'The arguments must be a JSON object.' };
  }
  return { ok: true, value: v as Record<string, unknown> };
}

// ---------------------------------------------------------------- assembling chunks

interface Slot {
  key: number;
  rawId: string | undefined;
  name: string;
  args: string;
  argBytes: number;
}

type FinishReason = Extract<ChatEvent, { type: 'done' }>['finishReason'];
const FINISH: Record<string, FinishReason> = {
  stop: 'stop',
  tool_calls: 'tool_calls',
  function_call: 'tool_calls',
  length: 'length',
  content_filter: 'content_filter',
  error: 'error',
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

class Assembler {
  text = '';
  finish: FinishReason | undefined;
  usage: Usage | undefined;
  partial = false;
  error: { type: string; message: string } | undefined;
  private slots = new Map<number, Slot>();
  private last: Slot | undefined;
  private nextKey = 0;

  constructor(
    private readonly token: string,
    private readonly maxArgs: number,
    private readonly maxCalls: number,
  ) {}

  private interrupted(reason: StreamInterrupted['reason'], message: string): StreamInterrupted {
    return new StreamInterrupted(reason, message, this.text);
  }

  /** Reads one data payload; returns the text delta it carried ('' if none). */
  feed(data: string): string {
    let chunk: unknown;
    try {
      chunk = JSON.parse(data);
    } catch {
      throw this.interrupted('invalid_data', 'The relay sent data that is not valid JSON.');
    }
    if (!isObj(chunk))
      throw this.interrupted('invalid_data', 'The relay sent an event that is not a JSON object.');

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
            if (this.text.length < MAX_PARTIAL_TEXT)
              this.text += delta.slice(0, MAX_PARTIAL_TEXT - this.text.length);
          }
          if (Array.isArray(d['tool_calls'])) for (const t of d['tool_calls']) this.toolDelta(t);
        }
        const fr = choice['finish_reason'];
        if (typeof fr === 'string' && this.finish === undefined) {
          this.finish = FINISH[fr] ?? 'other';
          if (this.finish === 'error') this.fail(undefined);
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
      message = safeText(e['message'], this.token, MAX_ERROR_MESSAGE) || message;
    else if (typeof err === 'string')
      message = safeText(err, this.token, MAX_ERROR_MESSAGE) || message;
    this.error = { type, message };
  }

  private slotFor(t: Record<string, unknown>): Slot {
    const index = t['index'];
    const id = typeof t['id'] === 'string' && t['id'] !== '' ? t['id'] : undefined;
    let slot: Slot | undefined;
    if (typeof index === 'number' && Number.isInteger(index) && index >= 0) {
      slot = this.slots.get(index);
      if (!slot) slot = this.create(index);
    } else if (id !== undefined) {
      // A provider without `index`: a new id starts a new call.
      for (const s of this.slots.values()) if (s.rawId === id) slot = s;
      if (!slot) slot = this.create(this.nextKey);
    } else {
      slot = this.last ?? this.create(this.nextKey);
    }
    return slot;
  }

  private create(key: number): Slot {
    if (this.slots.size >= this.maxCalls) {
      throw this.interrupted('too_large', 'The model sent too many tool calls in one message.');
    }
    const slot: Slot = { key, rawId: undefined, name: '', args: '', argBytes: 0 };
    this.slots.set(key, slot);
    this.nextKey = Math.max(this.nextKey, key + 1);
    return slot;
  }

  private toolDelta(t: unknown): void {
    if (!isObj(t)) return;
    const slot = this.slotFor(t);
    this.last = slot;
    if (typeof t['id'] === 'string' && t['id'] !== '' && slot.rawId === undefined)
      slot.rawId = t['id'].slice(0, 256);
    const fn = t['function'];
    if (!isObj(fn)) return;
    if (typeof fn['name'] === 'string' && fn['name'] !== '' && fn['name'] !== slot.name) {
      slot.name = (slot.name + fn['name']).slice(0, 256);
    }
    let frag: string | undefined;
    if (typeof fn['arguments'] === 'string') frag = fn['arguments'];
    else if (isObj(fn['arguments'])) {
      // a provider that sends the arguments as an object, not as JSON text: it is the whole value
      slot.args = '';
      slot.argBytes = 0;
      frag = JSON.stringify(fn['arguments']);
    }
    if (frag !== undefined) {
      slot.argBytes += Buffer.byteLength(frag);
      if (slot.argBytes > this.maxArgs) {
        throw this.interrupted(
          'too_large',
          'The arguments of a tool call are larger than the allowed size.',
        );
      }
      slot.args += frag;
    }
  }

  toolCalls(): ToolCall[] {
    if (this.partial) return [];
    const used = new Set<string>();
    const out: ToolCall[] = [];
    const slots = [...this.slots.values()].sort((a, b) => a.key - b.key);
    for (const s of slots) {
      if (s.name === '' && s.args.trim() === '' && s.rawId === undefined) continue; // an empty shell
      let id =
        s.rawId !== undefined && /^[A-Za-z0-9_.:-]{1,128}$/.test(s.rawId) && !used.has(s.rawId)
          ? s.rawId
          : undefined;
      for (let n = out.length; id === undefined; n++) {
        if (!used.has(`call_${n}`)) id = `call_${n}`;
      }
      used.add(id);
      out.push({ id, name: s.name, argsJson: s.args.trim() === '' ? '{}' : s.args });
    }
    return out;
  }
}

// ---------------------------------------------------------------- the backend

function metaOf(h: Headers, token: string): RelayMeta {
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

export function createRelayBackend(
  initial: RelayConnection,
  opts: RelayBackendOptions = {},
): ChatBackend {
  const doFetch = opts.fetch ?? defaultFetch;
  const idleMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const limits = opts.limits ?? {};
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
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
      throw new RelayHttpError(
        413,
        'request_too_large',
        'The request is larger than the relay accepts (32 MiB).',
      );
    }

    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let idleFired = false;
    let waitMs = idleMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        idleFired = true;
        ac.abort();
      }, waitMs);
    };
    const asm = (c: RelayConnection) => new Assembler(c.token.reveal(), maxArgs, maxCalls);
    let a = asm(conn);

    try {
      // ---- send (once, and once more after a 401)
      let res: Response;
      let refreshed = false;
      for (;;) {
        const used = conn;
        touch();
        try {
          res = await doFetch(`${used.baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: authHeaders(used),
            body,
            redirect: 'error',
            signal: ac.signal,
          });
        } catch (e) {
          if (signal.aborted) throw abortError();
          if (idleFired) throw new StreamInterrupted('idle', 'The relay did not answer in time.');
          throw networkError(e);
        }
        if (res.status !== 401) break;
        if (opts.refresh === undefined || refreshed)
          throw await httpError(res, used.token.reveal());
        await res.body?.cancel().catch(() => undefined);
        refreshed = true;
        clearTimeout(timer);
        await refreshFrom(used); // a failure here (the relay is gone) surfaces as it is: no second try
        if (signal.aborted) throw abortError();
        a = asm(conn);
      }
      const token = conn.token.reveal();
      if (!res.ok) {
        const e = await httpError(res, token);
        if (signal.aborted) throw abortError();
        throw e;
      }
      if (!/^text\/event-stream\b/i.test(res.headers.get('content-type') ?? '')) {
        await res.body?.cancel().catch(() => undefined);
        throw new RelayHttpError(
          res.status,
          'invalid_response',
          'The relay answered with something other than an event stream.',
        );
      }
      yield { type: 'meta', meta: metaOf(res.headers, token) };

      // ---- read
      let sawDone = false;
      const bytes = async function* () {
        if (res.body === null) return;
        for await (const c of chunksOf(res.body)) {
          touch();
          yield c;
        }
      };
      try {
        for await (const data of parseSseChunks(bytes(), sseLimits)) {
          if (data.trim() === '[DONE]') {
            sawDone = true;
            break;
          }
          const delta = a.feed(data);
          if (delta !== '') yield { type: 'text', delta };
          if (a.partial) break; // the relay ends a failed stream itself; nothing after it can be trusted
          if (a.finish !== undefined && waitMs !== Math.min(idleMs, TRAILER_WAIT_MS)) {
            waitMs = Math.min(idleMs, TRAILER_WAIT_MS);
            touch();
          }
        }
      } catch (e) {
        if (signal.aborted) throw abortError();
        // A broken connection after the answer was complete only costs the usage figures.
        if (!(a.finish !== undefined && !a.partial)) {
          if (e instanceof StreamInterrupted) throw e;
          if (e instanceof SseLimitError) {
            throw new StreamInterrupted(
              'too_large',
              'The relay stream is larger than the allowed size.',
              a.text,
            );
          }
          if (idleFired)
            throw new StreamInterrupted('idle', 'The relay stopped sending data.', a.text);
          throw new StreamInterrupted(
            'dropped',
            'The connection to the relay broke before the answer was complete.',
            a.text,
          );
        }
      }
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
          throw new StreamInterrupted(
            idleFired ? 'idle' : 'dropped',
            'The relay stream ended before the answer was complete.',
            a.text,
          );
        }
        // [DONE] but no finish_reason: the relay turns an upstream that simply stopped sending (a clean EOF)
        // into a normal end, so this is how a truncated answer looks. Whatever tool call was being written
        // may be cut off mid-argument: it is not handed out, and the answer is reported as partial.
        yield {
          type: 'done',
          finishReason: 'error',
          toolCalls: [],
          partial: true,
          ...(a.usage ? { usage: a.usage } : {}),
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
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      ac.abort(); // closes the connection if the caller stopped early; harmless after a normal end
    }
  }

  return { stream };
}
