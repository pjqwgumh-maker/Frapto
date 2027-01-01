// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError } from '@frapto/api-client';
import { act, renderHook } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  baseData,
  counterRand,
  makeRedactor,
  OTHER_SECRET,
  RELAY_TOKEN,
  SHAPES,
} from './context/testkit';
import { ASSISTANT_PORT_METHODS, type AssistantPort } from './port';
import { mapChatFailure, mapError } from './errors';
import { SYSTEM_PROMPT } from './reply/prompt';
import { MAX_REPLY_TOKENS, useAssistant, type AssistantOptions } from './useAssistant';

const LEAK = 'sk-LEAK <script>alert(1)</script> ' + OTHER_SECRET;

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

const ok = (content: unknown) => ({
  status: 200,
  requestId: 'req_1',
  body: { choices: [{ message: { role: 'assistant', content } }] },
});

type ChatReq = { model: string; messages: { role: string; content: string }[] } & Record<
  string,
  unknown
>;

const cfg = (config: unknown) => ({
  config,
  etag: 'e',
  activeEtag: 'e',
  valid: true,
  problems: [],
  warnings: [],
});

function makePort(over: Partial<Record<string, unknown>> = {}) {
  const data = baseData();
  const accessed = new Set<string>();
  const chat = vi.fn<(req: ChatReq, o?: { signal?: AbortSignal }) => Promise<unknown>>(() =>
    Promise.resolve(ok('Hello there')),
  );
  const impl: Record<string, unknown> = {
    getConfig: vi.fn(() => Promise.resolve(cfg(data.config))),
    listRoutes: vi.fn(() => Promise.resolve({ routes: data.routes, etag: 'e' })),
    listProviders: vi.fn(() => Promise.resolve({ providers: data.providers, etag: 'e' })),
    listKeys: vi.fn(() => Promise.resolve({ keys: data.keys })),
    healthDeep: vi.fn(() => Promise.resolve(data.health)),
    listLogs: vi.fn(() => Promise.resolve({ requests: data.logs })),
    getLog: vi.fn(() => Promise.resolve(data.logs[0])),
    simulateRoute: vi.fn(() => Promise.reject(new Error('never'))),
    chat,
    ...over,
  };
  const port = new Proxy(impl, {
    get(t, p) {
      accessed.add(String(p));
      return Reflect.get(t, p) as unknown;
    },
  }) as unknown as AssistantPort;
  return { port, impl, chat: impl.chat as typeof chat, accessed, data };
}

function setup(
  over: Partial<AssistantOptions> = {},
  portOver: Partial<Record<string, unknown>> = {},
) {
  const p = makePort(portOver);
  const epoch = {};
  const redactor = vi.fn(() => Promise.resolve(makeRedactor()));
  const props: AssistantOptions = {
    port: p.port,
    redactor,
    epoch,
    lang: 'en',
    rand: counterRand(),
    ...over,
  };
  const h = renderHook((o: AssistantOptions) => useAssistant(o), { initialProps: props });
  const act1 = async (f: () => Promise<void> | void) => {
    await act(async () => {
      await f();
    });
  };
  return { ...p, ...h, props, redactor, act1 };
}

const sent = (chat: ReturnType<typeof makePort>['chat'], i = 0): ChatReq => chat.mock.calls[i]![0];

let logs: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});
const consoleText = (): string => JSON.stringify(logs.flatMap((l) => l.mock.calls));

async function toReview(s: ReturnType<typeof setup>, q = 'why does fast fail?') {
  await s.act1(() => s.result.current.setRoute('fast'));
  await s.act1(() => s.result.current.ask(q));
}

