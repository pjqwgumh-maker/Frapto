// SPDX-License-Identifier: Apache-2.0
//
// The scripted replies shared by the fake relay and the fake upstream, and the
// OpenAI chat-completion wire format they are rendered in. The streaming shape
// follows what the real relay passes through (relay/internal/server/sse.go and
// chat.go): "data: <json>\n\n" per chunk, "data: [DONE]\n\n" at the end, and
// after a failure in mid-stream one chunk with finish_reason "error" and
// frapto.partial, and no [DONE].

/** How a streamed reply is put on the wire. All off by default. */
export interface StreamOptions {
  /**
   * Send this many data events (the role chunk counts as the first), then keep
   * the connection open and silent until the client leaves, `releaseStalled()`
   * is called, or the server stops. For testing aborts and interrupted streams.
   */
  stallAfterChunks?: number;
  /** Write every event in pieces of this many bytes (may split a multibyte character), one tick apart. */
  fragment?: number;
  /** Wait this long before each event. */
  chunkDelayMs?: number;
}

/** Only the fake relay uses these (a fake upstream ignores them). */
export interface RelayOnly {
  /** An earlier target failed: X-Frapto-Fallback-Reason "<provider>:<class>" and X-Frapto-Attempts 2. */
  fallback?: { provider: string; class: string };
}

/**
 * What a scripted server answers to one chat call.
 *
 * Errors: a real relay never forwards an upstream's status. A provider's 429,
 * 5xx, 401 or timeout reaches the CLI as 503 `all_targets_failed` with
 * `attempts[]`; only a 400 / content filter becomes 400 `bad_request`. So on
 * the fake RELAY `http_error` accepts only the relay's own statuses
 * (400, 404, 413, 502, 503; build them with `relayError`), and refuses the
 * rest when scripted. On the fake UPSTREAM any status is fine: that is how a
 * provider answers. Note the real relay may spend several scripted upstream
 * replies on one client call (its own retries and fallbacks).
 *
 * `afterChunks` counts SSE data events, the role chunk included. The real
 * relay answers only after the first upstream chunk, so on the fake relay
 * `partial_error` needs afterChunks >= 1; `drop` with 0 closes the connection
 * before any response (a relay that was killed).
 */
export type ScriptedReply =
  | ({
      kind: 'text';
      text: string;
      chunks?: number;
      /** Sent as the final `choices: []` chunk only if the request has stream_options.include_usage (always on non-stream). */
      usage?: { prompt: number; completion: number };
    } & StreamOptions &
      RelayOnly)
  | ({
      kind: 'tool_calls';
      /** A string `args` is sent verbatim (so a test can send malformed JSON); anything else is JSON-encoded. */
      calls: { name: string; args: unknown; id?: string }[];
      text?: string;
      usage?: { prompt: number; completion: number };
    } & StreamOptions &
      RelayOnly)
  | { kind: 'http_error'; status: number; body: unknown }
  | { kind: 'drop'; afterChunks: number } // cut the connection (no [DONE])
  | { kind: 'partial_error'; afterChunks: number; message: string } // the relay's finish_reason:"error" + frapto.partial chunk (an upstream just breaks the stream)
  | { kind: 'hang' } // no answer until the client gives up
  | ({
      /**
       * Exactly these bytes as an event stream: a string is written verbatim
       * (include the "data: " and the blank line yourself, or send a ": ping"
       * comment, malformed JSON, a 2 MiB line, a tool call without `index`);
       * an object becomes `data: <json>`. `[DONE]` only if `done`.
       */
      kind: 'raw';
      events: (string | object)[];
      done?: boolean;
    } & StreamOptions);

/** Error replies of the shapes the real relay produces (relay/internal/server/chat.go writeRouteError). */
export type HttpErrorReply = Extract<ScriptedReply, { kind: 'http_error' }>;

export const relayError = {
  /** 503: every upstream attempt failed (429, 5xx, 401/403, timeout ...). `class` is the relay's: rate_limited, auth, server, timeout, ... */
  allTargetsFailed(attempts: { target: string; class: string }[]): HttpErrorReply {
    return {
      kind: 'http_error',
      status: 503,
      body: {
        error: {
          type: 'all_targets_failed',
          message:
            attempts.length === 0
              ? 'no target could be tried (no adapter for the provider type, or no key could be resolved)'
              : 'all targets failed',
          attempts,
        },
      },
    };
  },
  /** 400: the upstream rejected the request (400 or a content filter); the message is the text of the upstream's error body (verbatim, as the provider sent it). */
  badRequest(message = 'upstream rejected the request'): HttpErrorReply {
    return { kind: 'http_error', status: 400, body: { error: { type: 'bad_request', message } } };
  },
  /** 404: the model field matches no route or provider. */
  modelNotFound(): HttpErrorReply {
    return {
      kind: 'http_error',
      status: 404,
      body: { error: { type: 'model_not_found', message: 'unknown model or route' } },
    };
  },
  /** 502: any other failure of the upstream request. */
  upstreamError(): HttpErrorReply {
    return {
      kind: 'http_error',
      status: 502,
      body: { error: { type: 'upstream_error', message: 'upstream request failed' } },
    };
  },
};

/** The statuses a real relay answers with from its chat handler (besides the 401 of its auth check). */
export const RELAY_ERROR_STATUSES: readonly number[] = [400, 404, 413, 502, 503];

