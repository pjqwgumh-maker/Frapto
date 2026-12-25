// SPDX-License-Identifier: Apache-2.0
//
// The scripted replies shared by the fake relay and the fake upstream, and the
// OpenAI chat-completion wire format they are rendered in. The streaming shape
// follows what the real relay passes through (relay/internal/server/sse.go and
// chat.go): "data: <json>\n\n" per chunk, "data: [DONE]\n\n" at the end, and
// after a failure in mid-stream one chunk with finish_reason "error" and
// frapto.partial, and no [DONE].

export type ScriptedReply =
  | { kind: 'text'; text: string; chunks?: number; usage?: { prompt: number; completion: number } }
  | {
      kind: 'tool_calls';
      /** A string `args` is sent verbatim (so a test can send malformed JSON); anything else is JSON-encoded. */
      calls: { name: string; args: unknown; id?: string }[];
      text?: string;
      usage?: { prompt: number; completion: number };
    }
  | { kind: 'http_error'; status: number; body: unknown }
  | { kind: 'drop'; afterChunks: number } // cut the connection (no [DONE])
  | { kind: 'partial_error'; afterChunks: number; message: string } // the relay's finish_reason:"error" + frapto.partial chunk
  | { kind: 'hang' }; // no answer until the client gives up

export interface RecordedRequest {
  method: string;
  path: string;
  /** Lower-case header names (as Node gives them), values joined with ", ". */
  headers: Record<string, string>;
  /** Parsed JSON, or the raw text when the body is not JSON. */
  body: unknown;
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
  if (reply.usage) {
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
