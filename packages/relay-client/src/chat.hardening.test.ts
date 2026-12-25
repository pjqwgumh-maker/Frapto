// SPDX-License-Identifier: Apache-2.0
//
// The Task 5 review round: truncation protection must not be switched off by an odd finish_reason, empty
// data events, odd tool-call shapes, timers and the like.
import { Secret } from '@frapto/api-client';
import { startFakeRelay, type FakeRelay } from '@frapto/relay-testkit';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRelayBackend,
  INVALID_TOOL_NAME,
  parseToolArguments,
  type ChatBackend,
  type ChatEvent,
  type ChatRequest,
} from './chat';
import { directFetch, proxyFreeFetch } from './directFetch';
import { discoverRelay, type RelayConnection } from './discovery';
import { RelayHttpError, RelayNetworkError, StreamInterrupted } from './errors';
import { DEFAULT_SSE_LIMITS } from './sse';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const enc = new TextEncoder();
const REQ: ChatRequest = { model: 'frapto/auto', messages: [{ role: 'user', content: 'hi' }] };
const conn: RelayConnection = {
  baseUrl: 'http://127.0.0.1:9',
  token: new Secret('frl_unit'),
  source: 'env',
  warnings: [],
};
const chunk = (delta: unknown, finish: unknown = null, extra: object = {}) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
const usageChunk = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } })}\n\n`;
const call = (index: number, f: Record<string, unknown>, id?: string) => ({
  tool_calls: [{ index, ...(id ? { id } : {}), function: f }],
});

const SSE = { 'content-type': 'text/event-stream' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Answers after `delayMs` (abortable) with a body that sends `text` and then stalls or breaks. */
function liveFetch(
  text: string,
  how: 'stall' | 'error' | 'end',
  delayMs = 0,
  calls: { n: number } = { n: 0 },
): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    calls.n++;
    const signal = init?.signal ?? undefined;
    if (delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, delayMs);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            reject(new DOMException('aborted', 'AbortError'));
          },
          { once: true },
        );
      });
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(text));
          if (how === 'end') c.close();
          else if (how === 'error') setTimeout(() => c.error(new Error('reset')), 20);
          else
            signal?.addEventListener('abort', () => c.error(new DOMException('a', 'AbortError')), {
              once: true,
            });
        },
      }),
      { status: 200, headers: SSE },
    );
  }) as typeof fetch;
}

interface Outcome {
  events: ChatEvent[];
  error?: unknown;
}
async function run(b: ChatBackend, signal = new AbortController().signal): Promise<Outcome> {
  const events: ChatEvent[] = [];
  try {
    for await (const e of b.stream(REQ, signal)) events.push(e);
  } catch (error) {
    return { events, error };
  }
  return { events };
}
const done = (o: Outcome) => {
  const d = o.events.find((e) => e.type === 'done');
  if (d?.type !== 'done') throw new Error('no done event');
  return d;
};
const ended = (text: string) => liveFetch(text, 'end');

describe('finish_reason: only a recognised one counts as the end of the answer (I1, I2)', () => {
  it('an empty finish_reason on an early chunk, then a hang, is an idle StreamInterrupted, not a finished answer', async () => {
    const f = liveFetch(
      chunk(call(0, { name: 'run_command', arguments: '{"command":"rm ' }, 'a'), '') +
        chunk({ content: 'x' }, ''),
      'stall',
    );
    const t0 = Date.now();
    const out = await run(createRelayBackend(conn, { fetch: f, idleTimeoutMs: 200 }));
    expect(out.error).toBeInstanceOf(StreamInterrupted);
    expect((out.error as StreamInterrupted).reason).toBe('idle');
    expect(out.events.some((e) => e.type === 'done')).toBe(false);
    expect(Date.now() - t0).toBeLessThan(3000); // not the 10 s trailer wait of a finished answer
  });

  it('an unknown finish_reason, then a dropped connection, is dropped, not a finished answer', async () => {
    const f = liveFetch(
      chunk(call(0, { name: 'f', arguments: '{"a"' }, 'a'), 'brand_new') + chunk({}, 'brand_new'),
      'error',
    );
    const out = await run(createRelayBackend(conn, { fetch: f }));
    expect((out.error as StreamInterrupted).reason).toBe('dropped');
    expect(out.events.some((e) => e.type === 'done')).toBe(false);
  });

  it('after a real finish_reason, a later breach of a cap still fails the stream (no half-filled call is handed out)', async () => {
    const f = ended(
      chunk(call(0, { name: 'f', arguments: '{}' }, 'a')) +
        chunk({}, 'tool_calls') +
        chunk(call(1, { name: 'g', arguments: 'y'.repeat(2000) }, 'b')),
    );
    const out = await run(
      createRelayBackend(conn, { fetch: f, limits: { maxToolArgsBytes: 1000 } }),
    );
    expect((out.error as StreamInterrupted).reason).toBe('too_large');
    expect(out.events.some((e) => e.type === 'done')).toBe(false);
  });

  it('after a real finish_reason, an error chunk still turns the answer into a partial one', async () => {
    const f = ended(
      chunk(call(0, { name: 'f', arguments: '{}' }, 'a'), 'tool_calls') +
        `data: ${JSON.stringify({ error: { type: 'upstream_stream_error', message: 'late' } })}\n\n`,
    );
    const d = done(await run(createRelayBackend(conn, { fetch: f })));
    expect(d).toMatchObject({ partial: true, toolCalls: [] });
  });

  it('finish_reason values that are prototype keys are unknown, never a function or object', async () => {
    for (const fr of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
      const d = done(
        await run(
          createRelayBackend(conn, {
            fetch: ended(chunk({ content: 'x' }, fr) + usageChunk + 'data: [DONE]\n\n'),
          }),
        ),
      );
      expect(typeof d.finishReason, fr).toBe('string');
      expect(d.finishReason, fr).toBe('other'); // usage arrived, so the answer is complete; the reason is unknown
      const bare = done(
        await run(
          createRelayBackend(conn, {
            fetch: ended(chunk({ content: 'x' }, fr) + 'data: [DONE]\n\n'),
          }),
        ),
      );
      expect(bare, fr).toMatchObject({
        finishReason: 'error',
        partial: true,
        error: { type: 'stream_incomplete' },
      });
    }
  });

  it('length and content_filter hand out no tool calls (the last one may be cut off)', async () => {
    for (const fr of ['length', 'content_filter']) {
      const d = done(
        await run(
          createRelayBackend(conn, {
            fetch: ended(
              chunk(call(0, { name: 'f', arguments: '{}' }, 'a'), fr) + 'data: [DONE]\n\n',
            ),
          }),
        ),
      );
      expect(d).toMatchObject({ finishReason: fr, toolCalls: [], partial: false });
    }
  });
});

describe('[DONE] without a finish_reason (I3)', () => {
  it('is complete when the usage chunk arrived (it only comes after generation ended)', async () => {
    const text = done(
      await run(
        createRelayBackend(conn, {
          fetch: ended(chunk({ content: 'hi' }) + usageChunk + 'data: [DONE]\n\n'),
        }),
      ),
    );
    expect(text).toEqual({
      type: 'done',
      finishReason: 'stop',
      toolCalls: [],
      usage: { promptTokens: 3, completionTokens: 4 },
      partial: false,
    });
    const tools = done(
      await run(
        createRelayBackend(conn, {
          fetch: ended(
            chunk(call(0, { name: 'f', arguments: '{"a":1}' }, 'a')) +
              usageChunk +
              'data: [DONE]\n\n',
          ),
        }),
      ),
    );
    expect(tools).toMatchObject({
      finishReason: 'tool_calls',
      partial: false,
      toolCalls: [{ id: 'a', name: 'f', argsJson: '{"a":1}' }],
    });
  });

  it('is partial stream_incomplete without usage, and an EOF without [DONE] or finish is interrupted', async () => {
    const d = done(
      await run(
        createRelayBackend(conn, { fetch: ended(chunk({ content: 'hi' }) + 'data: [DONE]\n\n') }),
      ),
    );
    expect(d).toMatchObject({ partial: true, toolCalls: [], error: { type: 'stream_incomplete' } });
    const out = await run(
      createRelayBackend(conn, { fetch: ended(chunk({ content: 'hi' }) + usageChunk) }),
    );
    expect((out.error as StreamInterrupted).reason).toBe('dropped');
  });
});

describe('timeouts (I4) and timers', () => {
  it('a slow start (headers after more than the idle time) is fine; the first-byte timeout is separate', async () => {
    const f = liveFetch(chunk({ content: 'x' }, 'stop') + 'data: [DONE]\n\n', 'end', 400);
    const out = await run(
      createRelayBackend(conn, {
        fetch: f,
        idleTimeoutMs: 150,
        limits: { firstByteTimeoutMs: 5000 },
      }),
    );
    expect(out.error).toBeUndefined();
    expect(done(out).finishReason).toBe('stop');
  });

  it('no answer within the first-byte timeout is StreamInterrupted(first_byte) with outcomeUnknown, sent once', async () => {
    const calls = { n: 0 };
    const f = liveFetch('', 'end', 5000, calls);
    const out = await run(
      createRelayBackend(conn, {
        fetch: f,
        idleTimeoutMs: 100_000,
        limits: { firstByteTimeoutMs: 200 },
      }),
    );
    expect(out.error).toBeInstanceOf(StreamInterrupted);
    expect((out.error as StreamInterrupted).reason).toBe('first_byte');
    expect((out.error as StreamInterrupted).outcomeUnknown).toBe(true);
    expect(calls.n).toBe(1);
  });

  it('the default first-byte wait is longer than a relay fallback chain, and the idle default is separate', async () => {
    const { DEFAULT_FIRST_BYTE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS } = await import('./chat');
    expect(DEFAULT_FIRST_BYTE_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBeLessThan(DEFAULT_FIRST_BYTE_TIMEOUT_MS);
  });

  it('a slow consumer is not idle time: nothing is read while the consumer is busy', async () => {
    const body =
      chunk({ content: 'a' }) +
      chunk({ content: 'b' }) +
      chunk({ content: 'c' }, 'stop') +
      'data: [DONE]\n\n';
    const events: ChatEvent[] = [];
    const b = createRelayBackend(conn, { fetch: ended(body), idleTimeoutMs: 150 });
    for await (const e of b.stream(REQ, new AbortController().signal)) {
      events.push(e);
      if (e.type === 'text' && e.delta === 'a') await sleep(500);
    }
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' });
  });

  it('a timer does not outlive the answer: the process is not kept alive by an abandoned generator', async () => {
    const timers = () =>
      (process as unknown as { getActiveResourcesInfo(): string[] })
        .getActiveResourcesInfo()
        .filter((h) => h === 'Timeout').length;
    const before = timers(); // the test runner's own timer is among them
    const b = createRelayBackend(conn, {
      fetch: ended(chunk({ content: 'a' }, 'stop') + 'data: [DONE]\n\n'),
      idleTimeoutMs: 60_000,
    });
    const it = b.stream(REQ, new AbortController().signal)[Symbol.asyncIterator]();
    let last: IteratorResult<ChatEvent> | undefined;
    for (let i = 0; i < 3; i++) last = await it.next(); // meta, text, done: the generator is suspended at the last yield
    expect(last?.value).toMatchObject({ type: 'done' });
    expect(timers()).toBe(before);
    await it.return?.();
  });

  it('refuses nonsense timeouts at construction', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createRelayBackend(conn, { idleTimeoutMs: bad })).toThrow(TypeError);
      expect(() => createRelayBackend(conn, { limits: { firstByteTimeoutMs: bad } })).toThrow(
        TypeError,
      );
    }
  });

  it('refresh can be abandoned by an abort', async () => {
    const f = (async () =>
      new Response('{"error":{"type":"unauthorized","message":"no"}}', {
        status: 401,
      })) as typeof fetch;
    const ac = new AbortController();
    const b = createRelayBackend(conn, { fetch: f, refresh: () => new Promise(() => undefined) });
    setTimeout(() => ac.abort(), 100);
    const t0 = Date.now();
    const out = await run(b, ac.signal);
    expect((out.error as Error).name).toBe('AbortError');
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('a 401 that is not retried still reports an abort as an abort', async () => {
    const ac = new AbortController();
    const f = (async () => {
      ac.abort();
      return new Response('{"error":{"type":"unauthorized","message":"no"}}', { status: 401 });
    }) as typeof fetch;
    const out = await run(createRelayBackend(conn, { fetch: f }), ac.signal);
    expect((out.error as Error).name).toBe('AbortError');
  });
});

describe('data events (I5)', () => {
  it('empty data events (an upstream heartbeat the relay forwards) are ignored; other non-JSON still fails', async () => {
    const ok = ended(
      'data:\n\ndata:   \n\n' +
        chunk({ content: 'a' }) +
        'data:\n\n' +
        chunk({}, 'stop') +
        'data: [DONE]\n\n',
    );
    const out = await run(createRelayBackend(conn, { fetch: ok }));
    expect(out.error).toBeUndefined();
    expect(done(out).finishReason).toBe('stop');
    const bad = await run(createRelayBackend(conn, { fetch: ended('data: nope\n\n') }));
    expect((bad.error as StreamInterrupted).reason).toBe('invalid_data');
  });
});

describe('tool calls (I6, minors)', () => {
  const calls = async (body: string) =>
    done(
      await run(
        createRelayBackend(conn, {
          fetch: ended(body + chunk({}, 'tool_calls') + 'data: [DONE]\n\n'),
        }),
      ),
    ).toolCalls;

  it('arguments that are not a string or an object are kept as they came, so parseToolArguments rejects them', async () => {
    for (const [value, json] of [
      [['x'], '["x"]'],
      [5, '5'],
      [true, 'true'],
      [null, 'null'],
    ] as const) {
      const [c] = await calls(chunk(call(0, { name: 'list_dir', arguments: value }, 'a')));
      expect(c?.argsJson, JSON.stringify(value)).toBe(json);
      expect(parseToolArguments(c!.argsJson).ok).toBe(false);
    }
  });

  it('an arguments:null on the first chunk, followed by real fragments, is just the start of the call', async () => {
    const [c] = await calls(
      chunk(call(0, { name: 'f', arguments: null }, 'a')) +
        chunk(call(0, { arguments: '{"k"' })) +
        chunk(call(0, { arguments: ':1}' })),
    );
    expect(c?.argsJson).toBe('{"k":1}');
    const [none] = await calls(chunk(call(0, { name: 'f' }, 'a')));
    expect(none?.argsJson).toBe('{}'); // never sent at all: no arguments
  });

  it('a tool name that cannot be sent back to a provider is replaced, so the history stays valid', async () => {
    const got = await calls(
      chunk({
        tool_calls: [
          { index: 0, id: 'a', function: { name: 'read_file', arguments: '{}' } },
          { index: 1, id: 'b', function: { name: 'rm -rf /; echo', arguments: '{}' } },
          { index: 2, id: 'c', function: { name: 'x'.repeat(65), arguments: '{}' } },
          { index: 3, id: 'd', function: { arguments: '{}' } },
          { index: 4, id: 'e', function: { name: 'ok-name_2', arguments: '{}' } },
        ],
      }),
    );
    expect(got.map((c) => c.name)).toEqual([
      'read_file',
      INVALID_TOOL_NAME,
      INVALID_TOOL_NAME,
      INVALID_TOOL_NAME,
      'ok-name_2',
    ]);
    expect(INVALID_TOOL_NAME).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });

  it('a name sent in pieces is joined, even when the pieces are equal; a repeated whole name is not doubled', async () => {
    const [joined] = await calls(
      chunk(call(0, { name: 'a' })) +
        chunk(call(0, { name: 'a' })) +
        chunk(call(0, { arguments: '{}' })),
    );
    expect(joined?.name).toBe('aa');
    const [repeated] = await calls(
      chunk(call(0, { name: 'read_file', arguments: '' }, 'a')) +
        chunk(call(0, { name: 'read_file', arguments: '{}' })),
    );
    expect(repeated?.name).toBe('read_file');
  });

  it('the same index with a new id is a new call (a provider that reuses index 0 for parallel calls)', async () => {
    const got = await calls(
      chunk(call(0, { name: 'f', arguments: '{"a":1}' }, 'one')) +
        chunk(call(0, { name: 'g', arguments: '{"b":2}' }, 'two')),
    );
    expect(got).toEqual([
      { id: 'one', name: 'f', argsJson: '{"a":1}' },
      { id: 'two', name: 'g', argsJson: '{"b":2}' },
    ]);
  });
});

describe('parseToolArguments (minor 12)', () => {
  it('rejects duplicate keys, reserved keys (also written with escapes) and deep nesting; accepts the same key in sibling objects', () => {
    expect(parseToolArguments('{"a":1,"a":2}')).toMatchObject({ ok: false });
    expect(parseToolArguments('{"x":{"a":1,"a":2}}')).toMatchObject({ ok: false });
    expect(parseToolArguments('{"\\u0061":1,"a":2}')).toMatchObject({ ok: false }); // same key, spelled differently
    for (const k of ['__proto__', 'constructor', 'prototype', '\\u005f_proto__']) {
      expect(parseToolArguments(`{"${k}":{}}`), k).toMatchObject({ ok: false });
      expect(parseToolArguments(`{"outer":[{"${k}":1}]}`), k).toMatchObject({ ok: false });
    }
    expect(parseToolArguments(`{"a":${'['.repeat(65)}${']'.repeat(65)}}`)).toMatchObject({
      ok: false,
    });
    expect(parseToolArguments('['.repeat(500_000))).toMatchObject({ ok: false });
    expect(parseToolArguments(`{"a":${'['.repeat(20)}${']'.repeat(20)}}`)).toMatchObject({
      ok: true,
    });
    expect(parseToolArguments('{"a":{"x":1},"b":{"x":2},"c":[{"x":3},{"x":4}]}')).toMatchObject({
      ok: true,
    });
    // text that merely looks like a key inside a string value is not a key
    expect(parseToolArguments('{"a":"\\"b\\":1, \\"b\\":2","b":3}')).toMatchObject({ ok: true });
    const r = parseToolArguments('{"__proto__":1,"secret":"hunter2"}');
    expect(JSON.stringify(r)).not.toContain('hunter2');
  });
});

describe('headers and options', () => {
  let fake: FakeRelay;
  afterEach(async () => fake?.stop());
  const connOf = (r: FakeRelay): RelayConnection => ({
    baseUrl: r.baseUrl,
    token: new Secret(r.token),
    source: 'env',
    warnings: [],
  });

  it('sends a User-Agent (default frapto-cli, or the given one); a bad one is refused at construction', async () => {
    fake = await startFakeRelay();
    fake.script([{ kind: 'text', text: 'x' }]);
    await run(createRelayBackend(connOf(fake)));
    await run(createRelayBackend(connOf(fake), { userAgent: 'frapto-cli/1.2.3' }));
    const uas = fake.requests
      .filter((r) => r.path === '/v1/chat/completions')
      .map((r) => r.headers['user-agent']);
    expect(uas).toEqual(['frapto-cli', 'frapto-cli/1.2.3']);
    expect(() => createRelayBackend(conn, { userAgent: 'bad\r\nx: y' })).toThrow(TypeError);
  });

  it('a token that cannot go into a header is a RelayNetworkError that sent nothing', async () => {
    fake = await startFakeRelay();
    const bad = { ...connOf(fake), token: new Secret('frl_bad\r\ntoken') };
    const out = await run(createRelayBackend(bad));
    expect(out.error).toBeInstanceOf(RelayNetworkError);
    expect((out.error as RelayNetworkError).outcomeUnknown).toBe(false);
    expect(String((out.error as Error).message)).not.toContain('bad');
    expect(fake.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(0);
  });

  it('text from the network loses bidi and invisible format characters too', async () => {
    const f = (async () =>
      new Response(
        JSON.stringify({
          error: { type: 'bad_request', message: 'a\u202Eb\u200Fc\u2066d\ufeffe' },
        }),
        { status: 400 },
      )) as typeof fetch;
    const e = (await run(createRelayBackend(conn, { fetch: f }))).error as RelayHttpError;
    expect(e.message).toBe('abcde');
  });

  it('the total stream cap default is 64 MiB (JSON envelopes make a long answer several times its text)', () => {
    expect(DEFAULT_SSE_LIMITS.maxTotalBytes).toBe(64 * 1024 * 1024);
  });
});

describe('proxy-free discovery (minor 15)', () => {
  it('proxyFreeFetch sends http through directFetch and https through the global fetch', async () => {
    const real = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (u: unknown) => {
      seen.push(String(u));
      return new Response('g');
    }) as typeof fetch;
    cleanups.push(() => void (globalThis.fetch = real));
    expect(await (await proxyFreeFetch('https://relay.example/x')).text()).toBe('g');
    const s = createServer((_q, r) => r.end('direct'));
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    cleanups.push(() => {
      s.closeAllConnections();
      return new Promise<void>((r) => s.close(() => r()));
    });
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/`;
    expect(await (await proxyFreeFetch(url)).text()).toBe('direct');
    expect(await (await directFetch(url, {})).text()).toBe('direct');
    expect(seen).toEqual(['https://relay.example/x']);
  });

  it('discoverRelay checks health without the global fetch (which a proxy setting would reroute)', async () => {
    const s = createServer((_q, r) => {
      r.writeHead(200, { 'content-type': 'application/json' });
      r.end(JSON.stringify({ status: 'ok', version: '1.0.0' }));
    });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    cleanups.push(() => {
      s.closeAllConnections();
      return new Promise<void>((r) => s.close(() => r()));
    });
    const real = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('the global fetch must not carry the relay token or its health probe');
    }) as typeof fetch;
    cleanups.push(() => void (globalThis.fetch = real));
    const c = await discoverRelay({
      env: {
        FRAPTO_RELAY_URL: `http://127.0.0.1:${(s.address() as AddressInfo).port}`,
        FRAPTO_RELAY_TOKEN: 'frl_abcdefghijklmnop',
      },
    });
    expect(c.source).toBe('env');
  });
});
