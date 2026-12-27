// SPDX-License-Identifier: Apache-2.0
//
// How the loop recognises what went wrong with the model call. The classification is structural (a name and the
// fields of the type), never `instanceof`: two copies of `@frapto/relay-client` in one process (a bundle that
// repeats a package, a linked workspace) make `instanceof` false for an error that really is a relay error.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Secret } from '@frapto/api-client';
import {
  createRelayBackend,
  RelayHttpError,
  RelayNetworkError,
  StreamInterrupted,
  type ChatBackend,
  type ChatEvent,
} from '@frapto/relay-client';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_LIMITS } from './limits.js';
import { runTurn } from './loop.js';
import { createRedactor } from './redact.js';
import { ToolRegistry } from './tools/registry.js';
import {
  classifyBackendError,
  LOOP_ERROR_CODES,
  type AgentDeps,
  type AgentEvent,
  type AgentState,
} from './types.js';

// ------------------------------------------------------------------ look-alikes (a second copy of the package)

class OtherCopyHttpError extends Error {
  readonly status: number;
  readonly type: string;
  readonly attempts: { target: string; class: string }[] | undefined;
  constructor(
    status: number,
    type: string,
    message: string,
    attempts?: { target: string; class: string }[],
  ) {
    super(message);
    this.name = 'RelayHttpError';
    this.status = status;
    this.type = type;
    this.attempts = attempts;
  }
}
class OtherCopyInterrupted extends Error {
  readonly reason: string;
  readonly partialText: string;
  readonly outcomeUnknown = true as const;
  constructor(reason: string, message: string, partialText = '') {
    super(message);
    this.name = 'StreamInterrupted';
    this.reason = reason;
    this.partialText = partialText;
  }
}
class OtherCopyNetworkError extends Error {
  readonly code: string | undefined;
  readonly outcomeUnknown: boolean;
  constructor(message: string, code: string | undefined, outcomeUnknown: boolean) {
    super(message);
    this.name = 'RelayNetworkError';
    this.code = code;
    this.outcomeUnknown = outcomeUnknown;
  }
}

// ------------------------------------------------------------------ classifyBackendError

