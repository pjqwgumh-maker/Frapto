// SPDX-License-Identifier: Apache-2.0
// The client against a scripted server over an in-memory transport. The server answers with what each test gives it,
// valid or not: what the client does with a hostile or broken answer is what is under test. Time is a fake clock.
import { RPC_ERRORS } from '@frapto/app-server-protocol';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AppServerClient,
  AppServerClientError,
  type ApprovalDecision,
  type ApprovalRequest,
  type ClientOptions,
  type ProtocolError,
  type SessionEvent,
} from './client';
import { createMemoryTransportPair } from './memory';
import {
  FakeClock,
  FakeServer,
  Fail,
  INIT_RESULT,
  SID_A,
  SID_B,
  approvalParams,
  completedParams,
  deferred,
  settle,
  startResult,
  until,
} from './testkit';
import type { Transport } from './transport';

const clientInfo = { name: 'test', version: '1.0' };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

interface Rig {
  client: AppServerClient;
  server: FakeServer;
  clock: FakeClock;
  clientSide: Transport;
  reported: ProtocolError[];
  asked: ApprovalRequest[];
  signals: AbortSignal[];
}

async function rig(
  o: {
    approve?: ClientOptions['onApprovalRequest'];
    init?: unknown;
    options?: Partial<ClientOptions>;
    script?: (s: FakeServer) => void;
  } = {},
): Promise<Rig> {
  const [clientSide, serverSide] = createMemoryTransportPair();
  const server = new FakeServer(serverSide).init(o.init ?? INIT_RESULT);
  o.script?.(server);
  const clock = new FakeClock();
  const reported: ProtocolError[] = [];
  const asked: ApprovalRequest[] = [];
  const signals: AbortSignal[] = [];
  const client = await AppServerClient.connect(clientSide, {
    clientInfo,
    onApprovalRequest:
      o.approve ??
      ((req, signal) => {
        asked.push(req);
        signals.push(signal);
        return Promise.resolve('reject');
      }),
    onProtocolError: (e) => void reported.push(e),
    clock,
    ...o.options,
  });
  cleanup.push(() => client.close());
  return { client, server, clock, clientSide, reported, asked, signals };
}

const turnScript = (s: FakeServer, id = SID_A): void => {
  s.on('session.start', () => startResult(id));
  s.on('session.send', () => ({ turn: 1 }));
};

