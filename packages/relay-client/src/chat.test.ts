// SPDX-License-Identifier: Apache-2.0
import { inspect } from 'node:util';
import { Secret } from '@frapto/api-client';
import { relayError, startFakeRelay, type FakeRelay } from '@frapto/relay-testkit';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRelayBackend,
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