describe('useAssistant: ask only reads', () => {
  it('reads data on ask but sends nothing until confirm', async () => {
    const s = setup();
    await toReview(s);
    expect(s.chat).toHaveBeenCalledTimes(0);
    expect(s.impl.getConfig).toHaveBeenCalledTimes(1);
    expect(s.impl.listRoutes).toHaveBeenCalledTimes(1);
    expect(s.result.current.phase.kind).toBe('review');
    const ph = s.result.current.phase;
    if (ph.kind !== 'review') throw new Error('x');
    expect(ph.question).toBe('why does fast fail?');
    expect(ph.pack.text).toContain('fast');
    expect(ph.pack.summary.sections.length).toBeGreaterThan(0);
    expect(s.result.current.turns).toEqual([]);
  });

  it('refuses with no_route when no route is chosen, without reading or sending', async () => {
    const s = setup();
    await s.act1(() => s.result.current.ask('hi'));
    expect(s.result.current.phase).toEqual({ kind: 'error', code: 'no_route' });
    expect(s.chat).not.toHaveBeenCalled();
    expect(s.impl.getConfig).not.toHaveBeenCalled();
  });

  it('reads the log row for a log scope and nothing else extra', async () => {
    const s = setup();
    await s.act1(() => s.result.current.setRoute('fast'));
    await s.act1(() => s.result.current.ask('x', { kind: 'log', id: 'req_1' }));
    expect(s.impl.getLog).toHaveBeenCalledWith('req_1', expect.anything());
    expect(s.impl.simulateRoute).not.toHaveBeenCalled();
  });

  it('shows a question with a secret in it only in masked form, and sends that form', async () => {
    const s = setup();
    await toReview(s, `is ${RELAY_TOKEN} and ${OTHER_SECRET} ok?`);
    const ph = s.result.current.phase;
    if (ph.kind !== 'review') throw new Error('x');
    expect(ph.question).not.toContain(RELAY_TOKEN);
    expect(ph.question).not.toContain(OTHER_SECRET);
    await s.act1(() => s.result.current.confirm());
    expect(JSON.stringify(sent(s.chat))).not.toContain(OTHER_SECRET);
  });

  it('strips control characters from the question and caps its length', async () => {
    const s = setup();
    await toReview(s, 'a\u001b[31mred\u202e' + 'x'.repeat(5000));
    const ph = s.result.current.phase;
    if (ph.kind !== 'review') throw new Error('x');
    expect(ph.question).not.toMatch(/[\u001b\u202e]/);
    expect(ph.question.length).toBeLessThanOrEqual(2000);
  });

  it('ignores an empty question', async () => {
    const s = setup();
    await toReview(s, '   ');
    expect(s.result.current.phase.kind).toBe('idle');
    expect(s.impl.getConfig).not.toHaveBeenCalled();
  });

  it('keeps going when one read fails, and fails with a fixed code when all do', async () => {
    const s = setup({}, { listKeys: vi.fn(() => Promise.reject(new NetworkError(LEAK))) });
    await toReview(s);
    expect(s.result.current.phase.kind).toBe('review');
    const all = Object.fromEntries(
      ['getConfig', 'listRoutes', 'listProviders', 'listKeys', 'healthDeep', 'listLogs'].map(
        (m) => [
          m,
          vi.fn(() =>
            Promise.reject(new AdminApiError({ status: 401, type: 'unauthorized', message: LEAK })),
          ),
        ],
      ),
    );
    const t = setup({}, all);
    await toReview(t);
    expect(t.result.current.phase).toEqual({ kind: 'error', code: 'unauthorized' });
    expect(t.chat).not.toHaveBeenCalled();
  });
});

