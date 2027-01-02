// SPDX-License-Identifier: Apache-2.0
//
// The fake app-server (fakeServer.ts, script.ts) against the REAL AppServerClient, and against the protocol itself:
// every line the fake writes is checked with the protocol package's schemas (conformance.ts), the defaults are the
// examples of spec/app-server.protocol.md word for word, and the scenarios are the ones the coding screen is tested with.
// No timer, no wall clock: the only clock is the one this file moves by hand, and waiting is microtask turns.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AppServerClient,
  AppServerClientError,
  type ApprovalRequest,
  type ProtocolError,
  type Session,
  type SessionEvent,
  type Transport,
} from '@frapto/app-server-client';
import {
  MAX_ACTION_DIFF_CHARS,
  MAX_LINE_BYTES_OUT,
  MAX_MESSAGE_TEXT_CHARS,
  METHODS,
  NOTIFICATIONS,
  RPC_ERRORS,
  SERVER_REQUESTS,
  validate,
  type PeerClock,
  type Schema,
} from '@frapto/app-server-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXAMPLE_APPROVAL,
  EXAMPLE_NOTIFICATIONS,
  EXAMPLE_PARAMS,
  EXAMPLE_RESULTS,
} from './examples';
import { createFakeServer, type FakeServer } from './fakeServer';
import {
  CWD,
  SID,
  SID_2,
  crash,
  done,
  fail,
  gate,
  hang,
  malformed,
  note,
  raw,
  say,
  scenarios,
  tool,
  turn,
  type ServerScript,
} from './script';

// ---------- helpers: microtask turns only (no timer, no clock reading) ----------

async function until(cond: () => boolean, what = 'condition'): Promise<void> {
  for (let i = 0; i < 50_000; i++) {
    if (cond()) return;
    await Promise.resolve();
  }
  throw new Error(`never became true: ${what}`);
}
async function flush(rounds = 200): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/** A clock that moves only when told (the client's request timeouts and the fake's approval timeouts). */
class ManualClock implements PeerClock {
  now = 0;
  #next = 1;
  readonly #timers = new Map<number, { at: number; cb: () => void }>();
  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.#next++;
    this.#timers.set(id, { at: this.now + ms, cb });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.#timers.delete(h as number);
  }
  get timers(): number {
    return this.#timers.size;
  }
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let best: [number, { at: number; cb: () => void }] | undefined;
      for (const e of this.#timers)
        if (e[1].at <= target && (best === undefined || e[1].at < best[1].at)) best = e;
      if (best === undefined) break;
      this.#timers.delete(best[0]);
      this.now = best[1].at;
      best[1].cb();
    }
    this.now = target;
  }
}

interface Rig {
  fake: FakeServer;
  client: AppServerClient;
  clock: ManualClock;
  asked: ApprovalRequest[];
  signals: AbortSignal[];
  reported: ProtocolError[];
  answer: { next: 'approve' | 'reject' | 'approve_always' | 'hold' };
}

let open: { fake: FakeServer; client?: AppServerClient }[] = [];
afterEach(() => {
  for (const o of open) {
    o.client?.close();
    // every scenario must have been conformant: the fake's own output is what the client is tested with
    expect(o.fake.violations, 'the fake broke the protocol itself').toEqual([]);
  }
  open = [];
});

async function connect(
  script: ServerScript = {},
  decide: Rig['answer']['next'] = 'reject',
  clockArg?: ManualClock,
): Promise<Rig> {
  const clock = clockArg ?? new ManualClock();
  const fake = createFakeServer(script, { clock });
  const asked: ApprovalRequest[] = [];
  const signals: AbortSignal[] = [];
  const reported: ProtocolError[] = [];
  const answer = { next: decide };
  const entry: { fake: FakeServer; client?: AppServerClient } = { fake };
  open.push(entry);
  const client = await AppServerClient.connect(fake.transport, {
    clientInfo: { name: 'fake-test', version: '1' },
    onApprovalRequest: (req, signal) => {
      asked.push(req);
      signals.push(signal);
      // a pending answer never settles on its own: the test decides (or the turn is interrupted)
      if (answer.next === 'hold') return new Promise<never>(() => undefined);
      return Promise.resolve(answer.next);
    },
    onProtocolError: (e) => void reported.push(e),
    clock,
  });
  entry.client = client;
  return { fake, client, clock, asked, signals, reported, answer };
}

async function drain(events: AsyncIterable<SessionEvent>): Promise<SessionEvent[]> {
  const seen: SessionEvent[] = [];
  for await (const e of events) seen.push(e);
  return seen;
}
const names = (evs: SessionEvent[]): string[] => evs.map((e) => e.method);

/** Starts a session and runs one turn to its end; returns what was seen. */
async function runTurn(
  rig: Rig,
  text = 'please',
): Promise<{ session: Session; events: SessionEvent[] }> {
  const session = await rig.client.startSession({ cwd: CWD });
  const t = session.send(text);
  const events = await drain(t.events);
  await t.completed;
  return { session, events };
}

// ---------- a raw line-level driver (what the client would write), for the server's own fidelity ----------

function rawClient(fake: FakeServer) {
  const frames: Record<string, unknown>[] = [];
  const dec = new TextDecoder();
  let buf = '';
  fake.transport.onData((c) => {
    buf += dec.decode(c, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        frames.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        frames.push({ unparsed: true });
      }
    }
  });
  const enc = new TextEncoder();
  return {
    frames,
    line(text: string): void {
      fake.transport.write(new Uint8Array(enc.encode(`${text}\n`)));
    },
    bytes(b: Uint8Array): void {
      fake.transport.write(new Uint8Array(b));
    },
    req(id: number | string | null, method: string, params?: unknown): void {
      this.line(
        JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }),
      );
    },
    async errorOf(
      id: number,
    ): Promise<{ code: number; message: string; data?: { code?: string } }> {
      await until(() => frames.some((f) => f['id'] === id), `answer ${id}`);
      const f = frames.find((x) => x['id'] === id) as { error?: never };
      return (
        f as unknown as { error: { code: number; message: string; data?: { code?: string } } }
      ).error;
    },
    async resultOf(id: number): Promise<unknown> {
      await until(() => frames.some((f) => f['id'] === id), `answer ${id}`);
      return (frames.find((x) => x['id'] === id) as { result: unknown }).result;
    },
  };
}