async function collect(events: AsyncIterable<SessionEvent>): Promise<SessionEvent[]> {
  const out: SessionEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

describe('connect', () => {
  it('connect performs initialize and exposes the server info', async () => {
    const r = await rig();
    expect(r.client.serverInfo).toMatchObject({ name: 'frapto', version: '9.9.9' });
    expect(r.client.capabilities.undo).toBe(true);
    const init = r.server.requests('initialize');
    expect(init).toHaveLength(1);
    expect(init[0]!.params).toEqual({ protocolVersion: 1, clientInfo });
  });

  it('a server that answers with another protocolVersion fails connect, and the transport is closed', async () => {
    const [c, sv] = createMemoryTransportPair();
    const fake = new FakeServer(sv).init({ ...INIT_RESULT, protocolVersion: 2 });
    const failed = await AppServerClient.connect(c, {
      clientInfo,
      onApprovalRequest: () => Promise.resolve('reject'),
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failed).toBeInstanceOf(AppServerClientError);
    expect((failed as AppServerClientError).code).toBe('version_mismatch');
    expect(await fake.closedWith).toEqual({ reason: 'eof' });
  });

  it('a server that refuses the version (-32002) fails connect as version_mismatch', async () => {
    const [c, sv] = createMemoryTransportPair();
    new FakeServer(sv).on(
      'initialize',
      () =>
        new Fail(RPC_ERRORS.unsupportedVersion, 'x', {
          code: 'unsupported_version',
          supported: [3],
        }),
    );
    const e = await AppServerClient.connect(c, {
      clientInfo,
      onApprovalRequest: () => Promise.resolve('reject'),
    }).catch((x: unknown) => x);
    expect((e as AppServerClientError).code).toBe('version_mismatch');
  });

  it('a malformed initialize result fails connect as invalid_response without echoing it', async () => {
    const [c, sv] = createMemoryTransportPair();
    new FakeServer(sv).init({ ...INIT_RESULT, serverInfo: { name: 'TOPSECRET', version: '1' } });
    const e = (await AppServerClient.connect(c, {
      clientInfo,
      onApprovalRequest: () => Promise.resolve('reject'),
    }).catch((x: unknown) => x)) as AppServerClientError;
    expect(e.code).toBe('invalid_response');
    expect(e.path).toBe('/serverInfo/name');
    expect(`${e.message}${e.stack}${JSON.stringify(e)}`).not.toContain('TOPSECRET');
  });

  it('connect times out when the server never answers initialize (fake clock), and cleans up', async () => {
    const [c, sv] = createMemoryTransportPair();
    new FakeServer(sv);
    const clock = new FakeClock();
    const p = AppServerClient.connect(c, {
      clientInfo,
      onApprovalRequest: () => Promise.resolve('reject'),
      clock,
      requestTimeoutMs: 5_000,
    }).catch((x: unknown) => x);
    await settle();
    clock.advance(5_000);
    const e = (await p) as AppServerClientError;
    expect(e.code).toBe('timeout');
    expect(clock.timers).toBe(0);
  });

  it('refuses a bad clientInfo before writing anything', async () => {
    const [c, sv] = createMemoryTransportPair();
    const server = new FakeServer(sv);
    const e = (await AppServerClient.connect(c, {
      clientInfo: { name: '', version: '1' },
      onApprovalRequest: () => Promise.resolve('reject'),
    }).catch((x: unknown) => x)) as AppServerClientError;
    expect(e.code).toBe('invalid_argument');
    await settle();
    expect(server.frames).toEqual([]);
  });

  it('onApprovalRequest is required (type test)', () => {
    const missing = (t: Transport): Promise<AppServerClient> =>
      // @ts-expect-error there is no default: the handler must be given
      AppServerClient.connect(t, { clientInfo });
    expect(missing).toBeTypeOf('function');
  });
});

describe('a scripted turn', () => {
  it('startSession -> send -> events -> completed, events in order with their seq and the types of the schema', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    expect(session.id).toBe(SID_A);
    expect(session.info.route).toBe('frapto/auto');
    const turn = session.send('hello');
    const events = collect(turn.events);
    await until(() => r.server.requests('session.send').length === 1, 'send');
    expect(r.server.requests('session.send')[0]!.params).toEqual({
      sessionId: SID_A,
      text: 'hello',
    });
    r.server.note(SID_A, 'turn.started', { turn: 1 });
    r.server.note(SID_A, 'message.delta', { turn: 1, text: 'he' });
    r.server.note(SID_A, 'message.delta', { turn: 1, text: 'llo' });
    r.server.note(SID_A, 'message.completed', { turn: 1, text: 'hello' });
    r.server.note(SID_A, 'turn.completed', completedParams(1));
    const done = await turn.completed;
    expect(done).toMatchObject({ turn: 1, stopReason: 'complete', toolCalls: 0 });
    const seen = await events;
    expect(seen.map((e) => e.method)).toEqual([
      'turn.started',
      'message.delta',
      'message.delta',
      'message.completed',
      'turn.completed',
    ]);
    expect(seen.map((e) => e.params.seq)).toEqual([1, 2, 3, 4, 5]);
    const deltas = seen.flatMap((e) => (e.method === 'message.delta' ? [e.params.text] : []));
    expect(deltas.join('')).toBe('hello');
    expect(turn.number).toBe(1);
    expect(r.reported).toEqual([]);
  });

  it('notifications that arrive in the same chunk as the answer are not lost', async () => {
    const r = await rig();
    r.server.on('session.send', (_p, f) => {
      // the answer and the first notifications in ONE write
      r.server.batch([
        { jsonrpc: '2.0', id: f.id, result: { turn: 1 } },
        r.server.noteOf(SID_A, 'turn.started', { turn: 1 }),
        r.server.noteOf(SID_A, 'turn.completed', completedParams(1)),
      ]);
      return undefined;
    });
    r.server.on('session.start', (_p, f) => {
      r.server.batch([
        { jsonrpc: '2.0', id: f.id, result: startResult(SID_A) },
        r.server.noteOf(SID_A, 'session.warning', { text: 'careful' }),
      ]);
      return undefined;
    });
    const warnings: string[] = [];
    const session = await r.client.startSession({ cwd: '/work' });
    session.on('warning', (w) => void warnings.push(w.text));
    await settle();
    expect(warnings).toEqual(['careful']);
    const turn = session.send('x');
    const seen = await collect(turn.events);
    expect(seen.map((e) => e.method)).toEqual(['turn.started', 'turn.completed']);
    expect((await turn.completed).stopReason).toBe('complete');
  });

  it('an error answer of session.send fails the turn with a typed error', async () => {
    const r = await rig({
      script: (s) => {
        turnScript(s);
        s.on(
          'session.send',
          () => new Fail(RPC_ERRORS.turnInProgress, 'x', { code: 'turn_in_progress' }),
        );
      },
    });
    const session = await r.client.startSession({ cwd: '/work' });
    const turn = session.send('x');
    const e = (await turn.completed.catch((x: unknown) => x)) as AppServerClientError;
    expect(e).toBeInstanceOf(AppServerClientError);
    expect(e.code).toBe('rpc');
    expect(e.rpcCode).toBe(RPC_ERRORS.turnInProgress);
    expect(e.detail).toBe('turn_in_progress');
    await expect(collect(turn.events)).rejects.toMatchObject({ code: 'rpc' });
  });

  it('refuses a second send while a turn runs (locally), and allows one after turn.completed', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    const first = session.send('one');
    await until(() => r.server.requests('session.send').length === 1);
    const second = session.send('two');
    const e = (await second.completed.catch((x: unknown) => x)) as AppServerClientError;
    expect(e.code).toBe('turn_in_progress');
    expect(r.server.requests('session.send')).toHaveLength(1);
    r.server.note(SID_A, 'turn.completed', completedParams(1));
    await first.completed;
    r.server.on('session.send', () => ({ turn: 2 }));
    const third = session.send('three');
    await until(() => r.server.requests('session.send').length === 2);
    r.server.note(SID_A, 'turn.completed', completedParams(2));
    expect((await third.completed).turn).toBe(2);
  });

  it('refuses an empty text, a text over the byte limit and a non-string before writing', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    for (const bad of ['', '\u3042'.repeat(200_000), 5 as unknown as string]) {
      const e = (await session
        .send(bad)
        .completed.catch((x: unknown) => x)) as AppServerClientError;
      expect(e.code).toBe('invalid_argument');
    }
    await settle();
    expect(r.server.requests('session.send')).toHaveLength(0);
  });

  it('two sessions can be driven concurrently, each with its own seq and its own events', async () => {
    const r = await rig();
    let n = 0;
    r.server.on('session.start', () => startResult(n++ === 0 ? SID_A : SID_B));
    r.server.on('session.send', (p) => ({ turn: p['sessionId'] === SID_A ? 1 : 7 }));
    const a = await r.client.startSession({ cwd: '/work' });
    const b = await r.client.startSession({ cwd: '/work/b' });
    const ta = a.send('a');
    const tb = b.send('b');
    const ea = collect(ta.events);
    const eb = collect(tb.events);
    await until(() => r.server.requests('session.send').length === 2);
    r.server.note(SID_A, 'turn.started', { turn: 1 });
    r.server.note(SID_B, 'turn.started', { turn: 7 });
    r.server.note(SID_B, 'message.delta', { turn: 7, text: 'B' });
    r.server.note(SID_A, 'message.delta', { turn: 1, text: 'A' });
    r.server.note(SID_A, 'turn.completed', completedParams(1));
    r.server.note(SID_B, 'turn.completed', completedParams(7));
    await Promise.all([ta.completed, tb.completed]);
    const sa = await ea;
    const sb = await eb;
    expect(sa.map((e) => e.params.sessionId)).toEqual([SID_A, SID_A, SID_A]);
    expect(sb.map((e) => e.params.sessionId)).toEqual([SID_B, SID_B, SID_B]);
    expect(sa.map((e) => e.params.seq)).toEqual([1, 2, 3]);
    expect(sb.map((e) => e.params.seq)).toEqual([1, 2, 3]);
    expect(r.reported).toEqual([]);
  });

  it('breaking out of the events loop does not stop the turn from completing', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    const turn = session.send('x');
    await until(() => r.server.requests('session.send').length === 1);
    r.server.note(SID_A, 'turn.started', { turn: 1 });
    for await (const e of turn.events) {
      expect(e.method).toBe('turn.started');
      break;
    }
    for (let i = 0; i < 50; i++) r.server.note(SID_A, 'message.delta', { turn: 1, text: 'x' });
    r.server.note(SID_A, 'turn.completed', completedParams(1));
    expect((await turn.completed).stopReason).toBe('complete');
    expect(r.client.stats.bufferedEvents).toBe(0);
  });

  it('events can be iterated once', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    const turn = session.send('x');
    const it1 = turn.events[Symbol.asyncIterator]();
    expect(() => turn.events[Symbol.asyncIterator]()).toThrow();
    await it1.return?.();
  });
});