export interface RecordedRequest {
  method: string;
  path: string;
  /** Lower-case header names (as Node gives them), values joined with ", ". */
  headers: Record<string, string>;
  /** Parsed JSON, or the raw text when the body is not JSON. */
  body: unknown;
  /**
   * True once the connection closed before the response was finished and the
   * server had not cut it itself: the client (or the relay in front of an
   * upstream) gave up. Not enumerable, so it never shows in a `toEqual`.
   */
  readonly aborted: boolean;
  /** Resolves when the connection of this request closes, for either side. Not enumerable. */
  readonly closed: Promise<void>;
}

export type Usage = { prompt: number; completion: number };

interface Ctx {
  id: string;
  model: string;
  created: number;
}

const TOOL_ARG_FRAGMENTS = 3;
const DEFAULT_TEXT_CHUNKS = 3;

/** Splits `s` into at most `n` non-empty pieces without cutting a code point in half. */
export function splitText(s: string, n: number): string[] {
  const cps = Array.from(s);
  if (cps.length === 0) return [];
  const k = Math.max(1, Math.min(Math.floor(n), cps.length));
  const out: string[] = [];
  let at = 0;
  for (let i = 0; i < k; i++) {
    const end = Math.round(((i + 1) * cps.length) / k);
    out.push(cps.slice(at, end).join(''));
    at = end;
  }
  return out.filter((p) => p !== '');
}

const chunk = (c: Ctx, delta: unknown, finish: string | null = null) => ({
  id: c.id,
  object: 'chat.completion.chunk',
  created: c.created,
  model: c.model,
  choices: [{ index: 0, delta, finish_reason: finish }],
});

function usageObject(u: Usage) {
  return {
    prompt_tokens: u.prompt,
    completion_tokens: u.completion,
    total_tokens: u.prompt + u.completion,
  };
}

let callCounter = 0;
/** A call id that is unique within the process. */
const nextCallId = () => `call_${(++callCounter).toString(36).padStart(4, '0')}`;

function argString(args: unknown): string {
  if (typeof args === 'string') return args;
  return JSON.stringify(args === undefined ? {} : args);
}

/** The chunk objects of a `text` / `tool_calls` reply, in order (without [DONE]). */
export function streamChunks(
  reply: Extract<ScriptedReply, { kind: 'text' | 'tool_calls' }>,
  c: Ctx,
  includeUsage: boolean,
): unknown[] {
  const out: unknown[] = [chunk(c, { role: 'assistant', content: '' })];
  const text = reply.kind === 'text' ? reply.text : (reply.text ?? '');
  const n = reply.kind === 'text' ? (reply.chunks ?? DEFAULT_TEXT_CHUNKS) : DEFAULT_TEXT_CHUNKS;
  for (const piece of splitText(text, n)) out.push(chunk(c, { content: piece }));
  if (reply.kind === 'tool_calls') {
    reply.calls.forEach((call, index) => {
      out.push(
        chunk(c, {
          tool_calls: [
            {
              index,
              id: call.id ?? nextCallId(),
              type: 'function',
              function: { name: call.name, arguments: '' },
            },
          ],
        }),
      );
      for (const frag of splitText(argString(call.args), TOOL_ARG_FRAGMENTS)) {
        out.push(chunk(c, { tool_calls: [{ index, function: { arguments: frag } }] }));
      }
    });
  }
  out.push(chunk(c, {}, reply.kind === 'tool_calls' ? 'tool_calls' : 'stop'));
  if (reply.usage && includeUsage) {
    out.push({
      id: c.id,
      object: 'chat.completion.chunk',
      created: c.created,
      model: c.model,
      choices: [],
      usage: usageObject(reply.usage),
    });
  }
  return out;
}

/**
 * The first `afterChunks` data events of a stream that will not finish: the
 * role chunk, then one content chunk each ("part1", "part2", ...).
 */
export function partialChunks(afterChunks: number, c: Ctx): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < afterChunks; i++) {
    out.push(
      i === 0 ? chunk(c, { role: 'assistant', content: '' }) : chunk(c, { content: `part${i}` }),
    );
  }
  return out;
}

/** The relay's chunk for a stream that failed midway (relay/internal/server/sse.go streamError). */
export function streamErrorChunk(message: string): unknown {
  return {
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: {}, finish_reason: 'error' }],
    error: { type: 'upstream_stream_error', message },
    frapto: { partial: true },
  };
}

/** The non-streaming body of a `text` / `tool_calls` reply. */
export function completionBody(
  reply: Extract<ScriptedReply, { kind: 'text' | 'tool_calls' }>,
  c: Ctx,
): Record<string, unknown> {
  const message: Record<string, unknown> =
    reply.kind === 'text'
      ? { role: 'assistant', content: reply.text }
      : {
          role: 'assistant',
          content: reply.text ?? null,
          tool_calls: reply.calls.map((call) => ({
            id: call.id ?? nextCallId(),
            type: 'function',
            function: { name: call.name, arguments: argString(call.args) },
          })),
        };
  const body: Record<string, unknown> = {
    id: c.id,
    object: 'chat.completion',
    created: c.created,
    model: c.model,
    choices: [
      { index: 0, message, finish_reason: reply.kind === 'tool_calls' ? 'tool_calls' : 'stop' },
    ],
  };
  if (reply.usage) body['usage'] = usageObject(reply.usage);
  return body;
}

export const sseEvent = (data: unknown): string =>
  `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