describe('useAssistant: confirm', () => {
  it('confirm sends exactly one chat with no tools and stream=false', async () => {
    const s = setup();
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).toHaveBeenCalledTimes(1);
    const req = sent(s.chat);
    expect(req.model).toBe('fast');
    expect(req.stream).toBe(false);
    expect(req.max_tokens).toBe(MAX_REPLY_TOKENS);
    // the value itself, so raising the cap is a visible decision (it is what the review promises)
    expect(req.max_tokens).toBe(2048);
    expect(Object.keys(req).sort()).toEqual(['max_tokens', 'messages', 'model', 'stream']);
    expect(req.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
    expect(s.result.current.turns.map((t) => t.role)).toEqual(['user', 'assistant']);
  });

  it('sends exactly the reviewed pack text and question, nothing else', async () => {
    const s = setup();
    await toReview(s);
    const ph = s.result.current.phase;
    if (ph.kind !== 'review') throw new Error('x');
    await s.act1(() => s.result.current.confirm());
    const user = sent(s.chat).messages[1]!.content;
    expect(user).toContain(ph.pack.text);
    expect(user).toContain(ph.question);
    expect(user.length).toBeLessThan(ph.pack.text.length + ph.question.length + 200);
  });

  it('does not touch the network again on a second confirm (double click)', async () => {
    const s = setup();
    await toReview(s);
    await s.act1(async () => {
      const a = s.result.current.confirm();
      const b = s.result.current.confirm();
      await Promise.all([a, b]);
    });
    expect(s.chat).toHaveBeenCalledTimes(1);
  });

  it('re-asks for review when the context changed between review and confirm', async () => {
    const s = setup();
    await toReview(s);
    const first = s.result.current.phase;
    const routes = s.impl.listRoutes as ReturnType<typeof vi.fn>;
    routes.mockImplementation(() =>
      Promise.resolve({
        routes: [{ name: 'fast', category: 'chat', strategy: 'priority', targets: [] }],
        etag: 'e2',
      }),
    );
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).not.toHaveBeenCalled();
    const now = s.result.current.phase;
    expect(now.kind).toBe('review');
    if (now.kind !== 'review' || first.kind !== 'review') throw new Error('x');
    expect(now.pack.text).not.toBe(first.pack.text);
    // The person confirms what is now shown: the second confirm sends that.
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).toHaveBeenCalledTimes(1);
    expect(sent(s.chat).messages[1]!.content).toContain(now.pack.text);
  });

  it('rebuilds the same text when nothing changed (the boundaries are replayed)', async () => {
    const s = setup();
    await toReview(s);
    const ph = s.result.current.phase;
    if (ph.kind !== 'review') throw new Error('x');
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).toHaveBeenCalledTimes(1);
    expect(sent(s.chat).messages[1]!.content).toContain(ph.pack.text);
  });

  it('is a no-op outside review: idle, waiting, error', async () => {
    const s = setup();
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).not.toHaveBeenCalled();
    await s.act1(() => s.result.current.ask('hi')); // no route: error
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).not.toHaveBeenCalled();
    expect(s.result.current.phase.kind).toBe('error');

    const d = deferred<ReturnType<typeof ok>>();
    const t = setup({}, { chat: vi.fn(() => d.promise) });
    await toReview(t);
    let p!: Promise<void>;
    await t.act1(() => {
      p = t.result.current.confirm();
    });
    expect(t.result.current.phase.kind).toBe('waiting');
    await t.act1(() => t.result.current.confirm());
    expect((t.impl.chat as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    d.resolve(ok('x'));
    await t.act1(() => p);
  });

  it('ask while waiting is ignored (no new reads)', async () => {
    const d = deferred<ReturnType<typeof ok>>();
    const s = setup({}, { chat: vi.fn(() => d.promise) });
    await toReview(s);
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.confirm();
    });
    const reads = (s.impl.getConfig as ReturnType<typeof vi.fn>).mock.calls.length;
    await s.act1(() => s.result.current.ask('another'));
    expect((s.impl.getConfig as ReturnType<typeof vi.fn>).mock.calls.length).toBe(reads);
    expect(s.result.current.phase.kind).toBe('waiting');
    d.resolve(ok('x'));
    await s.act1(() => p);
    expect(s.result.current.phase.kind).toBe('idle');
  });

  it('a new ask in review replaces the review; an older slow ask cannot overwrite it', async () => {
    const slow = deferred<unknown>();
    let n = 0;
    const s = setup(
      {},
      {
        getConfig: vi.fn(() => {
          n += 1;
          return n === 1 ? slow.promise : Promise.resolve(cfg(baseData().config));
        }),
      },
    );
    await s.act1(() => s.result.current.setRoute('fast'));
    let first!: Promise<void>;
    await s.act1(() => {
      first = s.result.current.ask('first question');
    });
    await s.act1(() => s.result.current.ask('second question'));
    slow.resolve(cfg(baseData().config));
    await s.act1(() => first);
    const ph = s.result.current.phase;
    expect(ph.kind === 'review' && ph.question).toBe('second question');
  });

  it('puts the reply through the parser only: markup stays text, a bad proposal is rejected', async () => {
    const evil =
      'ok <img src=x onerror=1> [a](javascript:alert(1)) \u001b[31m\n```toml\n[[providers]]\nid="x"\nkeys=["' +
      SHAPES[0]!.value +
      '"]\n```';
    const s = setup({}, { chat: vi.fn(() => Promise.resolve(ok(evil))) });
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    const t = s.result.current.turns[1]!;
    if (t.role !== 'assistant') throw new Error('x');
    const all = JSON.stringify(t.parsed);
    expect(all).not.toContain('\u001b');
    expect(all).not.toContain(SHAPES[0]!.value);
    expect(t.parsed.proposals.every((p) => !p.verdict.ok)).toBe(true);
    expect(t.parsed.blocks[0]).toMatchObject({ kind: 'text' });
  });
});