describe('classifyBackendError', () => {
  it('classifyBackendError recognises the three error shapes without instanceof', () => {
    const attempts = [{ target: 'a', class: 'context_length' }];
    const http = new OtherCopyHttpError(429, 'all_targets_failed', 'nope', attempts);
    expect(http instanceof RelayHttpError).toBe(false);
    expect(classifyBackendError(http)).toEqual({
      kind: 'http',
      status: 429,
      type: 'all_targets_failed',
      attempts,
    });
    expect(classifyBackendError(new OtherCopyHttpError(500, 'x', 'y'))).toEqual({
      kind: 'http',
      status: 500,
      type: 'x',
    });

    for (const reason of [
      'dropped',
      'idle',
      'first_byte',
      'invalid_data',
      'too_large',
      'total_timeout',
    ] as const) {
      const s = new OtherCopyInterrupted(reason, 'cut', 'half');
      expect(s instanceof StreamInterrupted).toBe(false);
      expect(classifyBackendError(s)).toEqual({ kind: 'interrupted', reason, partialText: 'half' });
    }

    const n = new OtherCopyNetworkError('down', 'ECONNREFUSED', false);
    expect(n instanceof RelayNetworkError).toBe(false);
    expect(classifyBackendError(n)).toEqual({
      kind: 'network',
      code: 'ECONNREFUSED',
      outcomeUnknown: false,
    });
    expect(classifyBackendError(new OtherCopyNetworkError('down', undefined, true))).toEqual({
      kind: 'network',
      outcomeUnknown: true,
    });
  });

  it('classifyBackendError also recognises the real classes', () => {
    expect(classifyBackendError(new RelayHttpError(400, 'bad_request', 'm'))).toMatchObject({
      kind: 'http',
      status: 400,
    });
    expect(classifyBackendError(new StreamInterrupted('idle', 'm', 'p'))).toEqual({
      kind: 'interrupted',
      reason: 'idle',
      partialText: 'p',
    });
    expect(classifyBackendError(new RelayNetworkError('m', 'ECONNRESET', true))).toEqual({
      kind: 'network',
      code: 'ECONNRESET',
      outcomeUnknown: true,
    });
  });

  it('an object with a matching name but the wrong fields is not classified', () => {
    const named = (name: string, fields: Record<string, unknown>): Error =>
      Object.assign(new Error('x'), { name }, fields);
    // http: status must be a finite integer number, type a string
    expect(classifyBackendError(named('RelayHttpError', { status: '500', type: 't' }))).toBe(
      undefined,
    );
    expect(classifyBackendError(named('RelayHttpError', { status: 500 }))).toBe(undefined);
    expect(classifyBackendError(named('RelayHttpError', { status: 500.5, type: 't' }))).toBe(
      undefined,
    );
    expect(classifyBackendError(named('RelayHttpError', { status: NaN, type: 't' }))).toBe(
      undefined,
    );
    expect(classifyBackendError(named('RelayHttpError', { type: 't' }))).toBe(undefined);
    // interrupted: reason must be one of the known ones, partialText a string
    expect(
      classifyBackendError(named('StreamInterrupted', { reason: 'bogus', partialText: '' })),
    ).toBe(undefined);
    expect(classifyBackendError(named('StreamInterrupted', { reason: 'idle' }))).toBe(undefined);
    expect(
      classifyBackendError(named('StreamInterrupted', { reason: 'idle', partialText: 5 })),
    ).toBe(undefined);
    expect(
      classifyBackendError(named('StreamInterrupted', { reason: 'toString', partialText: '' })),
    ).toBe(undefined);
    // network: outcomeUnknown must be a boolean
    expect(classifyBackendError(named('RelayNetworkError', { code: 'X' }))).toBe(undefined);
    expect(classifyBackendError(named('RelayNetworkError', { outcomeUnknown: 'yes' }))).toBe(
      undefined,
    );
  });

  it('a malformed optional field is left out, it does not make the error look like another one', () => {
    const e = Object.assign(new Error('x'), {
      name: 'RelayHttpError',
      status: 502,
      type: 't',
      attempts: [{ target: 'a' }, 'b'],
    });
    expect(classifyBackendError(e)).toEqual({ kind: 'http', status: 502, type: 't' });
    const n = Object.assign(new Error('x'), {
      name: 'RelayNetworkError',
      code: 42,
      outcomeUnknown: true,
    });
    expect(classifyBackendError(n)).toEqual({ kind: 'network', outcomeUnknown: true });
  });

  it('an Error subclass of another name is not classified', () => {
    class NotOurs extends RelayHttpError {
      constructor() {
        super(500, 't', 'm');
        this.name = 'SomethingElse';
      }
    }
    expect(classifyBackendError(new NotOurs())).toBe(undefined);
    expect(classifyBackendError(new TypeError('boom'))).toBe(undefined);
    expect(classifyBackendError(new DOMException('aborted', 'AbortError'))).toBe(undefined);
    const wrongCase = Object.assign(new Error('x'), {
      name: 'relayhttperror',
      status: 500,
      type: 't',
    });
    expect(classifyBackendError(wrongCase)).toBe(undefined);
  });

  it('values that are not errors are not classified and never throw', () => {
    for (const v of [
      undefined,
      null,
      0,
      'RelayHttpError',
      42,
      Symbol('x'),
      [],
      {},
      () => 1,
      Object.create(null),
    ]) {
      expect(classifyBackendError(v)).toBe(undefined);
    }
    // hostile getters: a throwing property must not escape
    const hostile = {
      get name(): string {
        throw new Error('boom');
      },
    };
    expect(classifyBackendError(hostile)).toBe(undefined);
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error('trap');
        },
      },
    );
    expect(classifyBackendError(proxy)).toBe(undefined);
  });

  it('a field that only exists on the prototype chain of a plain object is not trusted', () => {
    const proto = { status: 500, type: 't' };
    const e = Object.create(proto) as Record<string, unknown>;
    e['name'] = 'RelayHttpError';
    e['message'] = 'm';
    expect(classifyBackendError(e)).toBe(undefined);
  });
});

// ------------------------------------------------------------------ the loop on top of it

function backendThrowing(
  thenThrow: unknown,
  events: ChatEvent[] = [],
): ChatBackend & {
  calls: () => number;
} {
  let n = 0;
  return {
    calls: () => n,
    stream() {
      n++;
      return (async function* () {
        for (const e of events) yield e;
        throw thenThrow;
      })();
    },
  };
}

async function runWith(backend: ChatBackend): Promise<{ events: AgentEvent[]; state: AgentState }> {
  const deps: AgentDeps = {
    backend,
    model: 'frapto/auto',
    tools: new ToolRegistry([]),
    gate: { decide: () => ({ kind: 'allow' }), remember: () => undefined },
    approver: { request: () => Promise.resolve('reject') },
    limits: { ...DEFAULT_LIMITS },
    redact: createRedactor([]),
    systemPrompt: 'SYSTEM',
    context: {
      workspace: {
        root: '/work',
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
      cwd: '/work',
      checkpoint: {
        beforeWrite: async () => {},
        afterWrite: async () => {},
        noteDirCreated: () => {},
        noteShell: () => {},
      },
      limits: { ...DEFAULT_LIMITS },
      env: { passthrough: [] },
    },
  };
  const state: AgentState = { history: [], turn: 0, totalTokens: 0, tainted: false };
  const events: AgentEvent[] = [];
  await runTurn(deps, state, 'hello', new AbortController().signal, (e) => void events.push(e));
  return { events, state };
}

const codes = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'error' ? [e.code] : []));

