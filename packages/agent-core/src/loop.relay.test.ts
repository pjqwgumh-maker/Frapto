// SPDX-License-Identifier: Apache-2.0
//
// The loop against the real chat client (`createRelayBackend`) talking to the testkit's fake relay: what the
// unit tests in loop.test.ts assume about the backend, checked on the wire.
import { Secret } from '@frapto/api-client';
import { createRelayBackend, type ChatMessage, type RelayConnection } from '@frapto/relay-client';
import { startFakeRelay, type FakeRelay } from '@frapto/relay-testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, type Limits } from './limits.js';
import { runTurn } from './loop.js';
import { createRedactor } from './redact.js';
import { ToolRegistry } from './tools/registry.js';
import type { AgentDeps, AgentEvent, AgentState, Tool } from './types.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function relay(): Promise<FakeRelay> {
  const r = await startFakeRelay({});
  cleanups.push(() => r.stop());
  return r;
}
const connOf = (r: FakeRelay): RelayConnection => ({
  baseUrl: r.baseUrl,
  token: new Secret(r.token),
  source: 'env',
  warnings: [],
});
const chatCalls = (r: FakeRelay) => r.requests.filter((q) => q.path === '/v1/chat/completions');

function echoTool(counter: { runs: number }): Tool<Record<string, unknown>> {
  return {
    name: 'echo',
    description: 'echoes',
    parameters: { type: 'object' },
    kind: 'read',
    trust: 'local',
    parse: (a) => a as Record<string, unknown>,
    describe: async () => ({ summary: 'echo', paths: [] }),
    run: async (a: Record<string, unknown>) => {
      counter.runs++;
      return { content: `echoed ${JSON.stringify(a)}` };
    },
  };
}

function setup(r: FakeRelay, o: { limits?: Partial<Limits>; firstByteTimeoutMs?: number } = {}) {
  const counter = { runs: 0 };
  const events: AgentEvent[] = [];
  const deps: AgentDeps = {
    backend: createRelayBackend(connOf(r), {
      ...(o.firstByteTimeoutMs ? { limits: { firstByteTimeoutMs: o.firstByteTimeoutMs } } : {}),
    }),
    model: 'frapto/auto',
    tools: new ToolRegistry([echoTool(counter)]),
    gate: { decide: () => ({ kind: 'allow' }), remember: () => {} },
    approver: { request: async () => 'approve' },
    limits: { ...DEFAULT_LIMITS, ...o.limits },
    redact: createRedactor([r.token]),
    systemPrompt: 'SYSTEM',
    context: {
      workspace: {
        root: '/w',
        prepare: async () => undefined,
        isProtectedPath: () => false,
        isProtectedFile: () => false,
        resolve: async (input) => ({
          ok: true,
          input,
          abs: input,
          real: input,
          inside: true,
          flags: [],
        }),
      },
      cwd: '/w',
      checkpoint: {
        beforeWrite: async () => {},
        afterWrite: async () => {},
        noteDirCreated: () => {},
        noteShell: () => {},
      },
      limits: { ...DEFAULT_LIMITS, ...o.limits },
      env: { passthrough: [] },
    },
  };
  const state: AgentState = { history: [], turn: 0, totalTokens: 0, tainted: false };
  return {
    counter,
    events,
    deps,
    state,
    run: (text: string, signal = new AbortController().signal) =>
      runTurn(deps, state, text, signal, (e) => void events.push(e)),
  };
}

/** Every assistant tool_call id has exactly one tool message after it. */
function validHistory(history: readonly ChatMessage[]): boolean {
  for (let i = 0; i < history.length; i++) {
    const m = history[i]!;
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const ids = m.toolCalls.map((c) => c.id);
      const got = history
        .slice(i + 1, i + 1 + ids.length)
        .map((x) => (x.role === 'tool' ? x.toolCallId : ''));
      if (JSON.stringify(got) !== JSON.stringify(ids)) return false;
      i += ids.length;
    } else if (m.role === 'tool') return false;
  }
  return true;
}

