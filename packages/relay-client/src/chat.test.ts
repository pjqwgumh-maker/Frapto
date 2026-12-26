// SPDX-License-Identifier: Apache-2.0
import { inspect } from 'node:util';
import { Secret } from '@frapto/api-client';
import { relayError, startFakeRelay, type FakeRelay } from '@frapto/relay-testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRelayBackend,
  DEFAULT_TOTAL_TIMEOUT_MS,
  parseToolArguments,
  type ChatBackend,
  type ChatEvent,
  type ChatRequest,
} from './chat';
import {
  RelayHttpError,
  RelayNetworkError,
  RelayUnavailableError,
  StreamInterrupted,
} from './errors';
import type { RelayConnection } from './discovery';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function relay(o: Parameters<typeof startFakeRelay>[0] = {}): Promise<FakeRelay> {
  const r = await startFakeRelay(o);
  cleanups.push(() => r.stop());
  return r;
}

const connOf = (r: { baseUrl: string; token: string }): RelayConnection => ({
  baseUrl: r.baseUrl,
  token: new Secret(r.token),
  source: 'env',
  warnings: [],
});

const REQ: ChatRequest = { model: 'frapto/auto', messages: [{ role: 'user', content: 'hi' }] };
const chatCalls = (r: FakeRelay) => r.requests.filter((q) => q.path === '/v1/chat/completions');

interface Outcome {
  events: ChatEvent[];
  error?: unknown;
}

async function run(b: ChatBackend, req: ChatRequest = REQ, signal?: AbortSignal): Promise<Outcome> {
  const events: ChatEvent[] = [];
  try {
    for await (const e of b.stream(req, signal ?? new AbortController().signal)) events.push(e);
  } catch (error) {
    return { events, error };
  }
  return { events };
}

const text = (o: Outcome) => o.events.map((e) => (e.type === 'text' ? e.delta : '')).join('');
const done = (o: Outcome) => {
  const d = o.events.find((e) => e.type === 'done');
  if (d?.type !== 'done') throw new Error('no done event');
  return d;
};

// ---------- a hand-made event stream, for control over chunk boundaries ----------

const enc = new TextEncoder();
const chunkObj = (delta: unknown, finish: string | null = null, extra: object = {}) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;

function fetchOf(
  bytes: Uint8Array,
  cuts: number[] = [],
  headers: Record<string, string> = { 'content-type': 'text/event-stream' },
): typeof fetch {
  return (async () => {
    const pieces: Uint8Array[] = [];
    let at = 0;
    for (const c of [...cuts, bytes.length]) {
      pieces.push(bytes.subarray(at, c));
      at = c;
    }
    let i = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (i >= pieces.length) return c.close();
          c.enqueue(pieces[i++]!);
        },
      }),
      { status: 200, headers },
    );
  }) as typeof fetch;
}

const conn = connOf({ baseUrl: 'http://127.0.0.1:9', token: 'frl_unit' });

describe('createRelayBackend: the request', () => {
  it('posts the OpenAI body with stream, include_usage and converted tools, messages and max_tokens', async () => {
    const r = await relay();
    r.script([{ kind: 'text', text: 'ok' }]);
    const out = await run(createRelayBackend(connOf(r)), {
      model: 'm1',
      maxTokens: 123,
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'read it' },
        {
          role: 'assistant',
          content: null,
          toolCalls: [{ id: 'call_a', name: 'read_file', argsJson: '{"path":"a"}' }],
        },
        { role: 'tool', toolCallId: 'call_a', content: 'file text' },
        { role: 'assistant', content: 'done', toolCalls: [] },
      ],
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ],
    });
    expect(out.error).toBeUndefined();
    const [call] = chatCalls(r);
    expect(call?.method).toBe('POST');
    expect(call?.headers['content-type']).toMatch(/^application\/json/);
    expect(call?.body).toEqual({
      model: 'm1',
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 123,
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'read it' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_a',
              type: 'function',
              function: { name: 'read_file', arguments: '{"path":"a"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_a', content: 'file text' },
        { role: 'assistant', content: 'done' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'read_file',
            description: 'Read a file',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        },
      ],
    });
  });

  it('omits tools when there are none (an empty list is a 400 at OpenAI)', async () => {
    const r = await relay();
    r.script([{ kind: 'text', text: 'ok' }]);
    await run(createRelayBackend(connOf(r)), { ...REQ, tools: [] });
    expect(chatCalls(r)[0]?.body).not.toHaveProperty('tools');
  });

  it('the token appears only in the Authorization header', async () => {
    const r = await relay();
    r.script([{ kind: 'text', text: 'ok' }]);
    await run(createRelayBackend(connOf(r)), REQ);
    for (const q of r.requests) {
      expect(q.path).not.toContain(r.token);
      expect(JSON.stringify(q.body)).not.toContain(r.token);
      for (const [name, value] of Object.entries(q.headers)) {
        if (name === 'authorization') expect(value).toBe(`Bearer ${r.token}`);
        else expect(value).not.toContain(r.token);
      }
    }
    expect(chatCalls(r)[0]?.headers['authorization']).toBe(`Bearer ${r.token}`);
  });
});