async function handshook(script: ServerScript = {}) {
  const fake = createFakeServer(script);
  open.push({ fake });
  const c = rawClient(fake);
  c.req(1, 'initialize', EXAMPLE_PARAMS.initialize);
  await c.resultOf(1);
  return { fake, c };
}

// ======================================================================================================
// The defaults are the protocol's own examples, word for word

function docExamples(): Map<string, unknown> {
  const md = readFileSync(
    join(process.cwd(), '..', '..', 'spec', 'app-server.protocol.md'),
    'utf8',
  );
  const out = new Map<string, unknown>();
  const re =
    /<!-- example: (request|server_request|notification) ([A-Za-z.]+) (params|result) -->\r?\n```json\r?\n([\s\S]*?)\r?\n```/g;
  for (let m = re.exec(md); m; m = re.exec(md))
    out.set(`${m[1]} ${m[2]} ${m[3]}`, JSON.parse(m[4] ?? ''));
  return out;
}

describe('the defaults are the protocol examples, verbatim', () => {
  const doc = docExamples();

  it('reads a real document (not vacuous)', () => {
    expect(doc.size).toBeGreaterThanOrEqual(49);
  });

  it('every request example (params and result) equals the document', () => {
    for (const [name, v] of Object.entries(EXAMPLE_PARAMS))
      expect(v, `params of ${name}`).toEqual(doc.get(`request ${name} params`));
    for (const [name, v] of Object.entries(EXAMPLE_RESULTS))
      expect(v, `result of ${name}`).toEqual(doc.get(`request ${name} result`));
    expect(Object.keys(EXAMPLE_PARAMS).length).toBe(Object.keys(EXAMPLE_RESULTS).length);
  });

  it('every notification example, and the approval request and its answer, equal the document', () => {
    for (const [name, v] of Object.entries(EXAMPLE_NOTIFICATIONS))
      expect(v, name).toEqual(doc.get(`notification ${name} params`));
    expect(EXAMPLE_APPROVAL.params).toEqual(doc.get('server_request approval.request params'));
    expect(EXAMPLE_APPROVAL.result).toEqual(doc.get('server_request approval.request result'));
    // and the document has no example the fake lacks
    const fromDoc = [...doc.keys()].filter((k) => k.startsWith('notification ')).length;
    expect(Object.keys(EXAMPLE_NOTIFICATIONS).length).toBe(fromDoc);
  });

  it('every example fits the schema of the protocol package', () => {
    for (const [name, v] of Object.entries(EXAMPLE_PARAMS)) {
      const def = (METHODS as unknown as Record<string, { params: Schema; result: Schema }>)[name];
      expect(def, name).toBeDefined();
      expect(validate(def!.params, v).ok, `params ${name}`).toBe(true);
      expect(
        validate(def!.result, (EXAMPLE_RESULTS as Record<string, unknown>)[name]).ok,
        `result ${name}`,
      ).toBe(true);
    }
    for (const [name, v] of Object.entries(EXAMPLE_NOTIFICATIONS)) {
      const def = (NOTIFICATIONS as unknown as Record<string, { params: Schema }>)[name];
      expect(def, name).toBeDefined();
      expect(validate(def!.params, v).ok, name).toBe(true);
    }
    expect(validate(SERVER_REQUESTS['approval.request'].params, EXAMPLE_APPROVAL.params).ok).toBe(
      true,
    );
    expect(validate(SERVER_REQUESTS['approval.request'].result, EXAMPLE_APPROVAL.result).ok).toBe(
      true,
    );
  });

  it('a fake with no script answers the document params with the document results, verbatim', async () => {
    const { c } = await handshook();
    // initialize was answered in handshook; check it again through the recorded frame
    expect(c.frames[0]?.['result']).toEqual(EXAMPLE_RESULTS.initialize);
    c.req(2, 'session.start', EXAMPLE_PARAMS['session.start']);
    expect(await c.resultOf(2)).toEqual(EXAMPLE_RESULTS['session.start']);
    c.req(3, 'session.list', EXAMPLE_PARAMS['session.list']);
    expect(await c.resultOf(3)).toEqual(EXAMPLE_RESULTS['session.list']);
    c.req(4, 'session.send', EXAMPLE_PARAMS['session.send']);
    expect(await c.resultOf(4)).toEqual(EXAMPLE_RESULTS['session.send']);
    c.req(5, 'session.interrupt', EXAMPLE_PARAMS['session.interrupt']);
    const interrupted = (await c.resultOf(5)) as { interrupted: boolean };
    expect(typeof interrupted.interrupted).toBe('boolean');
    c.req(6, 'config.get', EXAMPLE_PARAMS['config.get']);
    expect(await c.resultOf(6)).toEqual(EXAMPLE_RESULTS['config.get']);
    c.req(7, 'trust.get', EXAMPLE_PARAMS['trust.get']);
    expect(await c.resultOf(7)).toEqual(EXAMPLE_RESULTS['trust.get']);
  });

  it('the capabilities say toolOutputDelta false and attachments false (the document says so, verbatim)', () => {
    expect(EXAMPLE_RESULTS.initialize.capabilities).toMatchObject({
      toolOutputDelta: false,
      attachments: false,
    });
    expect(SID).toBe(EXAMPLE_RESULTS['session.start'].sessionId);
  });
});

// ======================================================================================================
// Step 1 of the brief: (a) to (e)

