// SPDX-License-Identifier: Apache-2.0
//
// The chat client against the REAL frapto-relay binary (built with `go build` by relay-testkit, or
// FRAPTO_E2E_RELAY_BIN) in front of the testkit's fake upstream provider. Needs Go, so it is not part of
// `pnpm test`; run it with `pnpm --filter @frapto/relay-client test:real` (CI: `pnpm e2e:cli`).
//
// What this pins down that the fake relay cannot: the real relay's own error shapes (503 all_targets_failed
// with attempts[], 400 bad_request carrying the upstream's text), its mid-stream error chunk, its
// token rotation at restart, and that the client's request survives the relay's JSON decoder and reaches
// the upstream intact (stream_options, tools) without the relay token.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FakeUpstream, RunningRelay } from '@frapto/relay-testkit';
import { createRelayBackend, parseToolArguments, type ChatBackend, type ChatEvent } from './chat';
import { discoverRelay, type RelayConnection } from './discovery';
import { RelayHttpError, StreamInterrupted } from './errors';

let relay: RunningRelay;
let up: FakeUpstream;
let discoverOpts: { env: Record<string, string>; home: string };

beforeAll(async () => {
  const kit = await import('@frapto/relay-testkit');
  await kit.buildRelay();
  up = await kit.startFakeUpstream();
  relay = await kit.startRealRelay({ config: (p) => kit.upstreamRelayConfig(p, up.baseUrl) });
  discoverOpts = { env: { FRAPTO_HOME: relay.home }, home: '/nonexistent-home' };
}, 300_000);

afterAll(async () => {
  await relay?.dispose();
  await up?.stop();
});

// The relay and the fake upstream are shared by every test in this file, so no test may leave state behind for
// the next one: a stalled upstream response is released and the script is emptied (an unused reply would otherwise
// answer another test's call). The one test that stops the relay restarts it in a `finally`. The file also runs
// in a shuffled order, in child processes (chatOrder.real.test.ts).
afterEach(() => {
  up.releaseStalled();
  up.script([]);
});

const REQ = { model: 'frapto/auto', messages: [{ role: 'user' as const, content: 'ping' }] };
const upstreamChats = () => up.requests.filter((r) => r.path === '/v1/chat/completions');

async function backend(): Promise<{ b: ChatBackend; conn: RelayConnection }> {
  const conn = await discoverRelay(discoverOpts);
  return { b: createRelayBackend(conn, { refresh: () => discoverRelay(discoverOpts) }), conn };
}

async function run(b: ChatBackend, signal = new AbortController().signal) {
  const events: ChatEvent[] = [];
  try {
    for await (const e of b.stream(REQ, signal)) events.push(e);
  } catch (error) {
    return { events, error };
  }
  return { events, error: undefined };
}
const doneOf = (events: ChatEvent[]) => {
  const d = events.find((e) => e.type === 'done');
  if (d?.type !== 'done') throw new Error('no done event');
  return d;
};
const textOf = (events: ChatEvent[]) =>
  events.map((e) => (e.type === 'text' ? e.delta : '')).join('');