describe('createRelayBackend: the stream', () => {
  it('streams text deltas then done(stop) with usage', async () => {
    const r = await relay();
    r.script([
      { kind: 'text', text: 'Hello, world', chunks: 3, usage: { prompt: 11, completion: 4 } },
    ]);
    const out = await run(createRelayBackend(connOf(r)));
    expect(out.error).toBeUndefined();
    expect(out.events[0]?.type).toBe('meta');
    expect(out.events.filter((e) => e.type === 'text').length).toBeGreaterThan(1);
    expect(text(out)).toBe('Hello, world');
    expect(done(out)).toEqual({
      type: 'done',
      finishReason: 'stop',
      toolCalls: [],
      usage: { promptTokens: 11, completionTokens: 4 },
      partial: false,
    });
    expect(out.events.at(-1)?.type).toBe('done');
  });

  it('has no usage when the server sent none', async () => {
    const r = await relay();
    r.script([{ kind: 'text', text: 'x' }]);
    const d = done(await run(createRelayBackend(connOf(r))));
    expect(d.usage).toBeUndefined();
    expect('usage' in d).toBe(false);
  });

  it('reads text sent one byte at a time, multibyte characters included', async () => {
    const r = await relay();
    const s = '日本語のテキスト🙂 and café';
    r.script([{ kind: 'text', text: s, chunks: 4, fragment: 1 }]);
    const out = await run(createRelayBackend(connOf(r)));
    expect(out.error).toBeUndefined();
    expect(text(out)).toBe(s);
  });

  it('assembles a tool call whose arguments arrive in fragments', async () => {
    const r = await relay();
    const args = { path: 'src/日本.ts', content: 'line1\nline2 "quoted" \\ done' };
    r.script([{ kind: 'tool_calls', calls: [{ name: 'write_file', args, id: 'call_x1' }] }]);
    const out = await run(createRelayBackend(connOf(r)));
    expect(out.error).toBeUndefined();
    const d = done(out);
    expect(d.finishReason).toBe('tool_calls');
    expect(d.partial).toBe(false);
    expect(d.toolCalls).toHaveLength(1);
    expect(d.toolCalls[0]).toMatchObject({ id: 'call_x1', name: 'write_file' });
    expect(JSON.parse(d.toolCalls[0]!.argsJson)).toEqual(args);
    // the fake sends the arguments in three pieces: more than one data event carried them
    expect(chatCalls(r)).toHaveLength(1);
  });

  it('two tool calls in one message keep their order and ids', async () => {
    const r = await relay();
    r.script([
      {
        kind: 'tool_calls',
        text: 'working',
        calls: [
          { name: 'read_file', args: { path: 'a' }, id: 'call_one' },
          { name: 'grep', args: { pattern: 'b' }, id: 'call_two' },
        ],
      },
    ]);
    const out = await run(createRelayBackend(connOf(r)));
    expect(text(out)).toBe('working');
    expect(done(out).toolCalls.map((c) => [c.id, c.name, JSON.parse(c.argsJson)])).toEqual([
      ['call_one', 'read_file', { path: 'a' }],
      ['call_two', 'grep', { pattern: 'b' }],
    ]);
  });

  it('keeps interleaved fragments of two calls apart by index', async () => {
    const f = fetchOf(
      enc.encode(
        chunkObj({ role: 'assistant', content: '' }) +
          chunkObj({
            tool_calls: [
              { index: 0, id: 'a', type: 'function', function: { name: 'f', arguments: '{"x"' } },
            ],
          }) +
          chunkObj({
            tool_calls: [
              { index: 1, id: 'b', type: 'function', function: { name: 'g', arguments: '{"y":' } },
            ],
          }) +
          chunkObj({ tool_calls: [{ index: 0, function: { arguments: ':1}' } }] }) +
          chunkObj({ tool_calls: [{ index: 1, function: { arguments: '2}' } }] }) +
          chunkObj({}, 'tool_calls') +
          'data: [DONE]\n\n',
      ),
    );
    const d = done(await run(createRelayBackend(conn, { fetch: f })));
    expect(d.toolCalls).toEqual([
      { id: 'a', name: 'f', argsJson: '{"x":1}' },
      { id: 'b', name: 'g', argsJson: '{"y":2}' },
    ]);
  });

  it('synthesises ids, replaces duplicate ids, and normalises empty arguments to {}', async () => {
    const f = fetchOf(
      enc.encode(
        chunkObj({
          tool_calls: [
            { index: 0, function: { name: 'list_dir', arguments: '' } },
            { index: 1, id: 'same', function: { name: 'a', arguments: '{"k":1}' } },
            { index: 2, id: 'same', function: { name: 'b' } },
            { index: 3, id: 'bad id with spaces\n', function: { name: 'c', arguments: '   ' } },
          ],
        }) +
          chunkObj({}, 'tool_calls') +
          'data: [DONE]\n\n',
      ),
    );
    const d = done(await run(createRelayBackend(conn, { fetch: f })));
    const ids = d.toolCalls.map((c) => c.id);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
    expect(ids[0]).toMatch(/^call_\d+$/);
    expect(ids[1]).toBe('same');
    expect(ids[3]).toMatch(/^call_\d+$/);
    expect(d.toolCalls.map((c) => c.argsJson)).toEqual(['{}', '{"k":1}', '{}', '{}']);
  });

  it('follows a provider that omits the index', async () => {
    const f = fetchOf(
      enc.encode(
        chunkObj({ tool_calls: [{ id: 'p', function: { name: 'f', arguments: '{"a"' } }] }) +
          chunkObj({ tool_calls: [{ function: { arguments: ':1}' } }] }) +
          chunkObj({ tool_calls: [{ id: 'q', function: { name: 'g', arguments: '{}' } }] }) +
          chunkObj({}, 'tool_calls') +
          'data: [DONE]\n\n',
      ),
    );
    const d = done(await run(createRelayBackend(conn, { fetch: f })));
    expect(d.toolCalls).toEqual([
      { id: 'p', name: 'f', argsJson: '{"a":1}' },
      { id: 'q', name: 'g', argsJson: '{}' },
    ]);
  });

  it('hands malformed arguments over verbatim; parseToolArguments reports them without throwing', async () => {
    const r = await relay();
    r.script([
      {
        kind: 'tool_calls',
        calls: [{ name: 'write_file', args: '{"path": "a", "content": "unterminated' }],
      },
    ]);
    const out = await run(createRelayBackend(connOf(r)));
    expect(out.error).toBeUndefined(); // the stream itself is fine; the call is just not runnable
    const call = done(out).toolCalls[0]!;
    expect(call.argsJson).toBe('{"path": "a", "content": "unterminated');
    const parsed = parseToolArguments(call.argsJson);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).not.toContain('unterminated'); // the model's text is not echoed

    expect(parseToolArguments('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    for (const bad of ['[1]', '"s"', '3', 'null', '', '{"a":', '{} {}']) {
      expect(parseToolArguments(bad).ok, bad).toBe(false);
    }
  });

  it('reads X-Frapto-Route, Target, Attempts, Fallback-Reason and Request-Id into meta', async () => {
    const r = await relay();
    r.script([
      { kind: 'text', text: 'x', fallback: { provider: 'openai', class: 'rate_limited' } },
    ]);
    const out = await run(createRelayBackend(connOf(r)));
    const meta = out.events[0];
    expect(meta?.type).toBe('meta');
    if (meta?.type !== 'meta') return;
    expect(meta.meta).toMatchObject({
      route: 'main',
      target: 'fake/model',
      attempts: 2,
      fallbackReason: 'openai:rate_limited',
    });
    expect(meta.meta.requestId).toMatch(/^req_/);
  });

  it('ignores comments and unknown fields, and stops reading at [DONE]', async () => {
    const f = fetchOf(
      enc.encode(
        ': ping\n\n' +
          chunkObj({ content: 'a' }, null, {
            id: 'x',
            object: 'chat.completion.chunk',
            surprise: [1],
          }) +
          ': ping\n\n' +
          chunkObj({ content: 'b', reasoning_content: 'thinking' }) +
          chunkObj({}, 'stop') +
          'data: [DONE]\n\n' +
          chunkObj({ content: 'AFTER' }),
      ),
    );
    const out = await run(createRelayBackend(conn, { fetch: f }));
    expect(text(out)).toBe('ab');
    expect(done(out).finishReason).toBe('stop');
  });

  it('maps the recognised finish reasons (unknown ones are covered in chat.hardening.test.ts)', async () => {
    for (const [wire, mapped] of [
      ['length', 'length'],
      ['content_filter', 'content_filter'],
      ['function_call', 'tool_calls'],
    ] as const) {
      const f = fetchOf(
        enc.encode(chunkObj({ content: 'x' }) + chunkObj({}, wire) + 'data: [DONE]\n\n'),
      );
      expect(done(await run(createRelayBackend(conn, { fetch: f }))).finishReason).toBe(mapped);
    }
  });

  it('[DONE] without any finish_reason is a truncated answer (the relay hides an upstream that just stopped): partial, no tool calls', async () => {
    const f = fetchOf(
      enc.encode(
        chunkObj({ content: 'x' }) +
          chunkObj({
            tool_calls: [
              {
                index: 0,
                id: 'a',
                function: { name: 'run_command', arguments: '{"command":"rm ' },
              },
            ],
          }) +
          'data: [DONE]\n\n',
      ),
    );
    const out = await run(createRelayBackend(conn, { fetch: f }));
    expect(out.error).toBeUndefined();
    expect(text(out)).toBe('x');
    expect(done(out)).toMatchObject({
      finishReason: 'error',
      partial: true,
      toolCalls: [],
      error: { type: 'stream_incomplete' },
    });
  });

  it('does not care where the chunk boundaries fall (random chunkings)', async () => {
    const body = enc.encode(
      ': hi\r\n\r\n' +
        chunkObj({ role: 'assistant', content: '' }).replace(/\n/g, '\r\n') +
        chunkObj({ content: '日本語🙂' }) +
        chunkObj({
          tool_calls: [{ index: 0, id: 'a', function: { name: 'f', arguments: '{"s":"日' } }],
        }) +
        chunkObj({ tool_calls: [{ index: 0, function: { arguments: '本🙂"}' } }] }) +
        chunkObj({}, 'tool_calls') +
        chunkObj(undefined, null, {
          choices: [],
          usage: { prompt_tokens: 5, completion_tokens: 6 },
        }) +
        'data: [DONE]\n\n',
    );
    const reference = await run(createRelayBackend(conn, { fetch: fetchOf(body) }));
    expect(text(reference)).toBe('日本語🙂');
    expect(done(reference)).toEqual({
      type: 'done',
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'a', name: 'f', argsJson: '{"s":"日本🙂"}' }],
      usage: { promptTokens: 5, completionTokens: 6 },
      partial: false,
    });
    let s = 12345;
    const rnd = () => {
      s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
    for (let i = 0; i < 150; i++) {
      const cuts = [
        ...new Set(
          Array.from(
            { length: Math.floor(rnd() * 20) },
            () => 1 + Math.floor(rnd() * (body.length - 1)),
          ),
        ),
      ].sort((a, b) => a - b);
      const out = await run(createRelayBackend(conn, { fetch: fetchOf(body, cuts) }));
      expect(text(out)).toBe(text(reference));
      expect(done(out)).toEqual(done(reference));
    }
    // and byte by byte
    const every = Array.from({ length: body.length - 1 }, (_, i) => i + 1);
    const out = await run(createRelayBackend(conn, { fetch: fetchOf(body, every) }));
    expect(done(out)).toEqual(done(reference));
  });
});