describe('the real client against the fake', () => {
  it('(a) initialize, startSession and send end, with nothing reported and no frame out of order', async () => {
    const rig = await connect(scenarios.streaming());
    expect(rig.client.serverInfo).toEqual(EXAMPLE_RESULTS.initialize.serverInfo);
    expect(rig.client.capabilities.toolOutputDelta).toBe(false);
    const { session, events } = await runTurn(rig);
    expect(session.id).toBe(SID);
    expect(names(events)[0]).toBe('turn.started');
    expect(names(events).at(-1)).toBe('turn.completed');
    const text = events
      .flatMap((e) => (e.method === 'message.delta' ? [e.params.text] : []))
      .join('');
    expect(text).toBe('Hello, world');
    expect(rig.fake.calls.map((f) => f.method)).toEqual([
      'initialize',
      'session.start',
      'session.send',
    ]);
    // the answer to session.send is on the wire BEFORE the first notification of its turn
    const wire = rig.fake.lines.map((l) => JSON.parse(l) as { id?: unknown; method?: string });
    const sendAt = wire.findIndex((f, i) => i > 1 && f.id !== undefined);
    expect(wire[sendAt + 1]?.method).toBe('turn.started');
    expect(rig.reported).toEqual([]);
    expect(rig.client.stats).toMatchObject({ pendingRequests: 0, approvals: 0, bufferedEvents: 0 });
  });

  it('(b) tool.proposed, approval.request, the answer, tool.completed, turn.completed: in order, seq 1..n', async () => {
    const rig = await connect(scenarios.approve(), 'approve');
    const { events } = await runTurn(rig);
    expect(names(events)).toEqual([
      'turn.started',
      'tool.proposed',
      'approval.resolved',
      'tool.completed',
      'message.delta',
      'message.completed',
      'turn.completed',
    ]);
    expect(events.map((e) => e.params.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    // the request was made after tool.proposed and before approval.resolved, and the handler saw the whole action
    const order = rig.fake.lines.map((l) => {
      const f = JSON.parse(l) as { method?: string };
      return f.method ?? 'response';
    });
    expect(order.indexOf('tool.proposed')).toBeLessThan(order.indexOf('approval.request'));
    expect(order.indexOf('approval.request')).toBeLessThan(order.indexOf('approval.resolved'));
    expect(rig.asked).toHaveLength(1);
    expect(rig.asked[0]).toMatchObject({
      tool: 'write_file',
      canRemember: true,
      hazards: 0,
      timeoutMs: 600000,
    });
    expect(rig.asked[0]?.toolCallId).toBe(
      (events[1] as Extract<SessionEvent, { method: 'tool.proposed' }>).params.toolCallId,
    );
    const resolved = events[2] as Extract<SessionEvent, { method: 'approval.resolved' }>;
    expect(resolved.params).toMatchObject({
      decision: 'approve',
      approvalId: rig.asked[0]?.approvalId,
    });
    const completed = events[3] as Extract<SessionEvent, { method: 'tool.completed' }>;
    expect(completed.params.isError).toBe(false);
    expect(rig.fake.approvals).toEqual([
      { approvalId: rig.asked[0]?.approvalId, said: 'approve', effective: 'approve' },
    ]);
  });

  it('(c) an approval that is never answered and a turn that aborts: approval.cancelled comes BEFORE turn.completed', async () => {
    const rig = await connect(scenarios.interruptInApproval(), 'hold');
    const session = await rig.client.startSession({ cwd: CWD });
    const t = session.send('write it');
    await until(() => rig.asked.length === 1, 'the approval asked');
    expect(rig.signals[0]?.aborted).toBe(false);
    await t.interrupt();
    const events = await drain(t.events);
    const done = await t.completed;
    expect(done.stopReason).toBe('aborted');
    // OBSERVED: the client consumes approval.cancelled itself (it is not a session event); on the wire it is before turn.completed
    const wire = rig.fake.lines.map(
      (l) =>
        JSON.parse(l) as { method?: string; params?: { reason?: string; approvalId?: string } },
    );
    const at = wire.findIndex((f) => f.method === 'approval.cancelled');
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(wire.findIndex((f) => f.method === 'turn.completed'));
    expect(wire[at]?.params).toMatchObject({
      approvalId: rig.asked[0]?.approvalId,
      reason: 'interrupt',
    });
    expect(names(events).at(-1)).toBe('turn.completed');
    // the client told the handler the answer no longer matters, and the open call was closed, not left dangling
    expect(rig.signals[0]?.aborted).toBe(true);
    const toolDone = events.find((e) => e.method === 'tool.completed') as Extract<
      SessionEvent,
      { method: 'tool.completed' }
    >;
    expect(toolDone.params.isError).toBe(true);
    expect(rig.fake.approvals).toEqual([
      { approvalId: rig.asked[0]?.approvalId, said: undefined, effective: 'cancelled' },
    ]);
    expect(rig.reported).toEqual([]);
  });

  it('(d) tool.output.delta (reserved, not defined in v1) sent anyway: the client ignores it, as an unknown notification', async () => {
    const s = scenarios.streaming();
    s.turns = [
      turn(note('tool.output.delta', { toolCallId: 'c1', text: 'partial output' }), say('Hi')),
    ];
    const rig = await connect(s);
    const { events } = await runTurn(rig);
    // OBSERVED: the name is not handed to the host, and the client does NOT report it. What it does with the seq
    // it consumed is asserted below (T9 depends on this).
    expect(names(events)).not.toContain('tool.output.delta');
    expect(names(events)).toContain('turn.completed');
    expect(rig.client.capabilities.toolOutputDelta).toBe(false);
    // OBSERVED (T9 depends on it): the client drops an unknown name WITHOUT taking its seq, so the next known notification
    // shows a gap: exactly one onProtocolError seq_gap (expected 2, got 3), never fatal, the turn completes.
    expect(rig.reported).toEqual([{ code: 'seq_gap', sessionId: SID, expected: 2, got: 3 }]);
    expect(rig.fake.lines.some((l) => l.includes('tool.output.delta'))).toBe(true);
    // on purpose: the conformance check flags the reserved name, and this test is where that is accepted
    expect(rig.fake.violations).toEqual([
      'notification tool.output.delta: is reserved and is never sent in v1',
    ]);
    rig.fake.violations.length = 0;
  });

  it('(d2) an unknown FUTURE notification name, and unknown members of a known one, are ignored', async () => {
    const s = scenarios.streaming();
    s.turns = [
      turn(
        note('future.thing', { extra: 1 }),
        note('message.completed', { text: 'Hi', futureMember: { a: 1 } }),
      ),
    ];
    const rig = await connect(s);
    const { events } = await runTurn(rig);
    expect(names(events)).toContain('message.completed');
    expect(names(events)).not.toContain('future.thing');
    expect(rig.reported.filter((e) => e.code === 'invalid_notification')).toEqual([]);
  });

  it('(e) a seq that skips a number is reported by onProtocolError (and the notification is still delivered)', async () => {
    const s = scenarios.streaming();
    s.turns = [
      turn(note('message.delta', { text: 'a' }), note('message.delta', { text: 'b' }, 9), say('c')),
    ];
    const rig = await connect(s);
    const { events } = await runTurn(rig);
    expect(names(events)).toContain('turn.completed');
    const gap = rig.reported.find((e) => e.code === 'seq_gap');
    expect(gap).toMatchObject({ code: 'seq_gap', sessionId: SID, expected: 3, got: 9 });
  });

  it('(e2) a seq that repeats is reported as a regress and the client ENDS the session (protocol_violation)', async () => {
    const s = scenarios.streaming();
    s.turns = [
      turn(note('message.delta', { text: 'a' }), note('message.delta', { text: 'b' }, 2), say('c')),
    ];
    const rig = await connect(s);
    const session = await rig.client.startSession({ cwd: CWD });
    const t = session.send('x');
    const failed = t.completed.then(
      () => undefined,
      (e: unknown) => e,
    );
    void drain(t.events).catch(() => undefined);
    const e = await failed;
    expect(e).toMatchObject({ code: 'protocol_violation' });
    expect(rig.reported.some((x) => x.code === 'seq_regress')).toBe(true);
  });
});

// ======================================================================================================
// The scripted scenarios

describe('scenarios', () => {
  it('a streaming message: deltas join to the completed text', async () => {
    const rig = await connect(scenarios.streaming());
    const { events } = await runTurn(rig);
    const done = events.at(-1) as Extract<SessionEvent, { method: 'turn.completed' }>;
    expect(done.params).toMatchObject({ stopReason: 'complete', toolCalls: 0, deniedCount: 0 });
    const completed = events.find((e) => e.method === 'message.completed') as Extract<
      SessionEvent,
      { method: 'message.completed' }
    >;
    expect(completed.params.text).toBe('Hello, world');
  });

  it('deny: the tool is not run, the call ends as an error "not run", the turn counts one denial', async () => {
    const rig = await connect(scenarios.deny(), 'reject');
    const { events } = await runTurn(rig);
    const resolved = events.find((e) => e.method === 'approval.resolved') as Extract<
      SessionEvent,
      { method: 'approval.resolved' }
    >;
    expect(resolved.params.decision).toBe('reject');
    const completed = events.find((e) => e.method === 'tool.completed') as Extract<
      SessionEvent,
      { method: 'tool.completed' }
    >;
    expect(completed.params).toMatchObject({
      isError: true,
      preview: 'The user rejected this action. It was not run.',
    });
    const done = events.at(-1) as Extract<SessionEvent, { method: 'turn.completed' }>;
    expect(done.params).toMatchObject({ toolCalls: 1, deniedCount: 1, stopReason: 'complete' });
  });

  it('approve_always when canRemember is false counts as ONE approve, and nothing is remembered', async () => {
    const rig = await connect(scenarios.alwaysNotRemembered(), 'approve_always');
    const { session, events } = await runTurn(rig);
    expect(rig.asked[0]?.canRemember).toBe(false);
    const resolved = events.find((e) => e.method === 'approval.resolved') as Extract<
      SessionEvent,
      { method: 'approval.resolved' }
    >;
    expect(resolved.params.decision).toBe('approve');
    // OBSERVED: the real client already answers plain "approve" when the request cannot be remembered
    expect(rig.fake.approvals[0]).toMatchObject({ said: 'approve', effective: 'approve' });
    // the next turn asks again: no "always" was kept
    const t2 = session.send('again');
    await drain(t2.events);
    await t2.completed;
    expect(rig.asked).toHaveLength(2);
  });

  it('approve_always when canRemember is true is remembered as approve_always', async () => {
    const rig = await connect(scenarios.approve(), 'approve_always');
    const { events } = await runTurn(rig);
    const resolved = events.find((e) => e.method === 'approval.resolved') as Extract<
      SessionEvent,
      { method: 'approval.resolved' }
    >;
    expect(resolved.params.decision).toBe('approve_always');
    expect(rig.fake.approvals[0]).toMatchObject({
      said: 'approve_always',
      effective: 'approve_always',
    });
  });

  it('a hazard command: the request carries hazards, nonAscii and previewIncomplete, and cannot be remembered', async () => {
    const rig = await connect(scenarios.hazardCommand(), 'reject');
    await runTurn(rig);
    const req = rig.asked[0]!;
    expect(req.tool).toBe('run_command');
    expect(req.hazards).toBeGreaterThan(0);
    expect(req.nonAscii).toBeGreaterThan(0);
    expect(req.canRemember).toBe(false);
    expect(req.summary.previewIncomplete).toBe(true);
    expect(req.summary.command).toContain('rm -rf');
  });

  it('hostile and huge tool output: kept byte for byte as data, within the protocol limits, nothing breaks', async () => {
    const rig = await connect(scenarios.hostileOutput(), 'approve');
    const { events } = await runTurn(rig);
    const completed = events.find((e) => e.method === 'tool.completed') as Extract<
      SessionEvent,
      { method: 'tool.completed' }
    >;
    const preview = completed.params.preview;
    expect(preview).toContain('\u001b[31m');
    expect(preview).toContain('<img src=x onerror=alert(1)>');
    expect(preview).toContain('\u202e');
    expect(preview).toContain('javascript:');
    expect(preview.length).toBeLessThanOrEqual(500);
    expect(rig.asked[0]?.summary.diff?.length).toBe(MAX_ACTION_DIFF_CHARS);
    const done = events.find((e) => e.method === 'message.completed') as Extract<
      SessionEvent,
      { method: 'message.completed' }
    >;
    expect(done.params.text.length).toBe(MAX_MESSAGE_TEXT_CHARS);
    expect(done.params.text).not.toContain('\n'); // one huge line
    expect(rig.reported).toEqual([]);
    // the biggest frame the fake wrote stays under the protocol's line limit
    expect(
      Math.max(...rig.fake.lines.map((l) => new TextEncoder().encode(l).length)),
    ).toBeLessThanOrEqual(MAX_LINE_BYTES_OUT);
  });

  it('a question nobody answers for timeoutMs (the manual clock moves it): approval.cancelled timeout, then rejected', async () => {
    const rig = await connect(scenarios.approve(), 'hold');
    const session = await rig.client.startSession({ cwd: CWD });
    const t = session.send('write it');
    await until(() => rig.asked.length === 1, 'asked');
    rig.clock.advance(599_999);
    await flush();
    expect(rig.fake.approvals[0]?.effective).toBe('cancelled');
    expect(rig.fake.lines.some((l) => l.includes('approval.cancelled'))).toBe(false);
    rig.clock.advance(1);
    const events = await drain(t.events);
    const done = await t.completed;
    expect(done.deniedCount).toBe(1);
    const wire = rig.fake.lines.map(
      (l) => JSON.parse(l) as { method?: string; params?: { reason?: string; decision?: string } },
    );
    const c = wire.findIndex((f) => f.method === 'approval.cancelled');
    expect(wire[c]?.params?.reason).toBe('timeout');
    expect(wire[c + 1]).toMatchObject({
      method: 'approval.resolved',
      params: { decision: 'reject' },
    });
    expect(names(events)).toContain('approval.resolved');
    expect(rig.signals[0]?.aborted).toBe(true);
  });

  it('undo ok: the report lists what was restored and nothing is left', async () => {
    const rig = await connect(scenarios.undoOk());
    const { session } = await runTurn(rig);
    const r = await session.undo();
    expect(r).toMatchObject({
      status: 'report',
      fullyUndone: true,
      conflicts: [],
      shellRan: false,
    });
    expect(r.restored).toEqual(['src/Login.tsx']);
    expect(rig.fake.calls.at(-1)).toMatchObject({ method: 'session.undo' });
  });

  it('undo partial: conflicts, a path that needs confirmation, a file outside and shellRan all reach the client', async () => {
    const rig = await connect(scenarios.undoPartial());
    const { session } = await runTurn(rig);
    const r = await session.undo({ confirmPaths: ['.env'] });
    expect(r.fullyUndone).toBe(false);
    expect(r.shellRan).toBe(true);
    expect(r.conflicts.map((c) => c.reason)).toEqual(['modified_after', 'missing']);
    expect(r.needsConfirmation).toEqual([{ path: '.env', flags: ['dotenv'] }]);
    expect(r.outside).toEqual([{ path: '/home/user/.bashrc', status: 'left', copyKept: true }]);
    expect(rig.fake.calls.at(-1)?.params).toMatchObject({ confirmPaths: ['.env'] });
  });

  it('undo that never answers: the client times out (60 s on the manual clock) and the outcome is UNKNOWN, not done', async () => {
    const rig = await connect(scenarios.undoUnknown());
    const { session } = await runTurn(rig);
    const p = session.undo();
    const settled = p.then(
      () => 'answered',
      (e: unknown) => e,
    );
    await flush();
    rig.clock.advance(59_999);
    await flush();
    expect(rig.clock.timers).toBeGreaterThan(0);
    rig.clock.advance(1);
    const e = await settled;
    expect(e).toBeInstanceOf(AppServerClientError);
    expect((e as AppServerClientError).code).toBe('timeout');
    // the fake DID receive the request: the work may have happened
    expect(rig.fake.calls.filter((f) => f.method === 'session.undo')).toHaveLength(1);
  });

  it('interrupt in the middle of a streamed answer: the text so far is completed as partial, then aborted', async () => {
    const rig = await connect(scenarios.interruptInStream());
    const session = await rig.client.startSession({ cwd: CWD });
    const t = session.send('talk');
    await until(() => rig.fake.lines.some((l) => l.includes('message.delta')), 'the first delta');
    expect(await session.interrupt()).toBe(true);
    const events = await drain(t.events);
    const done = await t.completed;
    expect(done.stopReason).toBe('aborted');
    const completed = events.find((e) => e.method === 'message.completed') as Extract<
      SessionEvent,
      { method: 'message.completed' }
    >;
    expect(completed.params).toMatchObject({ partial: true, text: 'Once upon' });
    expect(events.map((e) => e.params.seq)).toEqual(events.map((_, i) => i + 1));
    // interrupt is idempotent once the turn is over
    expect(await session.interrupt()).toBe(false);
  });

  it('a child that crashes in the middle of a turn: the turn FAILS as closed (outcome unknown), the approval handler is cancelled', async () => {
    const rig = await connect(scenarios.childCrash(), 'hold');
    const session = await rig.client.startSession({ cwd: CWD });
    const t = session.send('write it');
    const failure = t.completed.then(
      () => undefined,
      (e: unknown) => e,
    );
    const drained = drain(t.events).catch((e: unknown) => e);
    await until(() => rig.asked.length === 1, 'the approval asked');
    rig.fake.crash(); // the scripted step is also "crash": whichever comes first, it is one crash
    const e = await failure;
    await drained;
    expect(e).toBeInstanceOf(AppServerClientError);
    expect((e as AppServerClientError).code).toBe('closed');
    expect(rig.signals[0]?.aborted).toBe(true);
    await expect(session.undo()).rejects.toMatchObject({
      code: expect.stringMatching(/closed|session_closed/),
    });
  });

  it('a crash that reports an exit code reaches the transport as reason exit with that code', async () => {
    const fake = createFakeServer({});
    open.push({ fake });
    const closes: unknown[] = [];
    fake.transport.onClose((i) => closes.push(i));
    fake.crash({ code: 3 });
    await until(() => closes.length === 1, 'close');
    expect(closes).toEqual([{ reason: 'exit', code: 3 }]);
    fake.crash({ code: 9 });
    await flush();
    expect(closes).toHaveLength(1);
  });

  it('garbage, BOM, NUL and oversize lines: reported as invalid frames, the turn still completes, nothing is echoed', async () => {
    const rig = await connect(scenarios.garbage());
    const { events } = await runTurn(rig);
    expect(names(events).at(-1)).toBe('turn.completed');
    const invalid = rig.reported.filter((e) => e.code === 'invalid_frame');
    // not JSON, a BOM line, a NUL line, an oversize line, a batch, a bare string: six lines the client refuses
    expect(invalid.length).toBeGreaterThanOrEqual(6);
    for (const r of rig.reported) expect(JSON.stringify(r)).not.toMatch(/SECRET|garbage-body/);
    expect(rig.fake.deliberate).toBeGreaterThanOrEqual(6);
  });

  it('held output waits for release, and arrives whole and in order', async () => {
    const rig = await connect({ ...scenarios.streaming(), chunkBytes: 5 });
    rig.fake.hold();
    const pending = rig.client.startSession({ cwd: CWD });
    await until(() => rig.fake.calls.length === 2, 'the request arrived');
    await flush();
    expect(rig.client.stats.pendingRequests).toBe(1);
    rig.fake.release();
    expect((await pending).id).toBe(SID);
    expect(rig.fake.violations).toEqual([]);
  });

  it('a slow writer end to end: tiny chunks, a whole turn, the same events as without', async () => {
    const plain = await connect(scenarios.approve(), 'approve');
    const a = await runTurn(plain);
    const slow = await connect({ ...scenarios.approve(), chunkBytes: 3 }, 'approve');
    const b = await runTurn(slow);
    expect(b.events).toEqual(a.events);
    expect(slow.reported).toEqual([]);
  });

  it('malformed answers on purpose: the client refuses them with invalid_response and keeps working', async () => {
    const rig = await connect({
      'session.start': malformed({ sessionId: 'not-an-id', cwd: CWD }),
      'session.list': malformed({ sessions: 'nope' }),
    });
    await expect(rig.client.startSession({ cwd: CWD })).rejects.toMatchObject({
      code: 'invalid_response',
    });
    await expect(rig.client.listSessions({ cwd: CWD })).rejects.toMatchObject({
      code: 'invalid_response',
    });
    expect(
      rig.reported
        .filter((e) => e.code === 'invalid_response')
        .map((e) => e.method)
        .sort(),
    ).toEqual(['session.list', 'session.start']);
    expect(rig.fake.deliberate).toBe(2);
  });

  it('an error answer of the scripted server is an rpc error with the fixed message and a data code', async () => {
    const rig = await connect({ 'session.start': fail(RPC_ERRORS.relayUnavailable, 'relay_down') });
    await expect(rig.client.startSession({ cwd: CWD })).rejects.toMatchObject({
      code: 'rpc',
      rpcCode: RPC_ERRORS.relayUnavailable,
      detail: 'relay_down',
    });
  });

  it('resume returns the transcript; list returns the known sessions; both are schema-valid', async () => {
    const rig = await connect({});
    const list = await rig.client.listSessions({ cwd: CWD });
    expect(list).toEqual(EXAMPLE_RESULTS['session.list']);
    const resumed = await rig.client.resumeSession({ cwd: CWD, sessionId: 'latest' });
    expect(resumed.id).toBe(SID);
    expect(resumed.transcript).toEqual(EXAMPLE_RESULTS['session.resume'].transcript);
  });

  it('a gate lets a test act in the middle of a turn, deterministically', async () => {
    const s: ServerScript = {
      turns: [turn(say('one'), gate('mid'), say('two'))],
    };
    const rig = await connect(s);
    const session = await rig.client.startSession({ cwd: CWD });
    const t = session.send('x');
    await until(() => rig.fake.gateWaiting('mid'), 'the gate');
    expect(rig.fake.lines.some((l) => l.includes('"two"'))).toBe(false);
    rig.fake.open('mid');
    await drain(t.events);
    await t.completed;
    expect(rig.fake.lines.some((l) => l.includes('two'))).toBe(true);
  });
});

// ======================================================================================================
// The fake is strict where the real server is

describe('the fake enforces the protocol like the real server', () => {
  it('any request before initialize is -32001', async () => {
    const fake = createFakeServer({});
    open.push({ fake });
    const c = rawClient(fake);
    c.req(1, 'session.list', { cwd: CWD });
    expect((await c.errorOf(1)).code).toBe(RPC_ERRORS.notInitialized);
  });

  it('a second initialize is refused, an unsupported version is -32002 with supported', async () => {
    const fake = createFakeServer({});
    open.push({ fake });
    const c = rawClient(fake);
    c.req(1, 'initialize', { ...EXAMPLE_PARAMS.initialize, protocolVersion: 2 });
    const e = await c.errorOf(1);
    expect(e.code).toBe(RPC_ERRORS.unsupportedVersion);
    expect(e).toMatchObject({ data: { code: 'unsupported_version', supported: [1] } });
    c.req(2, 'initialize', EXAMPLE_PARAMS.initialize);
    await c.resultOf(2);
    c.req(3, 'initialize', EXAMPLE_PARAMS.initialize);
    expect(await c.errorOf(3)).toMatchObject({
      code: RPC_ERRORS.invalidRequest,
      data: { code: 'already_initialized' },
    });
  });

  it('a key that is not in the schema is -32602, an unknown method -32601, and the fixed message never echoes input', async () => {
    const { c } = await handshook();
    c.req(2, 'session.list', { cwd: CWD, leak: 'SECRET-TOKEN-xyz' });
    const bad = await c.errorOf(2);
    expect(bad.code).toBe(RPC_ERRORS.invalidParams);
    c.req(3, 'session.SECRET-TOKEN-xyz', {});
    const unknown = await c.errorOf(3);
    expect(unknown.code).toBe(RPC_ERRORS.methodNotFound);
    for (const f of c.frames) expect(JSON.stringify(f)).not.toContain('SECRET-TOKEN');
  });

  it('a line that is not JSON is -32700 with a null id; a batch is -32600; a BOM and a NUL are refused', async () => {
    const { c } = await handshook();
    c.line('{not json');
    c.line('[]');
    c.bytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d, 0x0a]));
    c.bytes(new TextEncoder().encode('{"jsonrpc":"2.0","id":9,"method":"shutdown\u0000"}\n'));
    await until(() => c.frames.filter((f) => f['id'] === null).length >= 4, 'four refusals');
    const codes = c.frames
      .filter((f) => f['id'] === null)
      .map((f) => (f['error'] as { code: number }).code);
    expect(codes).toEqual([
      RPC_ERRORS.parse,
      RPC_ERRORS.invalidRequest,
      RPC_ERRORS.parse,
      RPC_ERRORS.parse,
    ]);
  });

  it('trust.grant is -32601 disabled, full-auto needs confirmFullAuto, "/" is a bad cwd', async () => {
    const { c } = await handshook();
    c.req(2, 'trust.grant', EXAMPLE_PARAMS['trust.grant']);
    expect(await c.errorOf(2)).toMatchObject({
      code: RPC_ERRORS.methodNotFound,
      data: { code: 'disabled' },
    });
    c.req(3, 'session.start', { cwd: CWD, approvalMode: 'full-auto' });
    expect(await c.errorOf(3)).toMatchObject({
      code: RPC_ERRORS.invalidParams,
      data: { code: 'confirm_full_auto' },
    });
    c.req(4, 'session.start', { cwd: '/' });
    expect(await c.errorOf(4)).toMatchObject({
      code: RPC_ERRORS.invalidParams,
      data: { code: 'bad_cwd' },
    });
  });

  it('sessions: unknown is -32003, a turn in progress -32004, too many -32005, closed -32006', async () => {
    const { fake, c } = await handshook({
      turns: [turn(gate('hold'), say('x'))],
      sessionIds: [SID, SID_2],
    });
    c.req(2, 'session.send', { sessionId: SID, text: 'a' });
    expect((await c.errorOf(2)).code).toBe(RPC_ERRORS.unknownSession);
    c.req(3, 'session.start', { cwd: CWD });
    await c.resultOf(3);
    c.req(4, 'session.send', { sessionId: SID, text: 'a' });
    await c.resultOf(4);
    c.req(5, 'session.send', { sessionId: SID, text: 'b' });
    expect((await c.errorOf(5)).code).toBe(RPC_ERRORS.turnInProgress);
    fake.open('hold');
    c.req(6, 'session.close', { sessionId: SID });
    await c.resultOf(6);
    c.req(7, 'session.send', { sessionId: SID, text: 'c' });
    expect((await c.errorOf(7)).code).toBe(RPC_ERRORS.sessionClosed);
  });

  it('the session limit of initialize is enforced (-32005)', async () => {
    const { c } = await handshook({ maxSessions: 1 });
    c.req(2, 'session.start', { cwd: CWD });
    await c.resultOf(2);
    c.req(3, 'session.start', { cwd: CWD });
    expect((await c.errorOf(3)).code).toBe(RPC_ERRORS.tooManySessions);
  });

  it('a send text that is empty, has a NUL or is over the byte limit is -32602 (never cut)', async () => {
    const { c } = await handshook();
    c.req(2, 'session.start', { cwd: CWD });
    await c.resultOf(2);
    c.req(3, 'session.send', { sessionId: SID, text: '   ' });
    expect(await c.errorOf(3)).toMatchObject({
      code: RPC_ERRORS.invalidParams,
      data: { code: 'empty_text' },
    });
    c.req(4, 'session.send', { sessionId: SID, text: 'a\u0000b' });
    expect(await c.errorOf(4)).toMatchObject({
      code: RPC_ERRORS.invalidParams,
      data: { code: 'bad_text' },
    });
    c.req(5, 'session.send', { sessionId: SID, text: '\u00e9'.repeat(262_145) });
    expect(await c.errorOf(5)).toMatchObject({
      code: RPC_ERRORS.invalidParams,
      data: { code: 'text_too_long' },
    });
  });

  it('the SERVER turns approve_always into approve when canRemember is false (whatever the client says)', async () => {
    const { fake, c } = await handshook(scenarios.alwaysNotRemembered());
    c.req(2, 'session.start', { cwd: CWD });
    await c.resultOf(2);
    c.req(3, 'session.send', { sessionId: SID, text: 'go' });
    await c.resultOf(3);
    await until(() => c.frames.some((f) => f['method'] === 'approval.request'), 'the question');
    const q = c.frames.find((f) => f['method'] === 'approval.request') as { id: string };
    c.line(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: { decision: 'approve_always' } }));
    await until(
      () => c.frames.some((f) => f['method'] === 'turn.completed'),
      'the end of the turn',
    );
    const resolved = c.frames.find((f) => f['method'] === 'approval.resolved') as {
      params: { decision: string };
    };
    expect(resolved.params.decision).toBe('approve');
    expect(fake.approvals[0]).toMatchObject({ said: 'approve_always', effective: 'approve' });
  });

  it('shutdown answers {} and ends the process with exit 0; later requests see the end', async () => {
    const { fake, c } = await handshook();
    const closes: unknown[] = [];
    fake.transport.onClose((i) => closes.push(i));
    c.req(2, 'shutdown', {});
    expect(await c.resultOf(2)).toEqual({});
    await until(() => closes.length === 1, 'the process ended');
    expect(closes).toEqual([{ reason: 'exit', code: 0 }]);
  });

  it('the client closing its end is end of input: a pending approval is rejected and recorded', async () => {
    const rig = await connect(scenarios.interruptInApproval(), 'hold');
    const session = await rig.client.startSession({ cwd: CWD });
    const t = session.send('x');
    void t.completed.catch(() => undefined);
    await until(() => rig.asked.length === 1, 'asked');
    rig.client.close();
    await until(() => rig.fake.approvals.length === 1, 'the approval ended');
    expect(rig.fake.approvals[0]).toMatchObject({ effective: 'cancelled' });
  });
});