describe('createRelayBackend against the real relay', () => {
  it('streams text with usage and the relay headers; the upstream sees the options but never the relay token', async () => {
    const { b, conn } = await backend();
    up.script([
      { kind: 'text', text: 'pong 日本語 🙂', chunks: 4, usage: { prompt: 7, completion: 3 } },
    ]);
    const out = await run(b);
    expect(out.error).toBeUndefined();
    expect(textOf(out.events)).toBe('pong 日本語 🙂');
    expect(doneOf(out.events)).toMatchObject({
      finishReason: 'stop',
      partial: false,
      usage: { promptTokens: 7, completionTokens: 3 },
    });
    const meta = out.events[0];
    expect(meta?.type === 'meta' && meta.meta).toMatchObject({
      route: 'main',
      target: 'up/m',
      attempts: 1,
    });
    expect(meta?.type === 'meta' && meta.meta.requestId).toMatch(/^req_[0-9A-Z]{26}$/);

    const forwarded = upstreamChats().at(-1)!;
    expect((forwarded.body as { stream_options?: unknown }).stream_options).toEqual({
      include_usage: true,
    });
    expect(JSON.stringify(forwarded)).not.toContain(conn.token.reveal());
  });

  it('assembles a tool call from the fragments the real relay forwards, and forwards the tools list', async () => {
    const { b } = await backend();
    const args = { path: 'a/日本.txt', content: 'x\n"y"' };
    up.script([{ kind: 'tool_calls', calls: [{ name: 'write_file', args, id: 'call_real1' }] }]);
    const out = await run(b);
    const d = doneOf(out.events);
    expect(d.finishReason).toBe('tool_calls');
    expect(d.toolCalls).toHaveLength(1);
    expect(d.toolCalls[0]).toMatchObject({ id: 'call_real1', name: 'write_file' });
    expect(JSON.parse(d.toolCalls[0]!.argsJson)).toEqual(args);

    // the tools list reaches the upstream in OpenAI's shape
    up.script([{ kind: 'text', text: 'ok' }]);
    const withTools = createRelayBackend(await discoverRelay(discoverOpts));
    for await (const e of withTools.stream(
      { ...REQ, tools: [{ name: 'f', description: 'd', parameters: { type: 'object' } }] },
      new AbortController().signal,
    ))
      void e;
    expect((upstreamChats().at(-1)!.body as { tools: unknown[] }).tools).toEqual([
      {
        type: 'function',
        function: { name: 'f', description: 'd', parameters: { type: 'object' } },
      },
    ]);
  });

  it('a malformed tool-call argument string comes through as is, flagged by parseToolArguments', async () => {
    const { b } = await backend();
    up.script([{ kind: 'tool_calls', calls: [{ name: 'run_command', args: '{"command": "ls' }] }]);
    const out = await run(b);
    expect(out.error).toBeUndefined();
    expect(parseToolArguments(doneOf(out.events).toolCalls[0]!.argsJson).ok).toBe(false);
  });

  it('a stream that breaks upstream becomes done(partial) with the relay error chunk, and no tool calls', async () => {
    const { b } = await backend();
    up.script([{ kind: 'drop', afterChunks: 3 }]);
    const out = await run(b);
    expect(out.error).toBeUndefined();
    const d = doneOf(out.events);
    expect(d).toMatchObject({ partial: true, finishReason: 'error', toolCalls: [] });
    expect(d.error?.type).toBe('upstream_stream_error');
    expect(textOf(out.events)).toContain('part1');

    // a tool call cut off mid-arguments (upstream just stops) never comes out either
    up.script([
      {
        kind: 'raw',
        events: [
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'c',
                      function: { name: 'run_command', arguments: '{"command":"rm ' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
        ],
        // no [DONE]: the upstream just ends
      },
    ]);
    const cut = await run(b);
    // the real relay turns an upstream's clean EOF into [DONE] with no finish_reason: reported as partial
    expect(cut.error).toBeUndefined();
    expect(doneOf(cut.events)).toMatchObject({
      partial: true,
      toolCalls: [],
      error: { type: 'stream_incomplete' },
    });
  });

  it('503 all_targets_failed carries the attempts; 400 carries the upstream text; 404 for an unknown model', async () => {
    const { b } = await backend();
    up.script([{ kind: 'http_error', status: 429, body: { error: { message: 'slow down' } } }]);
    const e503 = (await run(b)).error as RelayHttpError;
    expect(e503).toBeInstanceOf(RelayHttpError);
    expect([e503.status, e503.type]).toEqual([503, 'all_targets_failed']);
    expect(e503.attempts?.length).toBeGreaterThan(0);
    expect(e503.attempts?.[0]).toEqual({ target: 'up/m', class: 'rate_limited' });

    up.script([
      { kind: 'http_error', status: 400, body: { error: { message: 'bad input', type: 'x' } } },
    ]);
    const e400 = (await run(b)).error as RelayHttpError;
    expect([e400.status, e400.type]).toEqual([400, 'bad_request']);
    expect(e400.message).toContain('bad input');

    const e404 = await (async () => {
      try {
        for await (const e of b.stream({ ...REQ, model: 'nope' }, new AbortController().signal))
          void e;
      } catch (e) {
        return e as RelayHttpError;
      }
      return undefined;
    })();
    expect([e404?.status, e404?.type]).toEqual([404, 'model_not_found']);
  });

  it('aborting while the upstream stalls throws AbortError and the relay cancels the upstream request', async () => {
    const { b } = await backend();
    up.script([{ kind: 'text', text: 'abcdef', chunks: 6, stallAfterChunks: 2 }]);
    const ac = new AbortController();
    const got: ChatEvent[] = [];
    let error: unknown;
    try {
      for await (const e of b.stream(REQ, ac.signal)) {
        got.push(e);
        if (e.type === 'text') ac.abort();
      }
    } catch (e) {
      error = e;
    }
    expect((error as Error).name).toBe('AbortError');
    const rec = upstreamChats().at(-1)!;
    await Promise.race([
      rec.closed,
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error('upstream never saw the cancel')), 5000),
      ),
    ]);
    expect(rec.aborted).toBe(true);
    up.releaseStalled();
  });

  it('idle timeout against a stalled upstream is StreamInterrupted(idle), not an abort', async () => {
    const conn = await discoverRelay(discoverOpts);
    const b = createRelayBackend(conn, { idleTimeoutMs: 400 });
    up.script([{ kind: 'text', text: 'abcdef', chunks: 6, stallAfterChunks: 2 }]);
    const out = await run(b);
    expect(out.error).toBeInstanceOf(StreamInterrupted);
    expect((out.error as StreamInterrupted).reason).toBe('idle');
    up.releaseStalled();
  });

  it('after a relay restart (new token) a 401 re-discovers once and the call goes through; a rotation too', async () => {
    const { b, conn } = await backend();
    const oldToken = conn.token.reveal();
    await relay.restart();
    expect(relay.token).not.toBe(oldToken);
    up.script([{ kind: 'text', text: 'after restart' }]);
    const out = await run(b);
    expect(out.error).toBeUndefined();
    expect(textOf(out.events)).toBe('after restart');

    // the refreshed connection is kept: a rotation is followed the same way
    await relay.rotateToken();
    up.script([{ kind: 'text', text: 'after rotate' }]);
    const out2 = await run(b);
    expect(out2.error).toBeUndefined();
    expect(textOf(out2.events)).toBe('after rotate');
  });

  it('a relay that is down is RelayNetworkError (nothing reached it); one that is back is found again', async () => {
    const { b } = await backend();
    await relay.kill();
    try {
      const out = await run(b);
      // 401 cannot happen; the connection is refused outright
      expect((out.error as { name?: string }).name).toBe('RelayNetworkError');
      expect((out.error as { outcomeUnknown?: boolean }).outcomeUnknown).toBe(false);
    } finally {
      await relay.restart(); // whatever happened above, the next test finds a relay
    }
    up.script([{ kind: 'text', text: 'back' }]);
    // the old token is stale again (restart): one refresh, then it works
    expect(textOf((await run(b)).events)).toBe('back');
  });
});