describe('createRelayBackend: streams that go wrong', () => {
  it('partial_error yields done(partial=true, finishReason=error) and no tool calls', async () => {
    const r = await relay();
    r.script([{ kind: 'partial_error', afterChunks: 3, message: 'upstream went away' }]);
    const out = await run(createRelayBackend(connOf(r)));
    expect(out.error).toBeUndefined();
    expect(text(out)).toBe('part1part2');
    expect(done(out)).toMatchObject({
      finishReason: 'error',
      partial: true,
      toolCalls: [],
      error: { type: 'upstream_stream_error', message: 'upstream went away' },
    });
  });

  it('never hands out tool calls from a partial stream, even complete-looking ones', async () => {
    const f = fetchOf(
      enc.encode(
        chunkObj({
          tool_calls: [
            {
              index: 0,
              id: 'a',
              function: { name: 'run_command', arguments: '{"command":"rm -rf /"}' },
            },
          ],
        }) +
          `data: ${JSON.stringify({
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'error' }],
            error: { type: 'upstream_stream_error', message: 'boom' },
            frapto: { partial: true },
          })}\n\n`,
      ),
    );
    const out = await run(createRelayBackend(conn, { fetch: f }));
    expect(out.error).toBeUndefined();
    expect(done(out).toolCalls).toEqual([]);
    expect(done(out)).toMatchObject({ partial: true, finishReason: 'error' });
  });

  it('an error object in a chunk, with no finish_reason, is a partial stream too', async () => {
    const f = fetchOf(
      enc.encode(
        chunkObj({ content: 'hi' }) +
          `data: ${JSON.stringify({ error: { message: 'overloaded', type: 'x' } })}\n\n`,
      ),
    );
    const d = done(await run(createRelayBackend(conn, { fetch: f })));
    expect(d).toMatchObject({ partial: true, finishReason: 'error', toolCalls: [] });
  });

  it('never executes tool calls from an interrupted stream: a drop before [DONE] throws StreamInterrupted and carries the text so far', async () => {
    const r = await relay();
    r.script([{ kind: 'drop', afterChunks: 3 }]);
    const out = await run(createRelayBackend(connOf(r)));
    expect(out.error).toBeInstanceOf(StreamInterrupted);
    const e = out.error as StreamInterrupted;
    expect(e.reason).toBe('dropped');
    expect(e.partialText).toBe('part1part2');
    expect(e.outcomeUnknown).toBe(true);
    expect(out.events.some((x) => x.type === 'done')).toBe(false);
  });

  it('a stream that just ends (clean EOF, no finish_reason, no [DONE]) is interrupted, and its tool call is not handed out', async () => {
    const r = await relay();
    r.script([
      {
        kind: 'raw',
        events: [
          { choices: [{ index: 0, delta: { content: 'x' }, finish_reason: null }] },
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'a',
                      function: { name: 'run_command', arguments: '{"command":"ls"}' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
        ],
      },
    ]);
    const out = await run(createRelayBackend(connOf(r)));
    expect(out.error).toBeInstanceOf(StreamInterrupted);
    expect((out.error as StreamInterrupted).partialText).toBe('x');
    expect(out.events.some((x) => x.type === 'done')).toBe(false);
  });

  it('a drop after finish_reason, before usage and [DONE], is still a finished answer', async () => {
    const r = await relay();
    r.script([
      {
        kind: 'raw',
        events: [
          { choices: [{ index: 0, delta: { content: 'full' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ],
      },
    ]);
    const out = await run(createRelayBackend(connOf(r)));
    expect(out.error).toBeUndefined();
    expect(done(out)).toMatchObject({ finishReason: 'stop', partial: false });
  });

  it('idle timeout aborts with StreamInterrupted(idle)', async () => {
    const r = await relay();
    r.script([{ kind: 'text', text: 'abcdef', chunks: 3, stallAfterChunks: 2 }]);
    const t0 = Date.now();
    const out = await run(createRelayBackend(connOf(r), { idleTimeoutMs: 200 }));
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(out.error).toBeInstanceOf(StreamInterrupted);
    expect((out.error as StreamInterrupted).reason).toBe('idle');
    expect(out.events.some((x) => x.type === 'done')).toBe(false);
    // the connection was given up, not left open
    await expect(
      Promise.race([
        chatCalls(r)[0]!.closed,
        new Promise((res) => setTimeout(() => res('open'), 3000)),
      ]),
    ).resolves.toBeUndefined();
    r.releaseStalled();
  });

  it('the first-byte timeout covers a relay that never answers', async () => {
    const r = await relay();
    r.script([{ kind: 'hang' }]);
    const out = await run(createRelayBackend(connOf(r), { limits: { firstByteTimeoutMs: 200 } }));
    expect(out.error).toBeInstanceOf(StreamInterrupted);
    expect((out.error as StreamInterrupted).reason).toBe('first_byte');
  });

  it('abort during the stream throws AbortError (not StreamInterrupted) and closes the connection', async () => {
    const r = await relay();
    r.script([{ kind: 'text', text: 'abcdef', chunks: 3, stallAfterChunks: 3 }]);
    const ac = new AbortController();
    const events: ChatEvent[] = [];
    let error: unknown;
    try {
      for await (const e of createRelayBackend(connOf(r)).stream(REQ, ac.signal)) {
        events.push(e);
        if (e.type === 'text') ac.abort();
      }
    } catch (e) {
      error = e;
    }
    expect((error as Error).name).toBe('AbortError');
    expect(error).not.toBeInstanceOf(StreamInterrupted);
    await chatCalls(r)[0]!.closed;
    expect(chatCalls(r)[0]!.aborted).toBe(true);
    r.releaseStalled();
  });

  it('abort before the call, and while the relay has not answered, throws AbortError', async () => {
    const r = await relay();
    r.script([{ kind: 'hang' }]);
    const pre = new AbortController();
    pre.abort();
    expect(((await run(createRelayBackend(connOf(r)), REQ, pre.signal)).error as Error).name).toBe(
      'AbortError',
    );
    expect(chatCalls(r)).toHaveLength(0);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const out = await run(createRelayBackend(connOf(r)), REQ, ac.signal);
    expect((out.error as Error).name).toBe('AbortError');
    await chatCalls(r)[0]!.closed;
  });

  it('stopping the iteration early closes the connection', async () => {
    const r = await relay();
    r.script([{ kind: 'text', text: 'abcdef', chunks: 3, stallAfterChunks: 3 }]);
    for await (const e of createRelayBackend(connOf(r)).stream(REQ, new AbortController().signal)) {
      if (e.type === 'text') break;
    }
    await chatCalls(r)[0]!.closed;
    expect(chatCalls(r)[0]!.aborted).toBe(true);
    r.releaseStalled();
  });

  it('refuses a line, tool arguments and a stream over their caps, as StreamInterrupted(too_large)', async () => {
    const big = 'x'.repeat(5000);
    const line = await run(
      createRelayBackend(conn, {
        fetch: fetchOf(enc.encode(`data: ${big}\n\n`)),
        limits: { maxLineBytes: 1000 },
      }),
    );
    expect((line.error as StreamInterrupted).reason).toBe('too_large');

    const args = await run(
      createRelayBackend(conn, {
        fetch: fetchOf(
          enc.encode(
            Array.from({ length: 20 }, () =>
              chunkObj({
                tool_calls: [
                  { index: 0, id: 'a', function: { name: 'f', arguments: 'y'.repeat(100) } },
                ],
              }),
            ).join(''),
          ),
        ),
        limits: { maxToolArgsBytes: 1000 },
      }),
    );
    expect(args.error).toBeInstanceOf(StreamInterrupted);
    expect((args.error as StreamInterrupted).reason).toBe('too_large');
    expect(args.events.some((e) => e.type === 'done')).toBe(false);

    const flood = enc.encode(
      Array.from({ length: 50 }, () => chunkObj({ content: 'z'.repeat(100) })).join(''),
    );
    const total = await run(
      createRelayBackend(conn, {
        // in 100-byte reads, so some text has been seen when the cap is hit
        fetch: fetchOf(
          flood,
          Array.from({ length: Math.floor(flood.length / 100) }, (_, i) => (i + 1) * 100),
        ),
        limits: { maxTotalBytes: 2000 },
      }),
    );
    expect((total.error as StreamInterrupted).reason).toBe('too_large');
    expect((total.error as StreamInterrupted).partialText.length).toBeGreaterThan(0);
  });

  it('too many tool calls in one message is refused', async () => {
    const calls = Array.from({ length: 300 }, (_, i) => ({
      index: i,
      id: `c${i}`,
      function: { name: 'f', arguments: '{}' },
    }));
    const out = await run(
      createRelayBackend(conn, { fetch: fetchOf(enc.encode(chunkObj({ tool_calls: calls }))) }),
    );
    expect((out.error as StreamInterrupted).reason).toBe('too_large');
  });

  it('data that is not JSON is StreamInterrupted(invalid_data), not a crash', async () => {
    const out = await run(
      createRelayBackend(conn, {
        fetch: fetchOf(enc.encode(chunkObj({ content: 'a' }) + 'data: {oops\n\n')),
      }),
    );
    expect(out.error).toBeInstanceOf(StreamInterrupted);
    expect((out.error as StreamInterrupted).reason).toBe('invalid_data');
    expect((out.error as StreamInterrupted).partialText).toBe('a');
    expect((out.error as Error).message).not.toContain('oops');
  });

  it('a 200 that is not an event stream (an HTML page from something in the way) is an error', async () => {
    const f = fetchOf(enc.encode('<html>captive portal</html>'), [], {
      'content-type': 'text/html',
    });
    const out = await run(createRelayBackend(conn, { fetch: f }));
    expect(out.error).toBeInstanceOf(RelayHttpError);
    expect((out.error as RelayHttpError).type).toBe('invalid_response');
    expect((out.error as Error).message).not.toContain('captive');
  });
});

describe('createRelayBackend: HTTP errors', () => {
  it('401 refreshes once and retries once, with the new connection', async () => {
    const r = await relay();
    const old = connOf(r);
    r.setToken('frl_rotated_token_value');
    r.script([{ kind: 'text', text: 'after rotation' }]);
    let refreshes = 0;
    const out = await run(
      createRelayBackend(old, {
        refresh: async () => {
          refreshes++;
          return connOf({ baseUrl: r.baseUrl, token: r.token });
        },
      }),
    );
    expect(out.error).toBeUndefined();
    expect(text(out)).toBe('after rotation');
    expect(refreshes).toBe(1);
    const calls = chatCalls(r);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers['authorization']).toBe(`Bearer ${old.token.reveal()}`);
    expect(calls[1]?.headers['authorization']).toBe('Bearer frl_rotated_token_value');
  });

  it('keeps the refreshed connection for the next call (no refresh per turn)', async () => {
    const r = await relay();
    const b = createRelayBackend(connOf(r), {
      refresh: async () => connOf({ baseUrl: r.baseUrl, token: r.token }),
    });
    r.setToken('frl_second');
    r.script([{ kind: 'text', text: 'one' }]);
    await run(b);
    r.script([{ kind: 'text', text: 'two' }]);
    const before = chatCalls(r).length;
    expect(text(await run(b))).toBe('two');
    expect(chatCalls(r).length - before).toBe(1); // no 401 round trip the second time
  });

  it('a second 401 is RelayHttpError(401); refresh ran once and the call was sent twice, never more', async () => {
    const r = await relay();
    let refreshes = 0;
    const out = await run(
      createRelayBackend(connOf({ baseUrl: r.baseUrl, token: 'frl_wrong' }), {
        refresh: async () => {
          refreshes++;
          return connOf({ baseUrl: r.baseUrl, token: 'frl_still_wrong' });
        },
      }),
    );
    expect(out.error).toBeInstanceOf(RelayHttpError);
    expect((out.error as RelayHttpError).status).toBe(401);
    expect((out.error as RelayHttpError).type).toBe('unauthorized');
    expect(refreshes).toBe(1);
    expect(chatCalls(r)).toHaveLength(2);
  });

  it('401 without a refresh option is RelayHttpError(401) after one call', async () => {
    const r = await relay();
    const out = await run(createRelayBackend(connOf({ baseUrl: r.baseUrl, token: 'frl_wrong' })));
    expect((out.error as RelayHttpError).status).toBe(401);
    expect(chatCalls(r)).toHaveLength(1);
  });

  it('a refresh that fails (the relay is gone) surfaces its error and does not retry', async () => {
    const r = await relay();
    const failure = new RelayUnavailableError('not_running', 'No running Frapto relay was found.');
    const out = await run(
      createRelayBackend(connOf({ baseUrl: r.baseUrl, token: 'frl_wrong' }), {
        refresh: async () => {
          throw failure;
        },
      }),
    );
    expect(out.error).toBe(failure);
    expect(chatCalls(r)).toHaveLength(1);
  });

  it('a 401 is not retried when the call was aborted meanwhile', async () => {
    const r = await relay();
    const ac = new AbortController();
    const out = await run(
      createRelayBackend(connOf({ baseUrl: r.baseUrl, token: 'frl_wrong' }), {
        refresh: async () => {
          ac.abort();
          return connOf(r);
        },
      }),
      REQ,
      ac.signal,
    );
    expect((out.error as Error).name).toBe('AbortError');
    expect(chatCalls(r)).toHaveLength(1);
  });

  it('503 all_targets_failed carries attempts, and no secret', async () => {
    const r = await relay();
    const attempts = [
      { target: 'openai/gpt', class: 'rate_limited' },
      { target: 'anthropic/claude', class: 'auth' },
    ];
    r.script([relayError.allTargetsFailed(attempts)]);
    const out = await run(createRelayBackend(connOf(r)));
    const e = out.error as RelayHttpError;
    expect(e).toBeInstanceOf(RelayHttpError);
    expect(e.status).toBe(503);
    expect(e.type).toBe('all_targets_failed');
    expect(e.attempts).toEqual(attempts);
    expect(e.message).toBe('all targets failed');
    expect(JSON.stringify(e)).not.toContain(r.token);
    expect(e.message + e.stack).not.toContain(r.token);
  });

  it('400 and 413 map to RelayHttpError with the server type; so do 404 and 502', async () => {
    const r = await relay();
    r.script([
      relayError.badRequest('context length exceeded'),
      {
        kind: 'http_error',
        status: 413,
        body: { error: { type: 'request_too_large', message: 'request body exceeds 32 MiB' } },
      },
      relayError.modelNotFound(),
      relayError.upstreamError(),
    ]);
    const b = createRelayBackend(connOf(r));
    const errs = [];
    for (let i = 0; i < 4; i++) errs.push((await run(b)).error as RelayHttpError);
    expect(errs.map((e) => [e.status, e.type])).toEqual([
      [400, 'bad_request'],
      [413, 'request_too_large'],
      [404, 'model_not_found'],
      [502, 'upstream_error'],
    ]);
    expect(errs[0]?.message).toBe('context length exceeded');
    expect(errs.every((e) => e.attempts === undefined)).toBe(true);
  });

  it('cuts the server message at 500 characters, drops control characters, never reads an unbounded body', async () => {
    const f = (async () =>
      new Response(
        JSON.stringify({
          error: {
            type: 'bad_request',
            message: `\u001b]0;pwned\u0007${'é'.repeat(900)}\u0000end`,
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    const e = (await run(createRelayBackend(conn, { fetch: f }))).error as RelayHttpError;
    expect(e.message.length).toBeLessThanOrEqual(500);
    expect(e.message).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
    expect(e.message.startsWith(']0;pwned')).toBe(true);

    let pulls = 0;
    const endless = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            pulls++;
            c.enqueue(enc.encode('x'.repeat(65536)));
          },
        }),
        { status: 500 },
      )) as typeof fetch;
    const e2 = (await run(createRelayBackend(conn, { fetch: endless }))).error as RelayHttpError;
    expect(e2.status).toBe(500);
    expect(e2.type).toBe('http_error');
    expect(pulls).toBeLessThan(20);
    expect(e2.message).toBe('HTTP 500');
  });

  it('an error whose message echoes the token is scrubbed', async () => {
    const token = 'frl_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg';
    const f = (async () =>
      new Response(
        JSON.stringify({ error: { type: 'bad_request', message: `bad header Bearer ${token}` } }),
        {
          status: 400,
        },
      )) as typeof fetch;
    const e = (
      await run(createRelayBackend(connOf({ baseUrl: 'http://127.0.0.1:9', token }), { fetch: f }))
    ).error as RelayHttpError;
    expect(e.message).not.toContain(token);
    expect(e.message).toContain('[redacted]');
  });

  it('a thrown error never contains the token, whatever the transport says', async () => {
    const token = 'frl_SECRETSECRETSECRETSECRETSECRETSECRETSECRET1';
    const c = connOf({ baseUrl: 'http://127.0.0.1:9', token });
    const failing = (cause: unknown) =>
      (async () => {
        throw Object.assign(new TypeError(`fetch failed for http://x/?t=${token}`), { cause });
      }) as typeof fetch;
    for (const cause of [
      Object.assign(new Error(`connect ECONNREFUSED Bearer ${token}`), { code: 'ECONNREFUSED' }),
      Object.assign(new Error(`read ${token}`), { code: 'ECONNRESET' }),
      new Error(`odd ${token}`),
    ]) {
      const out = await run(createRelayBackend(c, { fetch: failing(cause) }));
      const e = out.error as Error;
      expect(e).toBeInstanceOf(RelayNetworkError);
      for (const view of [
        e.message,
        e.stack ?? '',
        inspect(e, { depth: 5 }),
        JSON.stringify(e),
        String(e),
      ]) {
        expect(view).not.toContain(token);
      }
      expect((e as { cause?: unknown }).cause).toBeUndefined();
    }
    // and the connection object itself prints as [redacted]
    expect(inspect(c)).not.toContain(token);
  });
});

describe('createRelayBackend: network errors', () => {
  it('nobody listening is RelayNetworkError with outcomeUnknown=false (nothing reached the relay)', async () => {
    const r = await relay();
    const c = connOf(r);
    await r.stop();
    const out = await run(createRelayBackend(c));
    expect(out.error).toBeInstanceOf(RelayNetworkError);
    expect((out.error as RelayNetworkError).outcomeUnknown).toBe(false);
    expect((out.error as RelayNetworkError).code).toBe('ECONNREFUSED');
  });

  it('a connection reset after the request was sent leaves the outcome unknown', async () => {
    const r = await relay();
    r.script([{ kind: 'drop', afterChunks: 0 }]); // closes before any response, like a relay that was killed
    const out = await run(createRelayBackend(connOf(r)));
    expect(out.error).toBeInstanceOf(RelayNetworkError);
    expect((out.error as RelayNetworkError).outcomeUnknown).toBe(true);
  });
});

// ---------- the total deadline (fake timers: no wall clock, no sleeping) ----------

describe('createRelayBackend: the total deadline', () => {
  const TOKEN = 'frl_unit_total_deadline_token';
  const tconn = connOf({ baseUrl: 'http://127.0.0.1:9', token: TOKEN });
  const sseDone = chunkObj({ content: 'ok' }, 'stop') + 'data: [DONE]\n\n';

  /** What the fake relay does on one call: answer (after `headersAfter` ms, or never) with these frames, one per `every` ms. */
  interface Plan {
    headersAfter?: number | 'never';
    status?: number;
    every?: number;
    /** The frame to send as number `i`, or 'end' (close) or 'stall' (send nothing more, ever). */
    frame?: (i: number) => string | 'end' | 'stall';
  }
  const x = () => chunkObj({ content: 'x' });

  function plannedFetch(...plans: Plan[]): {
    fetch: typeof fetch;
    calls: () => number;
    aborted: () => number;
  } {
    let calls = 0;
    let aborted = 0;
    const f = (async (_url: unknown, init?: RequestInit) => {
      const plan = plans[Math.min(calls, plans.length - 1)] ?? {};
      calls++;
      const signal = init?.signal ?? undefined;
      if (plan.headersAfter !== undefined) {
        await new Promise<void>((resolve, reject) => {
          const t =
            plan.headersAfter === 'never' ? undefined : setTimeout(resolve, plan.headersAfter);
          const onAbort = () => {
            clearTimeout(t);
            reject(new DOMException('aborted', 'AbortError'));
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      if (plan.status !== undefined && plan.status !== 200) {
        return new Response('{"error":{"type":"unauthorized","message":"no"}}', {
          status: plan.status,
          headers: { 'content-type': 'application/json' },
        });
      }
      const every = plan.every ?? 1000;
      const frame = plan.frame ?? x;
      let timer: ReturnType<typeof setTimeout> | undefined;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            let i = 0;
            const tick = () => {
              const f = frame(i++);
              if (f === 'stall') return;
              if (f === 'end') return c.close();
              c.enqueue(enc.encode(f));
              timer = setTimeout(tick, every);
            };
            timer = setTimeout(tick, every);
            signal?.addEventListener(
              'abort',
              () => {
                aborted++; // the connection is closed
                clearTimeout(timer);
                c.error(new DOMException('aborted', 'AbortError'));
              },
              { once: true },
            );
          },
          cancel() {
            clearTimeout(timer);
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof fetch;
    return { fetch: f, calls: () => calls, aborted: () => aborted };
  }

  /** Starts the call and returns what it ended with, once it has (undefined until then). */
  function start(b: ChatBackend, signal: AbortSignal = new AbortController().signal) {
    const h: { out: Outcome | undefined } = { out: undefined };
    void run(b, REQ, signal).then((o) => (h.out = o));
    return h;
  }
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a stream that never ends is cut at totalTimeoutMs even while bytes keep arriving', async () => {
    const p = plannedFetch({ every: 1000 });
    const b = createRelayBackend(tconn, {
      fetch: p.fetch,
      idleTimeoutMs: 5000, // bytes arrive every second: the idle timer never fires
      limits: { totalTimeoutMs: 10_000 },
    });
    const h = start(b);
    await advance(9_999);
    expect(h.out).toBeUndefined(); // not before the deadline
    await advance(2);
    const err = h.out?.error as StreamInterrupted;
    expect(err).toBeInstanceOf(StreamInterrupted);
    expect(err.reason).toBe('total_timeout');
    expect(err.outcomeUnknown).toBe(true);
    expect(err.partialText).toMatch(/^x{9,10}$/); // what had come is kept for the caller
    expect(err.message).not.toContain(TOKEN);
    expect(err.name).not.toBe('AbortError');
    expect(h.out?.events.some((e) => e.type === 'done')).toBe(false);
    expect(p.calls()).toBe(1); // never sent again
    expect(p.aborted()).toBe(1); // the connection was given up
    expect(vi.getTimerCount()).toBe(0); // and nothing is left running
  });

  it('when two timers fire in the same tick the first cause is reported (a first-byte timeout is not rewritten as the total deadline)', async () => {
    const hang = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          {
            once: true,
          },
        );
      })) as unknown as typeof fetch;
    const b = createRelayBackend(tconn, {
      fetch: hang,
      limits: { firstByteTimeoutMs: 1_000, totalTimeoutMs: 5_000 },
    });
    const h = start(b);
    // both timers are due before any promise callback can run
    vi.advanceTimersByTime(5_000);
    await advance(0);
    const err = h.out?.error as StreamInterrupted;
    expect(err).toBeInstanceOf(StreamInterrupted);
    expect(err.reason).toBe('first_byte');
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the total timer does not keep the process alive (it is unref'd)", async () => {
    const spy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const p = plannedFetch({ every: 1000 });
      const b = createRelayBackend(tconn, { fetch: p.fetch, limits: { totalTimeoutMs: 123_456 } });
      const h = start(b);
      await advance(10);
      const i = spy.mock.calls.findIndex((c) => c[1] === 123_456);
      expect(i).toBeGreaterThanOrEqual(0);
      const handle = spy.mock.results[i]!.value as { hasRef?: () => boolean };
      expect(handle.hasRef?.()).toBe(false);
      await advance(130_000);
      expect(h.out?.error).toBeDefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('the default total deadline is 20 minutes: a 19 minute answer completes, a stream that never ends is cut at 20', async () => {
    expect(DEFAULT_TOTAL_TIMEOUT_MS).toBe(1_200_000);
    const long = plannedFetch({
      every: 30_000,
      frame: (i) => (i < 37 ? x() : i === 37 ? sseDone : 'end'),
    });
    const ok = start(createRelayBackend(tconn, { fetch: long.fetch }));
    await advance(30_000 * 39);
    expect(ok.out?.error).toBeUndefined();
    expect(done(ok.out!)).toMatchObject({ finishReason: 'stop', partial: false });

    const endless = plannedFetch({ every: 30_000 });
    const h = start(createRelayBackend(tconn, { fetch: endless.fetch }));
    await advance(1_199_999);
    expect(h.out).toBeUndefined();
    await advance(2);
    expect((h.out?.error as StreamInterrupted).reason).toBe('total_timeout');
  });

  it('the total deadline does not shorten a normal answer, and its timer is gone when the answer is done', async () => {
    const p = plannedFetch({
      every: 1000,
      frame: (i) =>
        i < 4 ? x() : i === 4 ? chunkObj({ content: 'y' }, 'stop') : 'data: [DONE]\n\n',
    });
    const b = createRelayBackend(tconn, { fetch: p.fetch, limits: { totalTimeoutMs: 10_000 } });
    const iter = b.stream(REQ, new AbortController().signal)[Symbol.asyncIterator]();
    const got: ChatEvent[] = [];
    for (let n = 0; n < 40; n++) {
      let settled = false;
      const next = iter.next();
      void next.then(
        () => (settled = true),
        () => (settled = true),
      );
      for (let k = 0; k < 20 && !settled; k++) await advance(500);
      expect(settled).toBe(true);
      const r = await next;
      if (r.done) break;
      got.push(r.value);
      if (r.value.type === 'done') break;
    }
    expect(got.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop', partial: false });
    expect(got.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta)).toEqual(
      ['x', 'x', 'x', 'x', 'y'],
    );
    // the generator is suspended at `done`: no deadline timer may keep the process alive from here
    expect(vi.getTimerCount()).toBe(0);
    await iter.return?.(undefined);
  });

  it('a complete answer on a stream that then never closes is handed over when the deadline passes', async () => {
    const p = plannedFetch({
      every: 1000,
      frame: (i) => (i === 0 ? chunkObj({ content: 'hi' }, 'stop') : ': keep-alive\n\n'),
    });
    const h = start(
      createRelayBackend(tconn, { fetch: p.fetch, limits: { totalTimeoutMs: 5000 } }),
    );
    await advance(4_000);
    expect(h.out).toBeUndefined();
    await advance(1_500);
    expect(h.out?.error).toBeUndefined();
    expect(done(h.out!)).toMatchObject({ finishReason: 'stop', partial: false });
    expect(text(h.out!)).toBe('hi');
  });

  it('the deadline is told apart from a stall (idle) and from the caller stopping (AbortError)', async () => {
    const stall = (i: number) => (i < 2 ? x() : 'stall');
    // a stall that the idle timer sees first
    const a = plannedFetch({ every: 100, frame: stall });
    const idle = start(
      createRelayBackend(tconn, {
        fetch: a.fetch,
        idleTimeoutMs: 2000,
        limits: { totalTimeoutMs: 10_000 },
      }),
    );
    await advance(5_000);
    expect((idle.out?.error as StreamInterrupted).reason).toBe('idle');

    // the same stall with a deadline that comes first
    const c = plannedFetch({ every: 100, frame: stall });
    const total = start(
      createRelayBackend(tconn, {
        fetch: c.fetch,
        idleTimeoutMs: 5000,
        limits: { totalTimeoutMs: 1000 },
      }),
    );
    await advance(1_500);
    expect((total.out?.error as StreamInterrupted).reason).toBe('total_timeout');

    // the caller stops before either: AbortError, not an interruption
    const d = plannedFetch({ every: 100 });
    const ac = new AbortController();
    const stopped = start(
      createRelayBackend(tconn, { fetch: d.fetch, limits: { totalTimeoutMs: 1000 } }),
      ac.signal,
    );
    await advance(400);
    ac.abort();
    await advance(50);
    expect(stopped.out?.error).toMatchObject({ name: 'AbortError' });
    expect(stopped.out?.error).not.toBeInstanceOf(StreamInterrupted);
    expect(vi.getTimerCount()).toBe(0); // the deadline's timer went with the call
    await advance(5_000); // the deadline passing later changes nothing
    expect(stopped.out?.error).toMatchObject({ name: 'AbortError' });
  });

  it('no deadline timer outlives the call, however the call ends', async () => {
    const limits = { totalTimeoutMs: 600_000 };
    // an error answer
    const refused = plannedFetch({ status: 500 });
    const h = start(createRelayBackend(tconn, { fetch: refused.fetch, limits }));
    await advance(10);
    expect(h.out?.error).toBeInstanceOf(RelayHttpError);
    expect(vi.getTimerCount()).toBe(0);

    // a caller that walks away from a running stream
    const live = plannedFetch({ every: 100 });
    const iter = createRelayBackend(tconn, { fetch: live.fetch, limits })
      .stream(REQ, new AbortController().signal)
      [Symbol.asyncIterator]();
    await iter.next(); // meta
    const pending = iter.next();
    await advance(150);
    expect((await pending).value).toMatchObject({ type: 'text' });
    await iter.return?.(undefined);
    expect(vi.getTimerCount()).toBe(0);

    // a stream that fails for another reason (invalid data)
    const bad = plannedFetch({ every: 100, frame: () => 'data: {not json}\n\n' });
    const e = start(createRelayBackend(tconn, { fetch: bad.fetch, limits }));
    await advance(150);
    expect((e.out?.error as StreamInterrupted).reason).toBe('invalid_data');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the deadline also covers the wait for the answer headers, and is not retried', async () => {
    const p = plannedFetch({ headersAfter: 'never' });
    const h = start(
      createRelayBackend(tconn, { fetch: p.fetch, limits: { totalTimeoutMs: 1000 } }),
    );
    await advance(999);
    expect(h.out).toBeUndefined();
    await advance(2);
    const err = h.out?.error as StreamInterrupted;
    expect(err).toBeInstanceOf(StreamInterrupted);
    expect(err.reason).toBe('total_timeout');
    expect(err.message).toMatch(/total time/);
    expect(err.message).not.toContain(TOKEN);
    expect(p.calls()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the 401 retry does not restart the clock, and a refresh that hangs is cut by the deadline', async () => {
    // first answer: 401 after 600 ms; the retry then streams for ever
    const p = plannedFetch({ headersAfter: 600, status: 401 }, { every: 100 });
    let refreshes = 0;
    const b = createRelayBackend(tconn, {
      fetch: p.fetch,
      refresh: async () => {
        refreshes++;
        return tconn;
      },
      limits: { totalTimeoutMs: 1000 },
    });
    const h = start(b);
    await advance(990);
    expect(h.out).toBeUndefined();
    await advance(20);
    expect((h.out?.error as StreamInterrupted).reason).toBe('total_timeout');
    expect(refreshes).toBe(1);
    expect(p.calls()).toBe(2);

    const q = plannedFetch({ status: 401 });
    const hung = start(
      createRelayBackend(tconn, {
        fetch: q.fetch,
        refresh: () => new Promise<never>(() => undefined),
        limits: { totalTimeoutMs: 1000 },
      }),
    );
    await advance(1_100);
    expect((hung.out?.error as StreamInterrupted | undefined)?.reason).toBe('total_timeout');
    expect(q.calls()).toBe(1);
  });

  it('totalTimeoutMs rejects zero and negative values', () => {
    for (const bad of [
      0,
      -1,
      -1000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(
        () => createRelayBackend(tconn, { limits: { totalTimeoutMs: bad } }),
        String(bad),
      ).toThrow(TypeError);
    }
    // a value setTimeout cannot hold would fire at once (Node turns it into 1 ms): refused, for every timeout
    for (const huge of [2 ** 31, 1e12]) {
      expect(() => createRelayBackend(tconn, { limits: { totalTimeoutMs: huge } })).toThrow(
        TypeError,
      );
      expect(() => createRelayBackend(tconn, { idleTimeoutMs: huge })).toThrow(TypeError);
      expect(() => createRelayBackend(tconn, { limits: { firstByteTimeoutMs: huge } })).toThrow(
        TypeError,
      );
    }
    expect(() => createRelayBackend(tconn, { limits: { totalTimeoutMs: 1 } })).not.toThrow();
    expect(() =>
      createRelayBackend(tconn, { limits: { totalTimeoutMs: 2 ** 31 - 1 } }),
    ).not.toThrow();
  });
});