describe('useAssistant: secrets', () => {
  it('the request body contains neither the token nor any registered secret', async () => {
    const data = baseData();
    const dirty = {
      getConfig: vi.fn(() => Promise.resolve(cfg(data.config))),
      listProviders: vi.fn(() =>
        Promise.resolve({
          providers: [
            {
              ...data.providers[0]!,
              base_url: `https://h.example/${OTHER_SECRET}/${RELAY_TOKEN}`,
              id: `p-${btoa(OTHER_SECRET)}`,
            },
          ],
          etag: 'e',
        }),
      ),
      listLogs: vi.fn(() =>
        Promise.resolve({
          requests: [{ ...data.logs[0]!, route: `r ${RELAY_TOKEN}`, client: SHAPES[0]!.value }],
        }),
      ),
    };
    const s = setup({}, dirty);
    await toReview(s, `${OTHER_SECRET}`);
    await s.act1(() => s.result.current.confirm());
    const body = JSON.stringify(sent(s.chat));
    const state = JSON.stringify([s.result.current.phase, s.result.current.turns]);
    for (const secret of [RELAY_TOKEN, OTHER_SECRET, btoa(OTHER_SECRET), SHAPES[0]!.value]) {
      expect(body).not.toContain(secret);
      expect(state).not.toContain(secret);
    }
    expect(s.redactor).toHaveBeenCalled();
  });

  it('a reply that echoes a secret is masked in the turn and in the next request', async () => {
    const s = setup(
      {},
      { chat: vi.fn(() => Promise.resolve(ok(`token is ${OTHER_SECRET} \u001b[2J ok`))) },
    );
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    expect(JSON.stringify(s.result.current.turns)).not.toContain(OTHER_SECRET);
    await s.act1(() => s.result.current.ask('and then?'));
    await s.act1(() => s.result.current.confirm());
    const second = JSON.stringify(sent(s.chat, 1));
    expect(second).not.toContain(OTHER_SECRET);
    expect(second).not.toContain('\u001b');
  });

  it('never writes to storage or the console', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const s = setup();
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    expect(set).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(consoleText()).toBe('[]');
  });

  it('the source names no storage, timer, clock or console', () => {
    const src = readFileSync(join(import.meta.dirname, 'useAssistant.ts'), 'utf8');
    for (const word of [
      'localStorage',
      'sessionStorage',
      'indexedDB',
      'setTimeout',
      'setInterval',
      'Date.now',
      'new Date',
      'console.',
      'Math.random',
    ]) {
      expect(src, word).not.toContain(word);
    }
    const errs = readFileSync(join(import.meta.dirname, 'errors.ts'), 'utf8');
    expect(errs).not.toContain('console.');
    expect(errs).not.toMatch(/\.message\b/);
  });

  it('never calls any method outside AssistantPort', async () => {
    const s = setup();
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    for (const name of s.accessed) {
      expect(ASSISTANT_PORT_METHODS as readonly string[], name).toContain(name);
    }
    expect(s.accessed.size).toBeGreaterThan(0);
  });
});

describe('useAssistant: errors', () => {
  const peer = (status: number, type = 'x') => new AdminApiError({ status, type, message: LEAK });

  it.each([
    [peer(401, 'unauthorized'), 'unauthorized'],
    [peer(403, 'forbidden'), 'unauthorized'],
    [peer(429, 'rate_limited'), 'rate_limited'],
    [peer(503, 'unavailable'), 'unreachable'],
    [peer(502, 'bad_gateway'), 'unreachable'],
    [peer(504, 'timeout'), 'unreachable'],
    [new NetworkError(LEAK), 'unreachable'],
    [peer(500, 'internal'), 'unexpected'],
    [peer(418, 'tea_pot'), 'unexpected'],
    [new Error(LEAK), 'unexpected'],
    [LEAK, 'unexpected'],
    [null, 'unexpected'],
  ])('maps a thrown %# to a fixed code and never stores the peer message', async (err, code) => {
    const s = setup({}, { chat: vi.fn(() => Promise.reject(err)) });
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    const ph = s.result.current.phase;
    expect(ph.kind).toBe('error');
    if (ph.kind !== 'error') throw new Error('x');
    expect(ph.code).toBe(code);
    const all = JSON.stringify([ph, s.result.current.turns]) + consoleText();
    expect(all).not.toContain('LEAK');
    expect(all).not.toContain('script');
    expect(all).not.toContain(OTHER_SECRET);
    expect(s.chat).toHaveBeenCalledTimes(1);
    expect(s.result.current.turns).toEqual([]);
  });

  it.each([
    [401, 'unauthorized'],
    [429, 'rate_limited'],
    [503, 'unreachable'],
    [504, 'unreachable'],
    [500, 'unexpected'],
    [400, 'unexpected'],
  ])('maps a returned status %i to %s without reading its body text', async (status, code) => {
    const body = { error: { type: 'upstream', message: LEAK } };
    const s = setup({}, { chat: vi.fn(() => Promise.resolve({ status, requestId: 'r', body })) });
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    const ph = s.result.current.phase;
    expect(ph).toMatchObject({ kind: 'error', code });
    expect(JSON.stringify(ph) + consoleText()).not.toContain('LEAK');
  });

  it('marks 504 and network failures after the send as outcome unknown, and does not retry', async () => {
    for (const err of [new NetworkError('x'), peer(504, 'timeout')]) {
      const s = setup({}, { chat: vi.fn(() => Promise.reject(err)) });
      await toReview(s);
      await s.act1(() => s.result.current.confirm());
      expect(s.result.current.phase).toMatchObject({ kind: 'error', outcomeUnknown: true });
      await s.act1(() => Promise.resolve());
      expect(s.chat).toHaveBeenCalledTimes(1);
    }
    const s = setup({}, { chat: vi.fn(() => Promise.reject(peer(429, 'rate_limited'))) });
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    expect(s.result.current.phase).toMatchObject({ kind: 'error', code: 'rate_limited' });
    expect(JSON.stringify(s.result.current.phase)).not.toContain('outcomeUnknown');
  });

  it.each([
    ['not an object', 'text'],
    ['no choices', {}],
    ['empty choices', { choices: [] }],
    ['content not a string', { choices: [{ message: { content: { a: LEAK } } }] }],
    ['empty content', { choices: [{ message: { content: '   ' } }] }],
    ['tool call only', { choices: [{ message: { content: null, tool_calls: [{ x: LEAK }] } }] }],
  ])('a 200 with %s is bad_reply and shows nothing from it', async (_n, body) => {
    const s = setup(
      {},
      { chat: vi.fn(() => Promise.resolve({ status: 200, requestId: 'r', body })) },
    );
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    expect(s.result.current.phase).toMatchObject({ kind: 'error', code: 'bad_reply' });
    expect(JSON.stringify(s.result.current.phase)).not.toContain('LEAK');
    expect(s.result.current.turns).toEqual([]);
  });

  it('mapError and mapChatFailure are total over odd inputs', () => {
    for (const v of [undefined, 0, {}, [], Symbol('x'), () => 1, { status: 'x', type: 5 }]) {
      expect(mapError(v)).toBe('unexpected');
    }
    expect(mapChatFailure(200)).toBeUndefined();
    expect(mapChatFailure(299)).toBeUndefined();
    expect(mapChatFailure(300)).toBe('unexpected');
  });

  it('an error can be left by a new ask or by cancel', async () => {
    const s = setup({}, { chat: vi.fn(() => Promise.reject(new NetworkError('x'))) });
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    expect(s.result.current.phase.kind).toBe('error');
    await s.act1(() => s.result.current.ask('again'));
    expect(s.result.current.phase.kind).toBe('review');
    await s.act1(() => s.result.current.confirm());
    expect(s.result.current.phase.kind).toBe('error');
    s.result.current.cancel();
    await s.act1(() => undefined);
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
  });
});

