// SPDX-License-Identifier: Apache-2.0
// Test-only helper (not exported from index.ts): reads a text/event-stream
// body the way the Relay's clients do. Kept apart from the code under test.

export interface ToolFragment {
  index: number;
  id?: string;
  type?: string;
  function: { name?: string; arguments?: string };
}

export interface ChunkJson {
  object?: string;
  choices: {
    index: number;
    delta: { role?: string; content?: string; tool_calls?: ToolFragment[] };
    finish_reason: string | null;
  }[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  error?: { type: string; message: string };
  frapto?: { partial?: boolean };
}

export interface SseResult {
  /** JSON-decoded `data:` payloads in order (the [DONE] marker is not included). */
  events: ChunkJson[];
  sawDone: boolean;
  /** Set when the connection broke before the stream ended. */
  error?: unknown;
  /** The raw text received, for exact-format assertions. */
  raw: string;
  /** Network reads that delivered data, and how many of them did not end on an event boundary. */
  reads: number;
  splitReads: number;
}

export async function readSse(res: Response): Promise<SseResult> {
  const out: SseResult = { events: [], sawDone: false, raw: '', reads: 0, splitReads: 0 };
  if (!res.body) return out;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.reads++;
      const text = dec.decode(value, { stream: true });
      if (!text.endsWith('\n\n')) out.splitReads++;
      out.raw += text;
    }
  } catch (e) {
    out.error = e;
  }
  for (const block of out.raw.split('\n\n')) {
    if (!block.startsWith('data: ')) continue;
    const data = block.slice('data: '.length);
    if (data === '[DONE]') out.sawDone = true;
    else out.events.push(JSON.parse(data) as ChunkJson);
  }
  return out;
}

/** The assistant text of a chat-completion stream, reassembled from the content deltas. */
export function textOf(sse: SseResult): string {
  return sse.events.flatMap((e) => e.choices.map((c) => c.delta.content ?? '')).join('');
}

/** Every tool-call fragment of the stream, in order. */
export function toolFragments(sse: SseResult): ToolFragment[] {
  return sse.events.flatMap((e) => e.choices.flatMap((c) => c.delta.tool_calls ?? []));
}

/** The arguments string of tool call `index`, reassembled from its fragments. */
export function toolArgs(sse: SseResult, index: number): string {
  return toolFragments(sse)
    .filter((t) => t.index === index)
    .map((t) => t.function.arguments ?? '')
    .join('');
}

export async function jsonOf<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}
