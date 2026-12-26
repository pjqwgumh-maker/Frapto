// SPDX-License-Identifier: Apache-2.0
//
// The TypeScript client (@frapto/app-server-client) against the REAL AppServer, REAL peer, REAL agent loop (a scripted
// model, scripted tools) over an in-memory transport: the bytes cross the framing in both directions. The server rig of
// testkit.ts is the other end; its frames are bridged onto the transport, and what the client writes is fed to its peer.
import {
  AppServerClient,
  createMemoryTransportPair,
  COMPACT_REQUEST_TIMEOUT_MS,
  type ApprovalDecision,
  type ProtocolError,
  type SessionEvent,
  type Transport,
} from '@frapto/app-server-client';
import {
  FrameWriter,
  LineSplitter,
  MAX_JSON_DEPTH,
  MAX_LINE_BYTES_IN,
  MAX_LINE_BYTES_OUT,
  MAX_QUEUE_BYTES,
} from '@frapto/app-server-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { SERVER_HANDLER_TIMEOUT_MS } from './server.ts';
import { makeRig, settle, until, type Rig } from './testkit.ts';
import { answer, call, makeTool, scenario, toolCalls, type Scenario } from './turnkit.ts';

let rig: Rig | undefined;
let client: AppServerClient | undefined;
afterEach(() => {
  client?.close();
  client = undefined;
  rig?.cleanup();
  rig = undefined;
});

/** The server rig behind one end of a memory pipe. */
function bridge(r: Rig, t: Transport): void {
  const writer = new FrameWriter({
    sink: t,
    maxLineBytes: MAX_LINE_BYTES_OUT,
    maxQueueBytes: MAX_QUEUE_BYTES,
    onOverflow: () => undefined,
    onError: () => undefined,
  });
  const push = r.out.push.bind(r.out);
  r.out.push = (...frames: Record<string, unknown>[]): number => {
    for (const f of frames) writer.send(f);
    return push(...frames);
  };
  const splitter = new LineSplitter({ maxLineBytes: MAX_LINE_BYTES_IN, maxDepth: MAX_JSON_DEPTH });
  t.onData((chunk) => {
    for (const ev of splitter.push(chunk)) r.peer.receive(ev);
  });
}

interface Setup {
  reported: ProtocolError[];
  asked: string[];
  signals: AbortSignal[];
}

async function setup(
  make: (req: Parameters<Scenario['make']>[0]) => ReturnType<Scenario['make']>,
  decide: (tool: string) => Promise<ApprovalDecision> | ApprovalDecision = () => 'reject',
): Promise<Setup & { rig: Rig; client: AppServerClient }> {
  const r = makeRig();
  rig = r;
  r.store.scenario = make;
  const [c, s] = createMemoryTransportPair();
  bridge(r, s);
  const out: Setup = { reported: [], asked: [], signals: [] };
  client = await AppServerClient.connect(c, {
    clientInfo: { name: 'integration', version: '1' },
    onApprovalRequest: (req, signal) => {
      out.asked.push(req.tool);
      out.signals.push(signal);
      return Promise.resolve(decide(req.tool));
    },
    onProtocolError: (e) => void out.reported.push(e),
    clock: r.clock,
  });
  return { ...out, rig: r, client };
}

async function drain(events: AsyncIterable<SessionEvent>): Promise<SessionEvent[]> {
  const seen: SessionEvent[] = [];
  for await (const e of events) seen.push(e);
  return seen;
}