describe('useAssistant: cancel, reset, late replies', () => {
  it('cancel aborts the in flight call and returns to idle without a turn', async () => {
    const d = deferred<ReturnType<typeof ok>>();
    const s = setup({}, { chat: vi.fn(() => d.promise) });
    await toReview(s);
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.confirm();
    });
    const signal = s.chat.mock.calls[0]![1]!.signal!;
    expect(signal.aborted).toBe(false);
    await s.act1(() => s.result.current.cancel());
    expect(signal.aborted).toBe(true);
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
    d.resolve(ok('LATE REPLY'));
    await s.act1(() => p);
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
    expect(s.result.current.turns).toEqual([]);
  });

  it('a late failure after cancel is ignored too', async () => {
    const d = deferred<ReturnType<typeof ok>>();
    const s = setup({}, { chat: vi.fn(() => d.promise) });
    await toReview(s);
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.confirm();
    });
    await s.act1(() => s.result.current.cancel());
    d.reject(new NetworkError(LEAK));
    await s.act1(() => p);
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
  });

  it('cancel in review drops the review and sends nothing', async () => {
    const s = setup();
    await toReview(s);
    await s.act1(() => s.result.current.cancel());
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).not.toHaveBeenCalled();
  });

  it('cancel while the data is still being read stops the ask', async () => {
    const slow = deferred<unknown>();
    const s = setup({}, { getConfig: vi.fn(() => slow.promise) });
    await s.act1(() => s.result.current.setRoute('fast'));
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.ask('q');
    });
    await s.act1(() => s.result.current.cancel());
    slow.resolve(cfg(baseData().config));
    await s.act1(() => p);
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
  });

  it('cancel on idle changes nothing', async () => {
    const s = setup();
    await s.act1(() => s.result.current.cancel());
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
  });

  it('unmount aborts the call and a late reply touches nothing', async () => {
    const d = deferred<ReturnType<typeof ok>>();
    const s = setup({}, { chat: vi.fn(() => d.promise) });
    await toReview(s);
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.confirm();
    });
    const signal = s.chat.mock.calls[0]![1]!.signal!;
    s.unmount();
    expect(signal.aborted).toBe(true);
    d.resolve(ok('late'));
    await p;
    expect(consoleText()).toBe('[]');
  });

  it('reset on token rotation (epoch change) clears history and aborts a call', async () => {
    const s = setup();
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    expect(s.result.current.turns.length).toBe(2);
    const d = deferred<ReturnType<typeof ok>>();
    (s.impl.chat as ReturnType<typeof vi.fn>).mockImplementation(() => d.promise);
    await s.act1(() => s.result.current.ask('again'));
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.confirm();
    });
    const signal = s.chat.mock.calls[1]![1]!.signal!;
    s.rerender({ ...s.props, epoch: {} });
    expect(signal.aborted).toBe(true);
    expect(s.result.current.turns).toEqual([]);
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
    d.resolve(ok('late'));
    await s.act1(() => p);
    expect(s.result.current.turns).toEqual([]);
  });

  it('reset() clears turns, phase and the chosen route is kept', async () => {
    const s = setup();
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    await s.act1(() => s.result.current.reset());
    expect(s.result.current.turns).toEqual([]);
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
    expect(s.result.current.route).toBe('fast');
  });

  it('a rerender with the same epoch keeps the conversation', async () => {
    const s = setup();
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    s.rerender({ ...s.props });
    expect(s.result.current.turns.length).toBe(2);
  });

  it('keeps its identity: ask, confirm, cancel and reset do not change between renders', async () => {
    const s = setup();
    const a = s.result.current;
    await toReview(s);
    expect([a.ask, a.confirm, a.cancel, a.reset]).toEqual([
      s.result.current.ask,
      s.result.current.confirm,
      s.result.current.cancel,
      s.result.current.reset,
    ]);
  });
});