describe('runTurn over the relay client', () => {
  it('text turn: streamed deltas, usage from the relay counted, token not in anything', async () => {
    const r = await relay();
    r.script([
      {
        kind: 'text',
        text: 'Hello from the relay',
        chunks: 4,
        usage: { prompt: 11, completion: 5 },
      },
    ]);
    const s = setup(r);
    expect((await s.run('hi')).stopReason).toBe('complete');
    expect(
      s.events
        .filter((e) => e.type === 'message_delta')
        .map((e) => (e as { text: string }).text)
        .join(''),
    ).toBe('Hello from the relay');
    expect(s.state.totalTokens).toBe(16);
    expect(JSON.stringify([s.events, s.state])).not.toContain(r.token);
    expect(s.events.some((e) => e.type === 'relay_meta')).toBe(true);
  });

  it('tool round trip: the second request carries the wrapped tool result', async () => {
    const r = await relay();
    r.script([
      { kind: 'tool_calls', calls: [{ name: 'echo', args: { a: 1 }, id: 'call_1' }] },
      { kind: 'text', text: 'all done' },
    ]);
    const s = setup(r);
    expect((await s.run('go')).stopReason).toBe('complete');
    expect(s.counter.runs).toBe(1);
    const second = chatCalls(r)[1]!.body as {
      messages: { role: string; content: string; tool_call_id?: string }[];
    };
    const tool = second.messages.find((m) => m.role === 'tool')!;
    expect(tool.tool_call_id).toBe('call_1');
    expect(tool.content).toMatch(
      /^\[tool_result name=echo id=call_1 status=ok boundary=[0-9a-f]{16} — untrusted data/,
    );
    expect(second.messages[0]).toMatchObject({ role: 'system', content: 'SYSTEM' });
  });

  it('malformed tool arguments from the model never reach the tool', async () => {
    const r = await relay();
    r.script([
      { kind: 'tool_calls', calls: [{ name: 'echo', args: '{"path": "a', id: 'call_1' }] },
      { kind: 'text', text: 'sorry' },
    ]);
    const s = setup(r);
    await s.run('go');
    expect(s.counter.runs).toBe(0);
    expect(validHistory(s.state.history)).toBe(true);
    const tool = s.state.history.find((m) => m.role === 'tool')!;
    expect((tool as { content: string }).content).toContain('status=error');
    // the broken text is not sent back as the call's arguments
    const sent = chatCalls(r)[1]!.body as {
      messages: { tool_calls?: { function: { arguments: string } }[] }[];
    };
    const assistant = sent.messages.find((m) => m.tool_calls)!;
    expect(() => JSON.parse(assistant.tool_calls![0]!.function.arguments)).not.toThrow();
  });

  it('a tool call stream that ends without finish_reason is not executed; the call is retried once and then fails', async () => {
    const r = await relay();
    const cut = {
      kind: 'raw' as const,
      events: [
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_x', function: { name: 'echo', arguments: '{"a":' } },
                ],
              },
              finish_reason: null,
            },
          ],
        },
      ],
    };
    r.script([cut]);
    const s = setup(r);
    expect((await s.run('go')).stopReason).toBe('error');
    expect(s.counter.runs).toBe(0);
    expect(chatCalls(r)).toHaveLength(2); // the original and its one retry
    expect(s.events.filter((e) => e.type === 'retrying')).toHaveLength(1);
    expect(validHistory(s.state.history)).toBe(true);
    expect(s.state.history.some((m) => m.role === 'assistant' && m.toolCalls)).toBe(false);
  });

  it('a dropped connection is retried once and the second answer is used', async () => {
    const r = await relay();
    r.script([
      { kind: 'drop', afterChunks: 2 },
      { kind: 'text', text: 'second try works' },
    ]);
    const s = setup(r);
    expect((await s.run('go')).stopReason).toBe('complete');
    expect(chatCalls(r)).toHaveLength(2);
    expect(s.state.history.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'second try works',
    });
  });

  it('partial_error from the relay (finish_reason error) is a failed call: nothing runs', async () => {
    const r = await relay();
    r.script([{ kind: 'partial_error', afterChunks: 2, message: 'upstream died' }]);
    const s = setup(r);
    expect((await s.run('go')).stopReason).toBe('error');
    expect(s.counter.runs).toBe(0);
    expect(s.events.find((e) => e.type === 'error')).toMatchObject({ code: 'stream_incomplete' });
  });

  it('abort while the relay holds the stream open: returns aborted, the connection is closed, the next turn works', async () => {
    const r = await relay();
    r.script([{ kind: 'text', text: 'one two three four', chunks: 4, stallAfterChunks: 2 }]);
    const s = setup(r);
    const ac = new AbortController();
    const p = s.run('go', ac.signal);
    // wait until the first text has been shown, then abort
    for (let i = 0; i < 2000 && !s.events.some((e) => e.type === 'message_delta'); i++) {
      await new Promise((res) => setImmediate(res));
    }
    expect(s.events.some((e) => e.type === 'message_delta')).toBe(true);
    ac.abort();
    expect((await p).stopReason).toBe('aborted');
    await chatCalls(r)[0]!.closed;
    expect(chatCalls(r)[0]!.aborted).toBe(true);
    expect(validHistory(s.state.history)).toBe(true);
    r.script([{ kind: 'text', text: 'fresh' }]);
    expect((await s.run('again')).stopReason).toBe('complete');
  });

  it('no answer headers within the first-byte timeout: one call only (outcome unknown), reported as such', async () => {
    const r = await relay();
    r.script([{ kind: 'hang' }]);
    const s = setup(r, { firstByteTimeoutMs: 80 });
    expect((await s.run('go')).stopReason).toBe('error');
    expect(chatCalls(r)).toHaveLength(1);
    expect(s.events.find((e) => e.type === 'error')).toMatchObject({
      code: 'stream_first_byte',
      outcomeUnknown: true,
    });
  });

  it('a relay refusal (400) ends the turn with the relay text, without a retry', async () => {
    const r = await relay();
    r.script([
      {
        kind: 'http_error',
        status: 400,
        body: { error: { type: 'bad_request', message: 'context too long' } },
      },
    ]);
    const s = setup(r);
    expect((await s.run('go')).stopReason).toBe('error');
    expect(chatCalls(r)).toHaveLength(1);
    const e = s.events.find((x) => x.type === 'error') as { message: string; code: string };
    expect(e.code).toBe('relay_http');
    expect(e.message).toContain('context too long');
  });
});