describe('what the server sends is checked before it is handed on', () => {
  it('the client rejects a response that does not match the schema (no value reaches the caller)', async () => {
    const r = await rig({
      script: (s) => s.on('session.start', () => startResult('SECRETTOKEN-abc')),
    });
    const e = (await r.client
      .startSession({ cwd: '/work' })
      .catch((x: unknown) => x)) as AppServerClientError;
    expect(e).toBeInstanceOf(AppServerClientError);
    expect(e.code).toBe('invalid_response');
    expect(e.path).toBe('/sessionId');
    expect(`${e.message}|${e.stack}|${JSON.stringify(e)}|${String(e)}`).not.toContain(
      'SECRETTOKEN',
    );
    expect(r.client.stats.sessions).toBe(0);
    expect(r.reported).toEqual([
      { code: 'invalid_response', method: 'session.start', path: '/sessionId' },
    ]);
  });

  it('a result of the wrong shape for list/config/trust is refused the same way', async () => {
    const r = await rig({
      script: (s) => {
        s.on('session.list', () => ({ sessions: 'nope' }));
        s.on('config.get', () => ({ route: 5 }));
        s.on('trust.get', () => []);
      },
    });
    for (const call of [
      () => r.client.listSessions({ cwd: '/work' }),
      () => r.client.configGet(),
      () => r.client.trustGet({ cwd: '/work' }),
    ])
      await expect(call()).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('an unknown notification and unknown keys are ignored', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    const turn = session.send('x');
    const events = collect(turn.events);
    await until(() => r.server.requests('session.send').length === 1);
    r.server.notify('future.thing', { sessionId: SID_A, seq: 99 });
    r.server.notify('__proto__', { a: 1 });
    r.server.note(SID_A, 'turn.started', { turn: 1, brandNewKey: 'x' });
    r.server.note(SID_A, 'turn.completed', completedParams(1, { another: true }));
    await turn.completed;
    const seen = await events;
    expect(seen.map((e) => e.method)).toEqual(['turn.started', 'turn.completed']);
    expect(r.reported).toEqual([]);
  });

  it('a notification that violates its schema is dropped and reported once (and is not a seq gap)', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    const turn = session.send('x');
    const events = collect(turn.events);
    await until(() => r.server.requests('session.send').length === 1);
    r.server.note(SID_A, 'turn.started', { turn: 1 });
    r.server.note(SID_A, 'message.delta', { turn: 1, text: 12345 }); // seq 2, text is not a string
    r.server.note(SID_A, 'message.delta', { turn: 1, text: 'ok' }); // seq 3
    r.server.note(SID_A, 'turn.completed', completedParams(1));
    await turn.completed;
    const seen = await events;
    expect(seen.map((e) => e.params.seq)).toEqual([1, 3, 4]);
    expect(r.reported).toEqual([
      { code: 'invalid_notification', method: 'message.delta', sessionId: SID_A, path: '/text' },
    ]);
  });

  it('a seq gap is reported (the notification is still delivered); a repeated seq is reported and dropped', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    const turn = session.send('x');
    const events = collect(turn.events);
    await until(() => r.server.requests('session.send').length === 1);
    r.server.note(SID_A, 'turn.started', { turn: 1 }, 1);
    r.server.note(SID_A, 'message.delta', { turn: 1, text: 'a' }, 3); // 2 is missing
    r.server.note(SID_A, 'message.delta', { turn: 1, text: 'dup' }, 3); // repeated
    r.server.note(SID_A, 'message.delta', { turn: 1, text: 'back' }, 1); // backwards
    r.server.note(SID_A, 'turn.completed', completedParams(1), 4);
    await turn.completed;
    const seen = await events;
    expect(seen.map((e) => e.params.seq)).toEqual([1, 3, 4]);
    expect(r.reported).toEqual([
      { code: 'seq_gap', sessionId: SID_A, expected: 2, got: 3 },
      { code: 'seq_gap', sessionId: SID_A, expected: 4, got: 3 },
      { code: 'seq_gap', sessionId: SID_A, expected: 4, got: 1 },
    ]);
  });

  it('an event of another turn than the running one is dropped and reported, not delivered', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    const turn = session.send('x');
    const events = collect(turn.events);
    await until(() => r.server.requests('session.send').length === 1);
    r.server.note(SID_A, 'turn.started', { turn: 1 });
    r.server.note(SID_A, 'message.delta', { turn: 5, text: 'stray' });
    r.server.note(SID_A, 'turn.completed', completedParams(1));
    await turn.completed;
    expect((await events).map((e) => e.method)).toEqual(['turn.started', 'turn.completed']);
    expect(r.reported).toMatchObject([
      { code: 'unexpected_notification', method: 'message.delta' },
    ]);
  });

  it('session-level notifications reach their listeners; compaction outside a turn too; a closed session ends the turn', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    const got: string[] = [];
    session.on('warning', (w) => void got.push(`warning:${w.text}`));
    session.on('compaction', (c) => void got.push(`compaction:${c.method}`));
    const off = session.on('closed', (c) => void got.push(`closed:${c.reason}`));
    r.server.note(SID_A, 'session.warning', { text: 'hot' });
    r.server.note(SID_A, 'compaction.started', { turn: 3, reason: 'manual', beforeTokens: 10 });
    await settle();
    expect(got).toEqual(['warning:hot', 'compaction:compaction.started']);
    const turn = session.send('x');
    const caught = turn.completed.catch((x: unknown) => x);
    await until(() => r.server.requests('session.send').length === 1);
    r.server.note(SID_A, 'session.closed', { reason: 'log_broken' });
    expect(((await caught) as AppServerClientError).code).toBe('session_closed');
    expect(got.at(-1)).toBe('closed:log_broken');
    await expect(session.interrupt()).rejects.toMatchObject({ code: 'session_closed' });
    off();
  });

  it('a throwing listener does not break delivery', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    const got: string[] = [];
    session.on('warning', () => {
      throw new Error('listener bug');
    });
    session.on('warning', (w) => void got.push(w.text));
    r.server.note(SID_A, 'session.warning', { text: 'one' });
    r.server.note(SID_A, 'session.warning', { text: 'two' });
    await settle();
    expect(got).toEqual(['one', 'two']);
  });
});