describe('useAssistant: history', () => {
  it('keeps at most 20 turns and 6 round trips in the request', async () => {
    const s = setup();
    await s.act1(() => s.result.current.setRoute('fast'));
    for (let i = 0; i < 13; i++) {
      await s.act1(() => s.result.current.ask(`question ${i}`));
      await s.act1(() => s.result.current.confirm());
    }
    expect(s.result.current.turns.length).toBe(20);
    const first = s.result.current.turns[0]!;
    expect(first.role === 'user' && first.text).toBe('question 3');
    const last = s.chat.mock.calls[12]![0];
    expect(last.messages.length).toBe(1 + 12 + 1);
    expect(last.messages[1]!.content).toBe('question 6');
    expect(last.messages.map((m) => m.role).slice(1, 3)).toEqual(['user', 'assistant']);
  });

  it('sends the sanitised text of earlier replies, with code blocks fenced', async () => {
    const reply = 'before\n```toml\n[defaults]\nchat = "fast"\n```\nafter\u001b[31m';
    const s = setup({}, { chat: vi.fn(() => Promise.resolve(ok(reply))) });
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    await s.act1(() => s.result.current.ask('next'));
    await s.act1(() => s.result.current.confirm());
    const msgs = sent(s.chat, 1).messages;
    const prev = msgs[2]!.content;
    expect(prev).toContain('before');
    expect(prev).toContain('```toml');
    expect(prev).not.toContain('\u001b');
    expect(msgs[1]).toEqual({ role: 'user', content: 'why does fast fail?' });
  });

  it('the review says how many earlier messages will go too', async () => {
    const s = setup();
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    await s.act1(() => s.result.current.ask('two'));
    const ph = s.result.current.phase;
    expect(ph.kind === 'review' && ph.history).toBe(2);
  });

  it('puts the language of the UI into the system prompt', async () => {
    const s = setup({ lang: 'ja' });
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    expect(sent(s.chat).messages[0]!.content).toContain('日本語');
  });
});