// ======================================================================================================
// Conformance: the checker catches what the protocol forbids (so the green runs above mean something)

describe("conformance of the fake's own output", () => {
  async function violationsOf(script: ServerScript, text = 'x'): Promise<string[]> {
    const rig = await connect(script, 'approve');
    const session = await rig.client.startSession({ cwd: CWD });
    const t = session.send(text);
    await drain(t.events).catch(() => undefined);
    await t.completed.catch(() => undefined);
    await flush();
    const v = [...rig.fake.violations];
    rig.fake.violations.length = 0; // the afterEach rule is for well-behaved scripts
    return v;
  }

  it('is silent for every scenario of the library (each is valid protocol)', async () => {
    for (const [name, make] of Object.entries(scenarios)) {
      if (name === 'childCrash' || name === 'garbage') continue; // these break the wire on purpose (deliberate)
      const rig = await connect(make(), 'approve');
      const session = await rig.client.startSession({ cwd: CWD });
      const t = session.send('x');
      if (name.startsWith('interrupt')) {
        await flush();
        await session.interrupt();
      }
      await drain(t.events).catch(() => undefined);
      await t.completed.catch(() => undefined);
      expect(rig.fake.violations, name).toEqual([]);
    }
  });

  it('flags a notification whose params do not fit the schema', async () => {
    const v = await violationsOf({ turns: [turn(note('message.delta', { text: 5 }))] });
    expect(v.some((x) => x.includes('message.delta'))).toBe(true);
  });

  it('flags tool.output.delta (reserved, never sent in v1) scripted by accident', async () => {
    const v = await violationsOf({
      turns: [turn(note('tool.output.delta', { toolCallId: 'c', text: 'p' }), say('Hi'))],
    });
    expect(v).toEqual(['notification tool.output.delta: is reserved and is never sent in v1']);
  });

  it('flags a seq that is not the next one (unless the script says it is on purpose)', async () => {
    const v = await violationsOf({ turns: [turn(note('message.delta', { text: 'a', seq: 7 }))] });
    expect(v.some((x) => x.includes('seq'))).toBe(true);
  });

  it('flags a second turn.completed, and a notification after the turn ended', async () => {
    const v = await violationsOf({
      turns: [[...turn(say('a')), note('message.delta', { text: 'late' })]],
    });
    expect(v.some((x) => /outside a turn|after/.test(x))).toBe(true);
  });

  it('flags a turn that ends with a tool call still open', async () => {
    const v = await violationsOf({
      turns: [
        [
          note('turn.started'),
          note('tool.proposed', {
            toolCallId: 'c1',
            tool: 'read_file',
            summary: { summary: 's', paths: [] },
          }),
          done(),
        ],
      ],
    });
    expect(v.some((x) => x.includes('open'))).toBe(true);
  });

  it('flags a tool.completed for a call that was never proposed', async () => {
    const v = await violationsOf({
      turns: [
        [
          note('turn.started'),
          note('tool.completed', { toolCallId: 'zz', tool: 't', isError: false, preview: '' }),
          done(),
        ],
      ],
    });
    expect(v.some((x) => x.includes('never proposed'))).toBe(true);
  });

  it('flags an answer whose result does not fit its method (the script must say malformed() when it means it)', async () => {
    const fake = createFakeServer({ 'session.list': { sessions: 'nope' } as never });
    open.push({ fake });
    const c = rawClient(fake);
    c.req(1, 'initialize', EXAMPLE_PARAMS.initialize);
    await c.resultOf(1);
    c.req(2, 'session.list', { cwd: CWD });
    await c.resultOf(2);
    expect(fake.violations.some((x) => x.includes('session.list'))).toBe(true);
    fake.violations.length = 0;
  });

  it('flags an approval request for a tool call that was never proposed', async () => {
    const fake = createFakeServer({});
    open.push({ fake });
    const c = rawClient(fake);
    c.req(1, 'initialize', EXAMPLE_PARAMS.initialize);
    await c.resultOf(1);
    c.req(2, 'session.start', EXAMPLE_PARAMS['session.start']);
    await c.resultOf(2);
    void fake.requestApproval({ sessionId: SID, toolCallId: 'nope' }).catch(() => undefined);
    await flush();
    expect(fake.violations.some((x) => x.includes('approval.request'))).toBe(true);
    fake.violations.length = 0;
  });

  it('pushNotification and requestApproval work outside a script (the interface of the brief)', async () => {
    const rig = await connect({});
    const session = await rig.client.startSession({ cwd: CWD });
    const seen: string[] = [];
    session.on('warning', (w) => seen.push(w.text));
    expect(rig.fake.pushNotification(SID, 'session.warning', { text: 'heads up' })).toBe(1);
    await until(() => seen.length === 1, 'the warning');
    expect(seen).toEqual(['heads up']);
    // an approval outside a turn is unexpected for the client (nobody asked): answered reject
    const decision = await rig.fake
      .requestApproval({ sessionId: SID, toolCallId: 'c1', turn: 1 })
      .catch(() => 'error');
    expect(decision).toBe('reject');
    rig.fake.violations.length = 0; // the request names a call that was never proposed, on purpose
  });
});

// ======================================================================================================
// Determinism

describe('determinism', () => {
  it('the same script and the same answers give byte-identical output, run after run', async () => {
    const run = async (): Promise<string[]> => {
      const rig = await connect(scenarios.approve(), 'approve');
      await runTurn(rig);
      return rig.fake.lines;
    };
    const a = await run();
    const b = await run();
    expect(b).toEqual(a);
    expect(a.length).toBeGreaterThan(8);
  });

  it('the builders can compose any turn (crash and raw steps are plain data)', () => {
    const t = turn(
      say('a'),
      tool({
        id: 'c1',
        name: 'read_file',
        summary: { summary: 's', paths: [] },
        result: { preview: 'ok' },
      }),
      raw('x'),
      crash(2),
      hang(),
    );
    expect(Array.isArray(t)).toBe(true);
    expect(t.every((s) => typeof s.do === 'string')).toBe(true);
  });

  it('a Transport is all the client sees (the fake end is a plain Transport)', () => {
    const fake = createFakeServer({});
    open.push({ fake });
    const t: Transport = fake.transport;
    for (const m of ['write', 'onData', 'onClose', 'onDrain', 'close'] as const)
      expect(typeof t[m]).toBe('function');
  });
});