describe('the client against the real server', () => {
  it('connects, runs a scripted turn and sees every notification checked, in order, with no gap', async () => {
    const sc = scenario([answer('hello there')]);
    const s = await setup(sc.make);
    expect(s.client.serverInfo).toMatchObject({ name: 'frapto', version: '9.8.7' });
    const session = await s.client.startSession({ cwd: s.rig.workspace });
    expect(session.id).toMatch(/^s_[a-z2-7]{16}$/);
    const turn = session.send('hi');
    const seen = await drain(turn.events);
    const done = await turn.completed;
    expect(done).toMatchObject({ turn: 1, stopReason: 'complete', toolCalls: 0, deniedCount: 0 });
    expect(seen[0]!.method).toBe('turn.started');
    expect(seen.at(-1)!.method).toBe('turn.completed');
    const seqs = seen.map((e) => e.params.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    const text = seen
      .flatMap((e) => (e.method === 'message.delta' ? [e.params.text] : []))
      .join('');
    expect(text).toBe('hello there');
    expect(s.reported).toEqual([]);
    expect(s.rig.server.outboxStats.invalid).toBe(0);
    expect(s.client.stats).toMatchObject({ approvals: 0, bufferedEvents: 0, pendingRequests: 0 });
  });

  it('an approval reaches the handler with the whole action; "approve" runs the tool, "reject" does not', async () => {
    for (const decision of ['approve', 'reject'] as const) {
      const t = makeTool('write_file', { kind: 'write' });
      const steps = [toolCalls([call('write_file', { path: 'a.txt' }, 'call_1')]), answer('done')];
      const sc = scenario(steps, [t]);
      const s = await setup(sc.make, () => decision);
      const session = await s.client.startSession({ cwd: s.rig.workspace });
      const turn = session.send('write it');
      const seen = await drain(turn.events);
      const done = await turn.completed;
      expect(s.asked).toEqual(['write_file']);
      expect(t.runs).toBe(decision === 'approve' ? 1 : 0);
      expect(done.deniedCount).toBe(decision === 'approve' ? 0 : 1);
      const names = seen.map((e) => e.method);
      expect(names.indexOf('tool.proposed')).toBeLessThan(names.indexOf('approval.resolved'));
      const resolved = seen.find((e) => e.method === 'approval.resolved');
      expect(resolved?.params).toMatchObject({ decision });
      expect(s.reported).toEqual([]);
      client?.close();
      rig?.cleanup();
    }
  });

  it('a handler that throws is a rejection: the tool does not run', async () => {
    const t = makeTool('write_file', { kind: 'write' });
    const sc = scenario(
      [toolCalls([call('write_file', { path: 'a.txt' }, 'call_1')]), answer('done')],
      [t],
    );
    const s = await setup(sc.make, () => {
      throw new Error('ui crashed');
    });
    const session = await s.client.startSession({ cwd: s.rig.workspace });
    const turn = session.send('write it');
    expect((await turn.completed).deniedCount).toBe(1);
    expect(t.runs).toBe(0);
  });

  it('interrupt while a question is open: the handler is told to stop, the turn ends aborted, the tool never runs', async () => {
    const t = makeTool('write_file', { kind: 'write' });
    const sc = scenario(
      [toolCalls([call('write_file', { path: 'a.txt' }, 'call_1')]), answer('done')],
      [t],
    );
    const never = new Promise<ApprovalDecision>(() => undefined);
    const s = await setup(sc.make, () => never);
    const session = await s.client.startSession({ cwd: s.rig.workspace });
    const turn = session.send('write it');
    await until(() => s.signals.length === 1, 'the question');
    await turn.interrupt();
    expect((await turn.completed).stopReason).toBe('aborted');
    expect(s.signals[0]!.aborted).toBe(true);
    expect(t.runs).toBe(0);
    expect(s.reported).toEqual([]);
    expect(s.client.stats.approvals).toBe(0);
  });

  it('a question nobody answers is rejected when its time is up (the injected clock moves it)', async () => {
    const t = makeTool('write_file', { kind: 'write' });
    const sc = scenario(
      [toolCalls([call('write_file', { path: 'a.txt' }, 'call_1')]), answer('done')],
      [t],
    );
    const s = await setup(sc.make, () => new Promise<ApprovalDecision>(() => undefined));
    const session = await s.client.startSession({ cwd: s.rig.workspace });
    const turn = session.send('write it');
    await until(() => s.signals.length === 1, 'the question');
    s.rig.clock.advance(600_000);
    expect((await turn.completed).deniedCount).toBe(1);
    expect(t.runs).toBe(0);
    expect(s.signals[0]!.aborted).toBe(true);
  });

  it('two sessions run at the same time, each with its own events and seq', async () => {
    let n = 0;
    const scs = [scenario([answer('one')]), scenario([answer('two')])];
    const s = await setup((req) => scs[n++]!.make(req));
    const a = await s.client.startSession({ cwd: s.rig.workspace });
    const b = await s.client.startSession({ cwd: s.rig.project('p2') });
    const ta = a.send('a');
    const tb = b.send('b');
    const [ea, eb] = await Promise.all([drain(ta.events), drain(tb.events)]);
    const textOf = (evs: SessionEvent[]): string =>
      evs.flatMap((e) => (e.method === 'message.delta' ? [e.params.text] : [])).join('');
    expect(textOf(ea)).toBe('one');
    expect(textOf(eb)).toBe('two');
    for (const [sess, evs] of [
      [a, ea],
      [b, eb],
    ] as const) {
      expect(new Set(evs.map((e) => e.params.sessionId))).toEqual(new Set([sess.id]));
      const seqs = evs.map((e) => e.params.seq);
      expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    }
    expect(s.reported).toEqual([]);
  });

  it('closing a session ends it on both sides; shutdown ends the connection', async () => {
    const sc = scenario([answer('x')]);
    const s = await setup(sc.make);
    const session = await s.client.startSession({ cwd: s.rig.workspace });
    const closed: string[] = [];
    session.on('closed', (c) => void closed.push(c.reason));
    await session.close();
    await settle(3);
    expect(closed).toEqual(['closed']);
    expect(s.client.stats.sessions).toBe(0);
    await s.client.shutdown();
    expect((await s.client.closed).reason).toBe('shutdown');
  });

  it('the timeouts agree: the summariser (120 s) fits in the server handler limit, which fits in the client wait for compact', () => {
    const SUMMARISER_DEFAULT_MS = 120_000; // agent-core context/settings.ts
    expect(SERVER_HANDLER_TIMEOUT_MS).toBeGreaterThan(SUMMARISER_DEFAULT_MS);
    expect(COMPACT_REQUEST_TIMEOUT_MS).toBeGreaterThan(SERVER_HANDLER_TIMEOUT_MS);
  });
});