describe('useAssistant: more guards', () => {
  it('re-reviews when the context changed by one character only', async () => {
    const s = setup();
    await toReview(s);
    (s.impl.listRoutes as ReturnType<typeof vi.fn>).mockImplementation(() =>
      Promise.resolve({
        routes: [{ ...s.data.routes[0]!, name: 'fasu' }],
        etag: 'e',
      }),
    );
    const before = s.result.current.phase;
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).not.toHaveBeenCalled();
    expect(s.result.current.phase.kind).toBe('review');
    expect(s.result.current.phase).not.toEqual(before);
  });

  it('uses the route that was reviewed even if the choice changes while it waits', async () => {
    const gate = deferred<unknown>();
    const s = setup();
    await toReview(s);
    (s.impl.listRoutes as ReturnType<typeof vi.fn>).mockImplementation(() => gate.promise);
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.confirm();
    });
    await s.act1(() => s.result.current.setRoute('other'));
    gate.resolve({ routes: s.data.routes, etag: 'e' });
    await s.act1(() => p);
    expect(sent(s.chat).model).toBe('fast');
  });

  it('a cancel while the redactor is still being made stops the ask before any read', async () => {
    const gate = deferred<ReturnType<typeof makeRedactor>>();
    const s = setup({ redactor: () => gate.promise });
    await s.act1(() => s.result.current.setRoute('fast'));
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.ask('q');
    });
    await s.act1(() => s.result.current.cancel());
    gate.resolve(makeRedactor());
    await s.act1(() => p);
    expect(s.impl.getConfig).not.toHaveBeenCalled();
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
  });

  it('a read that fails after a cancel does not bring an error back', async () => {
    const all = Object.fromEntries(
      ['getConfig', 'listRoutes', 'listProviders', 'listKeys', 'healthDeep', 'listLogs'].map(
        (m) => [m, vi.fn(() => gate.promise)],
      ),
    );
    const gate = deferred<unknown>();
    const s = setup({}, all);
    await s.act1(() => s.result.current.setRoute('fast'));
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.ask('q');
    });
    await s.act1(() => s.result.current.cancel());
    gate.reject(new NetworkError(LEAK));
    await s.act1(() => p);
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
  });

  it('a read that fails before the send is not an unknown outcome', async () => {
    const s = setup();
    await toReview(s);
    for (const m of [
      'getConfig',
      'listRoutes',
      'listProviders',
      'listKeys',
      'healthDeep',
      'listLogs',
    ]) {
      (s.impl[m] as ReturnType<typeof vi.fn>).mockImplementation(() =>
        Promise.reject(new NetworkError(LEAK)),
      );
    }
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).not.toHaveBeenCalled();
    expect(s.result.current.phase).toEqual({ kind: 'error', code: 'unreachable' });
  });

  it('a returned 504 is an unknown outcome as well', async () => {
    const s = setup(
      {},
      { chat: vi.fn(() => Promise.resolve({ status: 504, requestId: 'r', body: {} })) },
    );
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    expect(s.result.current.phase).toEqual({
      kind: 'error',
      code: 'unreachable',
      outcomeUnknown: true,
    });
  });

  it('a reply that is only control characters is bad_reply', async () => {
    const s = setup({}, { chat: vi.fn(() => Promise.resolve(ok('\u0007\u0007\u001b[2J'))) });
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    expect(s.result.current.phase).toMatchObject({ kind: 'error', code: 'bad_reply' });
  });

  it('masks again when the redactor learned a secret after the reply was shown', async () => {
    const late = 'late-secret-value-4711';
    const known = makeRedactor();
    const redactor = vi
      .fn<() => Promise<ReturnType<typeof makeRedactor>>>()
      .mockResolvedValue(known);
    const s = setup(
      { redactor },
      { chat: vi.fn(() => Promise.resolve(ok(`the value is ${late} ok`))) },
    );
    await toReview(s);
    await s.act1(() => s.result.current.confirm());
    expect(JSON.stringify(s.result.current.turns)).toContain(late);
    const grown = makeRedactor();
    grown.add(late);
    redactor.mockResolvedValue(grown);
    await s.act1(() => s.result.current.ask('next'));
    await s.act1(() => s.result.current.confirm());
    expect(JSON.stringify(sent(s.chat, 1))).not.toContain(late);
  });

  it('keeps a review when the same route is chosen again', async () => {
    const s = setup();
    await toReview(s);
    await s.act1(() => s.result.current.setRoute('fast'));
    expect(s.result.current.phase.kind).toBe('review');
  });

  it('with no connection (port null) it fails as unreachable and sends nothing', async () => {
    const s = setup({ port: null });
    await toReview(s);
    expect(s.result.current.phase).toEqual({ kind: 'error', code: 'unreachable' });
    expect(s.chat).not.toHaveBeenCalled();
  });

  it('asks the relay for 20 log rows at most', async () => {
    const s = setup();
    await toReview(s);
    expect(s.impl.listLogs).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
  });
});

describe('useAssistant: route', () => {
  it('setRoute keeps the choice, and an empty name clears it', async () => {
    const s = setup();
    await s.act1(() => s.result.current.setRoute('fast'));
    expect(s.result.current.route).toBe('fast');
    await s.act1(() => s.result.current.setRoute(undefined));
    expect(s.result.current.route).toBeUndefined();
  });

  it('a route change drops a pending review (what was reviewed was for another route)', async () => {
    const s = setup();
    await toReview(s);
    await s.act1(() => s.result.current.setRoute('other'));
    expect(s.result.current.phase).toEqual({ kind: 'idle' });
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).not.toHaveBeenCalled();
  });
});