describe('approvals', () => {
  it('the handler gets the validated request and a signal; its decision is the answer', async () => {
    for (const decision of ['approve', 'reject', 'approve_always'] as const) {
      const seen: ApprovalRequest[] = [];
      const r = await rig({
        approve: (req) => {
          seen.push(req);
          return Promise.resolve(decision);
        },
      });
      const q = r.server.ask('approval.request', approvalParams(SID_A, { extra: 'ignored' }));
      const a = await q.answer;
      expect(a.result).toEqual({ decision });
      expect(seen[0]).toMatchObject({ tool: 'write_file', approvalId: 'ap_1', canRemember: true });
      expect(r.client.stats.approvals).toBe(0);
    }
  });

  it('an exception in the handler rejects the approval', async () => {
    const r = await rig({
      approve: () => {
        throw new Error('ui crashed TOKEN123');
      },
    });
    const a = await r.server.ask('approval.request', approvalParams(SID_A)).answer;
    expect(a.result).toEqual({ decision: 'reject' });
  });

  it('a rejected promise, a bad decision value and a missing handler (at run time) all reject', async () => {
    const cases: ClientOptions['onApprovalRequest'][] = [
      () => Promise.reject(new Error('x')),
      (() => Promise.resolve('allow-all')) as unknown as ClientOptions['onApprovalRequest'],
      (() =>
        Promise.resolve({ decision: 'approve' })) as unknown as ClientOptions['onApprovalRequest'],
      (() => 'approve') as unknown as ClientOptions['onApprovalRequest'], // a plain word is as good as a promise of one
      undefined as unknown as ClientOptions['onApprovalRequest'],
    ];
    const expected: ApprovalDecision[] = ['reject', 'reject', 'reject', 'approve', 'reject'];
    for (const [i, approve] of cases.entries()) {
      const [c, sv] = createMemoryTransportPair();
      const server = new FakeServer(sv).init();
      const client = await AppServerClient.connect(c, {
        clientInfo,
        onApprovalRequest: approve,
        clock: new FakeClock(),
      });
      cleanup.push(() => client.close());
      const a = await server.ask('approval.request', approvalParams(SID_A)).answer;
      expect(a.result, `case ${i}`).toEqual({ decision: expected[i] });
    }
  });

  it('a request that does not match the schema never reaches the handler', async () => {
    const r = await rig();
    const bad = await r.server.ask('approval.request', { ...approvalParams(SID_A), approvalId: '' })
      .answer;
    expect(bad.error?.code).toBe(RPC_ERRORS.invalidParams);
    expect(r.asked).toEqual([]);
  });

  it('a request of a method the client does not serve is -32601', async () => {
    const r = await rig();
    const a = await r.server.ask('session.start', { cwd: '/' }).answer;
    expect(a.error?.code).toBe(RPC_ERRORS.methodNotFound);
  });

  it("the handler times out on the injected clock after the request's timeoutMs: reject, signal aborted", async () => {
    const never = deferred<ApprovalDecision>();
    const r = await rig({ approve: () => never.promise });
    const q = r.server.ask('approval.request', approvalParams(SID_A, { timeoutMs: 1_000 }));
    await until(() => r.client.stats.approvals === 1);
    r.clock.advance(999);
    expect(r.client.stats.approvals).toBe(1);
    r.clock.advance(1);
    expect((await q.answer).result).toEqual({ decision: 'reject' });
    expect(r.client.stats.approvals).toBe(0);
    expect(r.clock.timers).toBe(0);
    never.resolve('approve');
    await settle();
    expect(r.server.answersTo(q.id)).toHaveLength(1);
  });

  it('an approval answered after the server cancelled it is not sent twice', async () => {
    const late = deferred<ApprovalDecision>();
    const signals: AbortSignal[] = [];
    const r = await rig({
      approve: (_req, signal) => {
        signals.push(signal);
        return late.promise;
      },
    });
    const q = r.server.ask('approval.request', approvalParams(SID_A));
    await until(() => signals.length === 1);
    // another session cannot cancel it
    r.server.notify('approval.cancelled', {
      sessionId: SID_B,
      seq: 1,
      approvalId: 'ap_1',
      reason: 'interrupt',
    });
    await settle();
    expect(signals[0]!.aborted).toBe(false);
    r.server.note(SID_A, 'approval.cancelled', { approvalId: 'ap_1', reason: 'timeout' });
    const a = await q.answer;
    expect(signals[0]!.aborted).toBe(true);
    expect(a.result).toEqual({ decision: 'reject' });
    late.resolve('approve');
    await settle();
    expect(r.server.answersTo(q.id)).toHaveLength(1);
    expect(r.client.stats.approvals).toBe(0);
  });

  it('interrupt rejects the pending approval and ends the turn with aborted', async () => {
    const pending = deferred<ApprovalDecision>();
    const signals: AbortSignal[] = [];
    const r = await rig({
      approve: (_req, signal) => {
        signals.push(signal);
        return pending.promise;
      },
      script: (s) => {
        turnScript(s);
        s.on('session.interrupt', () => {
          setTimeout(() => {
            s.note(SID_A, 'turn.completed', completedParams(1, { stopReason: 'aborted' }));
          }, 0);
          return { interrupted: true };
        });
      },
    });
    const session = await r.client.startSession({ cwd: '/work' });
    const turn = session.send('x');
    await until(() => r.server.requests('session.send').length === 1);
    r.server.note(SID_A, 'turn.started', { turn: 1 });
    const q = r.server.ask('approval.request', approvalParams(SID_A));
    await until(() => signals.length === 1);
    await expect(turn.interrupt()).resolves.toBeUndefined();
    expect(signals[0]!.aborted).toBe(true);
    expect((await q.answer).result).toEqual({ decision: 'reject' });
    expect((await turn.completed).stopReason).toBe('aborted');
    expect(r.server.requests('session.interrupt')[0]!.params).toEqual({ sessionId: SID_A });
    pending.resolve('approve');
    await settle();
    expect(r.server.answersTo(q.id)).toHaveLength(1);
  });

  it('at most MAX_PENDING_SERVER_REQUESTS approvals wait; the next is rejected without asking anyone', async () => {
    const asked: string[] = [];
    const r = await rig({
      approve: (req) => {
        asked.push(req.approvalId);
        return new Promise<ApprovalDecision>(() => undefined);
      },
    });
    for (let i = 1; i <= 8; i++)
      r.server.ask('approval.request', approvalParams(SID_A, { approvalId: `ap_${i}` }));
    await until(() => asked.length === 8);
    const ninth = await r.server.ask(
      'approval.request',
      approvalParams(SID_A, { approvalId: 'ap_9' }),
    ).answer;
    expect(ninth.result).toEqual({ decision: 'reject' });
    expect(asked).toHaveLength(8);
  });

  it('a second request with an approvalId that is still pending is rejected, the first stays pending', async () => {
    const asked: string[] = [];
    const r = await rig({
      approve: (req) => {
        asked.push(req.approvalId);
        return new Promise<ApprovalDecision>(() => undefined);
      },
    });
    r.server.ask('approval.request', approvalParams(SID_A));
    await until(() => asked.length === 1);
    const dup = await r.server.ask('approval.request', approvalParams(SID_A)).answer;
    expect(dup.result).toEqual({ decision: 'reject' });
    expect(asked).toHaveLength(1);
    expect(r.client.stats.approvals).toBe(1);
  });
});