describe('runTurn: error classification', () => {
  it('the loop reports a stream drop from a duplicated relay-client the same as from the real one', async () => {
    const fake = await runWith(
      backendThrowing(new OtherCopyInterrupted('dropped', 'The stream broke.', 'part')),
    );
    const real = await runWith(
      backendThrowing(new StreamInterrupted('dropped', 'The stream broke.', 'part')),
    );
    const view = (r: { events: AgentEvent[]; state: AgentState }) => ({
      shape: r.events.map((e) => e.type),
      errors: r.events.filter((e) => e.type === 'error'),
      history: r.state.history,
      completed: r.events.filter((e) => e.type === 'turn_completed'),
    });
    expect(view(fake)).toEqual(view(real));
    expect(codes(fake.events)).toEqual(['stream_dropped']);
    // a drop is retried once, exactly as with the real class
    expect(fake.events.filter((e) => e.type === 'retrying')).toHaveLength(1);
    const err = fake.events.find((e) => e.type === 'error');
    expect(err).toMatchObject({ outcomeUnknown: true });
    // the text that had arrived is kept
    expect(fake.state.history.at(-1)).toMatchObject({ role: 'assistant', content: 'part' });
  });

  it('a duplicated relay-client error of each kind maps to the same code as the real one', async () => {
    const cases: [unknown, unknown][] = [
      [
        new OtherCopyHttpError(401, 'unauthorized', 'no'),
        new RelayHttpError(401, 'unauthorized', 'no'),
      ],
      [new OtherCopyHttpError(504, 'timeout', 'slow'), new RelayHttpError(504, 'timeout', 'slow')],
      [
        new OtherCopyNetworkError('The relay cannot be reached.', 'ECONNREFUSED', false),
        new RelayNetworkError('The relay cannot be reached.', 'ECONNREFUSED', false),
      ],
      [
        new OtherCopyInterrupted('first_byte', 'No answer.'),
        new StreamInterrupted('first_byte', 'No answer.'),
      ],
      [
        new OtherCopyInterrupted('invalid_data', 'Bad data.'),
        new StreamInterrupted('invalid_data', 'Bad data.'),
      ],
    ];
    for (const [fake, real] of cases) {
      const a = await runWith(backendThrowing(fake));
      const b = await runWith(backendThrowing(real));
      expect(a.events.filter((e) => e.type === 'error')).toEqual(
        b.events.filter((e) => e.type === 'error'),
      );
      expect(a.events.map((e) => e.type)).toEqual(b.events.map((e) => e.type));
    }
  });

  it('total_timeout is its own code and is not retried', async () => {
    expect(LOOP_ERROR_CODES).toContain('stream_total_timeout');
    const b = backendThrowing(new OtherCopyInterrupted('total_timeout', 'Took too long.', 'x'));
    const r = await runWith(b);
    expect(codes(r.events)).toEqual(['stream_total_timeout']);
    expect(b.calls()).toBe(1);
    expect(r.events.some((e) => e.type === 'retrying')).toBe(false);
  });

  it('total_timeout is reported as StreamInterrupted with reason total_timeout and is not retried by the loop', async () => {
    // the real class of relay-client (its `reason` type must allow it), thrown after some text had come
    const b = backendThrowing(new StreamInterrupted('total_timeout', 'Took too long.', 'so far'));
    const r = await runWith(b);
    expect(codes(r.events)).toEqual(['stream_total_timeout']);
    expect(r.events.find((e) => e.type === 'error')).toMatchObject({ outcomeUnknown: true });
    expect(b.calls()).toBe(1);
    expect(r.events.some((e) => e.type === 'retrying')).toBe(false);
    expect(r.state.history.at(-1)).toMatchObject({ role: 'assistant', content: 'so far' });

    // and from the real backend: a stream that trickles bytes for ever is cut by its own deadline
    vi.useFakeTimers();
    try {
      let calls = 0;
      const enc = new TextEncoder();
      const trickle = (async (_u: unknown, init?: RequestInit) => {
        calls++;
        let timer: ReturnType<typeof setTimeout> | undefined;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              const tick = () => {
                c.enqueue(
                  enc.encode(
                    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'x' }, finish_reason: null }] })}\n\n`,
                  ),
                );
                timer = setTimeout(tick, 1000);
              };
              timer = setTimeout(tick, 1000);
              init?.signal?.addEventListener('abort', () => {
                clearTimeout(timer);
                c.error(new DOMException('aborted', 'AbortError'));
              });
            },
            cancel() {
              clearTimeout(timer);
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }) as typeof fetch;
      const backend = createRelayBackend(
        {
          baseUrl: 'http://127.0.0.1:9',
          token: new Secret('frl_loop_total_deadline'),
          source: 'env',
          warnings: [],
        },
        { fetch: trickle, idleTimeoutMs: 5000, limits: { totalTimeoutMs: 10_000 } },
      );
      let result: Awaited<ReturnType<typeof runWith>> | undefined;
      void runWith(backend).then((x) => (result = x));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(result).toBeDefined();
      expect(codes(result!.events)).toEqual(['stream_total_timeout']);
      expect(result!.events.some((e) => e.type === 'retrying')).toBe(false);
      expect(calls).toBe(1);
      expect(result!.state.history.at(-1)).toMatchObject({ role: 'assistant' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('an http error event carries the typed httpStatus, every other error does not', async () => {
    for (const status of [401, 429, 504]) {
      for (const make of [
        () => new OtherCopyHttpError(status, 'x', 'm'),
        () => new RelayHttpError(status, 'x', 'm'),
      ]) {
        const r = await runWith(backendThrowing(make()));
        const e = r.events.find((x) => x.type === 'error');
        expect(e, String(status)).toMatchObject({ code: 'relay_http', httpStatus: status });
      }
    }
    for (const other of [
      new OtherCopyNetworkError('down', 'ECONNREFUSED', false),
      new OtherCopyInterrupted('idle', 'quiet'),
      new TypeError('boom'),
    ]) {
      const r = await runWith(backendThrowing(other));
      const e = r.events.find((x) => x.type === 'error');
      expect(e).toBeDefined();
      expect('httpStatus' in e!).toBe(false);
    }
    // a failure that is not an exception from the backend (a stream that ended without done) has none either
    const r = await runWith({
      stream: () =>
        (async function* () {
          yield { type: 'text', delta: 'x' } as ChatEvent;
        })(),
    });
    expect(r.events.some((x) => x.type === 'error' && 'httpStatus' in x)).toBe(false);
  });

  it('only a dropped or an idle stream is retried, once; the other interruptions are not', async () => {
    const retried: Record<string, number> = {};
    for (const reason of [
      'dropped',
      'idle',
      'first_byte',
      'invalid_data',
      'too_large',
      'total_timeout',
    ]) {
      const b = backendThrowing(new OtherCopyInterrupted(reason, 'cut'));
      await runWith(b);
      retried[reason] = b.calls();
    }
    expect(retried).toEqual({
      dropped: 2,
      idle: 2,
      first_byte: 1,
      invalid_data: 1,
      too_large: 1,
      total_timeout: 1,
    });
  });

  it('the sentence of a refusal names the status, the relay type and the relay text', async () => {
    const r = await runWith(
      backendThrowing(new OtherCopyHttpError(429, 'all_targets_failed', 'every target failed')),
    );
    const e = r.events.find((x) => x.type === 'error');
    expect(e).toMatchObject({
      message: 'The relay refused the request (HTTP 429, all_targets_failed): every target failed',
    });
  });

  it('an Error that only has a relay name but the wrong fields is an internal error, and says so', async () => {
    const odd = Object.assign(new Error('weird'), { name: 'RelayHttpError', status: 'abc' });
    const r = await runWith(backendThrowing(odd));
    expect(codes(r.events)).toEqual(['internal']);
  });

  it('a text that merely says it is a relay error does not become one (the data path never classifies)', async () => {
    // model output that looks like an error object is data: only an exception from the backend is classified
    const events: ChatEvent[] = [
      { type: 'text', delta: '{"name":"RelayHttpError","status":401,"type":"unauthorized"}' },
      { type: 'done', finishReason: 'stop', toolCalls: [], partial: false },
    ];
    const b: ChatBackend = {
      stream: () =>
        (async function* () {
          for (const e of events) yield e;
        })(),
    };
    const r = await runWith(b);
    expect(codes(r.events)).toEqual([]);
    expect(r.events.at(-1)).toMatchObject({ type: 'turn_completed', stopReason: 'complete' });
  });

  it('loop.ts does not import error classes from relay-client', () => {
    const src = readFileSync(fileURLToPath(new URL('./loop.ts', import.meta.url)), 'utf8');
    const imports = [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'@frapto\/relay-client'/g)];
    expect(imports.length).toBeGreaterThan(0);
    const values = imports
      .flatMap((m) => m[1]!.split(','))
      .map((s) => s.trim())
      .filter((s) => s !== '' && !s.startsWith('type '));
    // what is left may only be pure functions and constants: a duplicated package does no harm to those
    expect(values.sort()).toEqual(['INVALID_TOOL_NAME', 'MAX_TIMER_MS', 'parseToolArguments']);
    expect(src).not.toMatch(/instanceof\s+(RelayHttpError|RelayNetworkError|StreamInterrupted)/);
    expect(src).not.toMatch(/import\s+\*\s+as\s+\w+\s+from\s+'@frapto\/relay-client'/);
  });
});