describe('useAssistant: the review shows exactly what leaves (review fix round, I-1)', () => {
  type Msg = { role: string; content: string };
  const shown = (s: ReturnType<typeof setup>): Msg[] => {
    const ph = s.result.current.phase;
    if (ph.kind !== 'review') throw new Error(`not in review: ${ph.kind}`);
    return (ph as unknown as { messages: Msg[] }).messages;
  };

  it('the request body messages are the messages the review shows, system prompt and history included', async () => {
    const s = setup();
    await s.act1(() => s.result.current.setRoute('fast'));
    for (const q of ['first', 'second']) {
      await s.act1(() => s.result.current.ask(q));
      await s.act1(() => s.result.current.confirm());
    }
    await s.act1(() => s.result.current.ask('third, with sk-LEAK'));
    const on = shown(s);
    expect(on.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ]);
    await s.act1(() => s.result.current.confirm());
    const req = sent(s.chat, 2);
    // byte for byte: the whole body, serialised
    expect(JSON.stringify(req.messages)).toBe(JSON.stringify(on));
    expect(JSON.stringify(req)).toBe(
      JSON.stringify({ model: 'fast', messages: on, max_tokens: MAX_REPLY_TOKENS, stream: false }),
    );
  });

  it('the language is fixed when the review is made: a switch before Send cannot change what leaves', async () => {
    const s = setup();
    await toReview(s);
    const on = shown(s);
    expect(on[0]!.content).toBe(SYSTEM_PROMPT('en'));
    s.rerender({ ...s.props, lang: 'ja' });
    await s.act1(() => s.result.current.confirm());
    expect(sent(s.chat).messages).toEqual(on);
    expect(sent(s.chat).messages[0]!.content).toBe(SYSTEM_PROMPT('en'));
  });

  it('after the relay changed and the review was made again, the new review is what the next Send carries', async () => {
    const s = setup();
    await s.act1(() => s.result.current.setRoute('fast'));
    await s.act1(() => s.result.current.ask('one'));
    await s.act1(() => s.result.current.confirm());
    await s.act1(() => s.result.current.ask('two'));
    const before = shown(s);
    (s.impl.listRoutes as ReturnType<typeof vi.fn>).mockImplementation(() =>
      Promise.resolve({
        routes: [{ name: 'fast', category: 'chat', strategy: 'priority', targets: [] }],
        etag: 'e2',
      }),
    );
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).toHaveBeenCalledTimes(1); // only the first round
    const after = shown(s);
    expect(after.at(-1)!.content).not.toBe(before.at(-1)!.content);
    expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
    await s.act1(() => s.result.current.confirm());
    expect(sent(s.chat, 1).messages).toEqual(after);
  });

  it('the history count of the review stays right after a changed bounce', async () => {
    const s = setup();
    await s.act1(() => s.result.current.setRoute('fast'));
    await s.act1(() => s.result.current.ask('one'));
    await s.act1(() => s.result.current.confirm());
    await s.act1(() => s.result.current.ask('two'));
    (s.impl.listRoutes as ReturnType<typeof vi.fn>).mockImplementation(() =>
      Promise.resolve({ routes: [], etag: 'e3' }),
    );
    await s.act1(() => s.result.current.confirm());
    const ph = s.result.current.phase;
    expect(ph.kind).toBe('review');
    if (ph.kind === 'review') expect(ph.history).toBe(2);
  });

  it('waiting carries the reviewed (masked) question, not the box', async () => {
    const s = setup();
    await toReview(s, `why ${OTHER_SECRET}?`);
    const d = deferred<ReturnType<typeof ok>>();
    (s.impl.chat as ReturnType<typeof vi.fn>).mockImplementation(() => d.promise);
    await s.act1(() => {
      void s.result.current.confirm();
    });
    const ph = s.result.current.phase;
    expect(ph.kind).toBe('waiting');
    const q = (ph as unknown as { question: string }).question;
    expect(q).toContain('why ');
    expect(q).not.toContain(OTHER_SECRET);
    d.resolve(ok('x'));
    await s.act1(async () => undefined);
  });

  it('while the relay is being read there is a reading phase, and Send does nothing in it', async () => {
    const s = setup();
    await toReview(s);
    const d = deferred<{ routes: unknown[]; etag: string }>();
    (s.impl.listRoutes as ReturnType<typeof vi.fn>).mockImplementation(() => d.promise);
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.ask('another');
    });
    expect(s.result.current.phase.kind).toBe('reading');
    await s.act1(() => s.result.current.confirm());
    expect(s.chat).not.toHaveBeenCalled();
    expect(s.result.current.phase.kind).toBe('reading');
    d.resolve({ routes: [], etag: 'e' });
    await s.act1(() => p);
    expect(s.result.current.phase.kind).toBe('review');
    s.result.current.cancel();
  });

  it('choosing another route while the relay is read drops that read (it was for the old route)', async () => {
    const s = setup();
    await s.act1(() => s.result.current.setRoute('fast'));
    const d = deferred<{ routes: unknown[]; etag: string }>();
    (s.impl.listRoutes as ReturnType<typeof vi.fn>).mockImplementation(() => d.promise);
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.ask('q');
    });
    expect(s.result.current.phase.kind).toBe('reading');
    await s.act1(() => s.result.current.setRoute('slow'));
    expect(s.result.current.phase.kind).toBe('idle');
    d.resolve({ routes: [], etag: 'e' });
    await s.act1(() => p);
    expect(s.result.current.phase.kind).toBe('idle');
    expect(s.result.current.route).toBe('slow');
  });

  it('cancel in the reading phase goes back to idle and the late reads are dropped', async () => {
    const s = setup();
    await s.act1(() => s.result.current.setRoute('fast'));
    const d = deferred<{ routes: unknown[]; etag: string }>();
    (s.impl.listRoutes as ReturnType<typeof vi.fn>).mockImplementation(() => d.promise);
    let p!: Promise<void>;
    await s.act1(() => {
      p = s.result.current.ask('q');
    });
    expect(s.result.current.phase.kind).toBe('reading');
    await s.act1(() => s.result.current.cancel());
    expect(s.result.current.phase.kind).toBe('idle');
    d.resolve({ routes: [], etag: 'e' });
    await s.act1(() => p);
    expect(s.result.current.phase.kind).toBe('idle');
  });
});