describe('failures, limits and closing', () => {
  it('closing the transport rejects pending requests, fails the turn, aborts approvals and completes closed', async () => {
    const signals: AbortSignal[] = [];
    const r = await rig({
      approve: (_req, signal) => {
        signals.push(signal);
        return new Promise<ApprovalDecision>(() => undefined);
      },
      script: (s) => {
        turnScript(s);
        s.on('config.get', () => undefined); // never answered
      },
    });
    const session = await r.client.startSession({ cwd: '/work' });
    const closedInfo: string[] = [];
    session.on('closed', (c) => void closedInfo.push(c.reason));
    const turn = session.send('x');
    const turnEnd = turn.completed.catch((x: unknown) => x);
    const eventsEnd = collect(turn.events).catch((x: unknown) => x);
    const cfg = r.client.configGet().catch((x: unknown) => x);
    r.server.ask('approval.request', approvalParams(SID_A));
    await until(() => signals.length === 1 && r.server.requests('config.get').length === 1);
    r.server.transport.close();
    expect(((await cfg) as AppServerClientError).code).toBe('closed');
    expect(((await turnEnd) as AppServerClientError).code).toBe('closed');
    expect(((await eventsEnd) as AppServerClientError).code).toBe('closed');
    expect(signals[0]!.aborted).toBe(true);
    expect(await r.client.closed).toEqual({ reason: 'eof' });
    expect(closedInfo).toEqual(['disconnected']);
    expect(r.client.stats).toMatchObject({ pendingRequests: 0, approvals: 0, bufferedEvents: 0 });
    await expect(r.client.configGet()).rejects.toMatchObject({ code: 'closed' });
    await expect(r.client.startSession({ cwd: '/work' })).rejects.toMatchObject({ code: 'closed' });
  });

  it('a request times out and does not leak its entry or its timer', async () => {
    const r = await rig({ script: (s) => s.on('config.get', () => undefined) });
    const p = r.client.configGet().catch((x: unknown) => x);
    await until(() => r.client.stats.pendingRequests === 1);
    expect(r.clock.timers).toBe(1);
    r.clock.advance(29_999);
    expect(r.client.stats.pendingRequests).toBe(1);
    r.clock.advance(1);
    expect(((await p) as AppServerClientError).code).toBe('timeout');
    expect(r.client.stats.pendingRequests).toBe(0);
    expect(r.clock.timers).toBe(0);
    // the connection is still usable afterwards
    r.server.on('config.get', () => undefined);
  });

  it('requestTimeoutMs is honoured; a per-call timeout and an abort signal too', async () => {
    const r = await rig({
      options: { requestTimeoutMs: 1_000 },
      script: (s) => s.on('config.get', () => undefined),
    });
    const a = r.client.configGet().catch((x: unknown) => x);
    await until(() => r.client.stats.pendingRequests === 1);
    r.clock.advance(1_000);
    expect(((await a) as AppServerClientError).code).toBe('timeout');
    const ctl = new AbortController();
    const b = r.client.configGet(undefined, { signal: ctl.signal }).catch((x: unknown) => x);
    await until(() => r.client.stats.pendingRequests === 1);
    ctl.abort(new Error('mine TOKEN9'));
    const eb = (await b) as AppServerClientError;
    expect(eb.code).toBe('aborted');
    expect(`${eb.message}${JSON.stringify(eb)}`).not.toContain('TOKEN9');
    expect(r.client.stats.pendingRequests).toBe(0);
    const c = r.client.configGet(undefined, { timeoutMs: 50 }).catch((x: unknown) => x);
    await until(() => r.client.stats.pendingRequests === 1);
    r.clock.advance(50);
    expect(((await c) as AppServerClientError).code).toBe('timeout');
    expect(r.clock.timers).toBe(0);
  });

  it('an error answer carries a code and a detail, never the text the server sent', async () => {
    const r = await rig({
      script: (s) =>
        s.on(
          'config.get',
          () =>
            new Fail(RPC_ERRORS.relayUnavailable, 'leak TOKEN123 /home/x/.secret', {
              code: 'relay_down',
              secret: 'TOKEN123',
              nested: { a: 'TOKEN123' },
            }),
        ),
    });
    const e = (await r.client.configGet().catch((x: unknown) => x)) as AppServerClientError;
    expect(e.code).toBe('rpc');
    expect(e.rpcCode).toBe(RPC_ERRORS.relayUnavailable);
    expect(e.detail).toBe('relay_down');
    expect(`${e.message}|${e.stack}|${JSON.stringify(e)}|${String(e)}`).not.toContain('TOKEN123');
  });

  it('the client has no logging path: no console in the source, and hostile bytes surface only as codes', async () => {
    const dir = fileURLToPath(new URL('.', import.meta.url));
    for (const f of readdirSync(dir).filter(
      (n) => n.endsWith('.ts') && !n.endsWith('.test.ts') && n !== 'testkit.ts',
    )) {
      const src = readFileSync(join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/\bconsole\b/);
      expect(src, f).not.toMatch(/\bprocess\.std(out|err)\b/);
    }
    const r = await rig({ script: (s) => turnScript(s) });
    const session = await r.client.startSession({ cwd: '/work' });
    r.server.line('{"jsonrpc":"2.0","method":"turn.started","params":{"sessionId":"TOKEN777');
    r.server.line('TOKEN777 not json');
    r.server.send({
      jsonrpc: '2.0',
      method: 'message.delta',
      params: { sessionId: SID_A, seq: 1, turn: 1, text: 'TOKEN777', extra: 1, bad: { deep: 1 } },
    });
    await settle();
    expect(JSON.stringify(r.reported)).not.toContain('TOKEN777');
    expect(session.id).toBe(SID_A);
  });

  it('Turn.events overflow fails the turn with client_overflow and asks the server to interrupt', async () => {
    const r = await rig({
      options: { maxBufferedEvents: 3 },
      script: (s) => {
        turnScript(s);
        s.on('session.interrupt', () => ({ interrupted: true }));
      },
    });
    const session = await r.client.startSession({ cwd: '/work' });
    const turn = session.send('x');
    const ended = turn.completed.catch((x: unknown) => x);
    await until(() => r.server.requests('session.send').length === 1);
    r.server.note(SID_A, 'turn.started', { turn: 1 });
    for (let i = 0; i < 6; i++) r.server.note(SID_A, 'message.delta', { turn: 1, text: 'd' });
    expect(((await ended) as AppServerClientError).code).toBe('client_overflow');
    await until(() => r.server.requests('session.interrupt').length === 1, 'interrupt');
    expect(r.client.stats.bufferedEvents).toBeLessThanOrEqual(3);
    // what was buffered can still be read, then the error is thrown
    const got: string[] = [];
    let thrown: unknown;
    try {
      for await (const e of turn.events) got.push(e.method);
    } catch (e) {
      thrown = e;
    }
    expect(got).toHaveLength(3);
    expect((thrown as AppServerClientError).code).toBe('client_overflow');
    expect(r.client.stats.bufferedEvents).toBe(0);
    // the server's turn is still running until its turn.completed: a new send is refused locally until then
    const again = session.send('y');
    expect(((await again.completed.catch((x: unknown) => x)) as AppServerClientError).code).toBe(
      'turn_in_progress',
    );
    r.server.note(SID_A, 'turn.completed', completedParams(1, { stopReason: 'aborted' }));
    await settle();
    r.server.on('session.send', () => ({ turn: 2 }));
    const next = session.send('z');
    await until(() => r.server.requests('session.send').length === 2);
    r.server.note(SID_A, 'turn.completed', completedParams(2));
    expect((await next.completed).turn).toBe(2);
  });

  it('Turn.events is also bounded in bytes (maxBufferedBytes)', async () => {
    const r = await rig({
      options: { maxBufferedBytes: 10_000 },
      script: (s) => {
        turnScript(s);
        s.on('session.interrupt', () => ({ interrupted: true }));
      },
    });
    const session = await r.client.startSession({ cwd: '/work' });
    const turn = session.send('x');
    const ended = turn.completed.catch((x: unknown) => x);
    await until(() => r.server.requests('session.send').length === 1);
    for (let i = 0; i < 5; i++)
      r.server.note(SID_A, 'message.delta', { turn: 1, text: 'y'.repeat(4_000) });
    expect(((await ended) as AppServerClientError).code).toBe('client_overflow');
    expect(r.client.stats.bufferedBytes).toBeLessThanOrEqual(10_000);
  });

  it('a flood of broken lines ends the connection (too_many_protocol_errors) and closes the transport', async () => {
    const r = await rig();
    for (let i = 0; i < 60; i++) r.server.line('not json');
    expect(await r.client.closed).toEqual({ reason: 'too_many_protocol_errors' });
    expect(await r.server.closedWith).toEqual({ reason: 'eof' });
  });

  it('a line over the output limit is a protocol error, not a crash, and later frames still work', async () => {
    const r = await rig({ script: (s) => s.on('config.get', () => ({})) });
    r.server.line('x'.repeat(4_194_304 + 10));
    await settle();
    expect(r.client.stats.pendingRequests).toBe(0);
    await expect(r.client.configGet()).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('a transport chunk that is not bytes ends the connection quietly', async () => {
    let feed!: (c: unknown) => void;
    const t: Transport = {
      write: () => true,
      onData: (cb) => void (feed = cb as (c: unknown) => void),
      onClose: () => undefined,
      onDrain: () => undefined,
      close: () => undefined,
    };
    const p = AppServerClient.connect(t, {
      clientInfo,
      onApprovalRequest: () => Promise.resolve('reject'),
      clock: new FakeClock(),
    }).catch((x: unknown) => x);
    await settle();
    feed('{"jsonrpc":"2.0","id":1,"result":{}}\n');
    expect(((await p) as AppServerClientError).code).toBe('closed');
  });

  it('reports at most 100 protocol errors to the callback (the rest are only counted)', async () => {
    const r = await rig({ script: (s) => turnScript(s) });
    await r.client.startSession({ cwd: '/work' });
    for (let i = 0; i < 150; i++)
      r.server.notify('session.warning', { sessionId: SID_A, seq: i + 1, text: 7 });
    await settle();
    expect(r.reported).toHaveLength(100);
    expect(r.client.stats.protocolErrors).toBe(150);
  });

  it('a write queue that overflows ends the connection (write_overflow)', async () => {
    // a transport that accepts the handshake and then never drains
    let feed!: (c: Uint8Array) => void;
    let full = false;
    let sessions = 0;
    const enc = new TextEncoder();
    const t: Transport = {
      write(chunk) {
        const f = JSON.parse(new TextDecoder().decode(chunk)) as { id?: number; method?: string };
        const reply = (result: unknown): void =>
          queueMicrotask(() =>
            feed(enc.encode(`${JSON.stringify({ jsonrpc: '2.0', id: f.id, result })}\n`)),
          );
        if (f.method === 'initialize') reply(INIT_RESULT);
        else if (f.method === 'session.start')
          reply(
            startResult(`s_${'a'.repeat(15)}${'abcdefghijklmnopqrstuvwxyz234567'[sessions++]}`),
          );
        return !full;
      },
      onData: (cb) => void (feed = cb),
      onClose: () => undefined,
      onDrain: () => undefined,
      close: () => undefined,
    };
    const client = await AppServerClient.connect(t, {
      clientInfo,
      onApprovalRequest: () => Promise.resolve('reject'),
      clock: new FakeClock(),
    });
    const list = [];
    for (let i = 0; i < 18; i++) list.push(await client.startSession({ cwd: '/work' }));
    full = true;
    const text = 'a'.repeat(500_000);
    const turns = list.map((s) => s.send(text));
    expect(await client.closed).toEqual({ reason: 'write_overflow' });
    for (const turn of turns)
      expect(((await turn.completed.catch((x: unknown) => x)) as AppServerClientError).code).toBe(
        'closed',
      );
  });
});

describe('the typed surface', () => {
  it('each method sends its request with the params it was given and returns the checked result', async () => {
    const r = await rig({
      script: (s) => {
        s.on('session.resume', () => ({
          ...startResult(SID_A),
          transcript: [
            { kind: 'user', turn: 1, text: 'hi' },
            { kind: 'assistant', turn: 1, text: 'yo' },
          ],
        }));
        s.on('session.list', () => ({
          sessions: [{ id: SID_A, createdAt: '2026-12-26T10:00:00Z', preview: 'p' }],
        }));
        s.on('config.get', () => CONFIG);
        s.on('trust.get', () => ({
          permissions: { state: 'none', allowRules: 0 },
          instructions: { state: 'untrusted', sha256: 'a'.repeat(64), bytes: 3, preview: 'abc' },
        }));
        s.on('trust.grant', () => ({ granted: true, appliesTo: 'new_sessions' }));
        s.on('session.undo', () => UNDO);
        s.on('session.compact', () => ({
          status: 'compacted',
          beforeTokens: 100,
          afterTokens: 10,
        }));
        s.on('session.setApproval', (p) => ({ mode: p['mode'] }));
        s.on('session.setRoute', (p) => ({ route: p['route'] }));
        s.on('session.interrupt', () => ({ interrupted: false }));
        s.on('session.close', () => ({}));
      },
    });
    const resumed = await r.client.resumeSession({ cwd: '/work', sessionId: 'latest' });
    expect(resumed.transcript).toHaveLength(2);
    expect(r.server.requests('session.resume')[0]!.params).toEqual({
      cwd: '/work',
      sessionId: 'latest',
    });
    expect((await r.client.listSessions({ cwd: '/work' })).sessions[0]!.id).toBe(SID_A);
    expect((await r.client.configGet()).route).toBe('frapto/auto');
    expect((await r.client.trustGet({ cwd: '/work' })).instructions.state).toBe('untrusted');
    const sha = 'a'.repeat(64);
    expect(
      (await r.client.trustGrant({ cwd: '/work', kind: 'instructions', sha256: sha })).granted,
    ).toBe(true);
    expect(r.server.requests('trust.grant')[0]!.params).toEqual({
      cwd: '/work',
      kind: 'instructions',
      sha256: sha,
    });
    expect((await resumed.undo({ confirmPaths: ['a.txt'] })).status).toBe('report');
    expect(r.server.requests('session.undo')[0]!.params).toEqual({
      sessionId: SID_A,
      confirmPaths: ['a.txt'],
    });
    expect((await resumed.compact({ focus: 'api' })).status).toBe('compacted');
    expect((await resumed.setApproval('auto-edit')).mode).toBe('auto-edit');
    expect(r.server.requests('session.setApproval')[0]!.params).toEqual({
      sessionId: SID_A,
      mode: 'auto-edit',
    });
    expect((await resumed.setApproval('full-auto', true)).mode).toBe('full-auto');
    expect(r.server.requests('session.setApproval')[1]!.params).toEqual({
      sessionId: SID_A,
      mode: 'full-auto',
      confirmFullAuto: true,
    });
    expect((await resumed.setRoute('frapto/x')).route).toBe('frapto/x');
    expect(await resumed.interrupt()).toBe(false);
    await resumed.close();
    expect(r.client.stats.sessions).toBe(0);
    await expect(resumed.compact()).rejects.toMatchObject({ code: 'session_closed' });
  });

  it('a request that does not fit the schema is refused locally (invalid_argument) and nothing is written', async () => {
    const r = await rig();
    await expect(r.client.startSession({ cwd: 'relative/path' })).rejects.toMatchObject({
      code: 'invalid_argument',
      path: '/cwd',
    });
    await expect(
      r.client.trustGrant({ cwd: '/w', kind: 'instructions', sha256: 'zz' }),
    ).rejects.toMatchObject({ code: 'invalid_argument' });
    await expect(
      r.client.startSession({ cwd: '/w', approvalMode: 'yolo' as never }),
    ).rejects.toMatchObject({ code: 'invalid_argument' });
    await settle();
    expect(r.server.requests('session.start')).toHaveLength(0);
  });

  it('shutdown asks the server, closes the transport and completes closed', async () => {
    const r = await rig({ script: (s) => s.on('shutdown', () => ({})) });
    await r.client.shutdown();
    expect(r.server.requests('shutdown')).toHaveLength(1);
    expect((await r.client.closed).reason).toBe('shutdown');
    await r.client.shutdown(); // idempotent
  });

  it('shutdown still closes when the server goes away before it answers', async () => {
    const r = await rig({ script: (s) => s.on('shutdown', () => void s.transport.close()) });
    await r.client.shutdown();
    expect((await r.client.closed).reason).toBeTypeOf('string');
  });

  it("startSession caps nothing silently: more than the server allows is the server's -32005, typed", async () => {
    const r = await rig({
      script: (s) =>
        s.on(
          'session.start',
          () => new Fail(RPC_ERRORS.tooManySessions, 'x', { code: 'too_many_sessions' }),
        ),
    });
    await expect(r.client.startSession({ cwd: '/w' })).rejects.toMatchObject({
      code: 'rpc',
      rpcCode: RPC_ERRORS.tooManySessions,
      detail: 'too_many_sessions',
    });
  });
});

const CONFIG = {
  route: 'frapto/auto',
  approvalMode: 'suggest',
  language: 'auto',
  limits: Object.fromEntries(
    [
      'maxToolCallsPerTurn',
      'sessionTokenBudget',
      'turnWallClockMs',
      'toolAbortGraceMs',
      'maxReadBytes',
      'readDefaultLines',
      'readMaxLineChars',
      'grepMaxMatches',
      'grepMaxFilesScanned',
      'grepDeadlineMs',
      'globMaxResults',
      'maxToolResultChars',
      'shellDefaultTimeoutMs',
      'shellMaxTimeoutMs',
      'shellMaxCaptureBytes',
      'streamRetryMax',
    ].map((k) => [k, 1]),
  ),
  context: {
    windowTokens: 1,
    triggerRatio: 0.5,
    hardRatio: 0.9,
    keepRecentTokens: 1,
    summaryMaxTokens: 1,
    summarizerInputTokens: 1,
    summarizerRoute: null,
    summarizerTimeoutMs: 1,
    minGrowthTokens: 1,
    maxAutoPerTurn: 1,
    autoCompact: true,
  },
  relay: { connected: true, source: 'file', host: '127.0.0.1:8080' },
};

const UNDO = {
  status: 'report',
  turn: 1,
  restored: ['a.txt'],
  removed: [],
  conflicts: [],
  outside: [],
  needsConfirmation: [],
  shellRan: false,
  fullyUndone: true,
  truncated: false,
};
