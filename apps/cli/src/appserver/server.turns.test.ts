// SPDX-License-Identifier: Apache-2.0
//
// Turns, approvals, interrupts and the end of a session, through the REAL peer, the REAL server and the REAL agent loop
// (a scripted model, scripted tools). The person on the other end is not trusted: what it can do is send text, answer a
// question with one word, and ask for things in a session that exists.
import { RPC_ERRORS } from '@frapto/app-server-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { RelayHttpError } from '@frapto/relay-client';
import { makeRig, settle, until, type Rig } from './testkit.ts';
import {
  answer,
  approvalRequests,
  call,
  makeTool,
  methodsOf,
  notes,
  reply,
  scenario,
  toolCalls,
  type Scenario,
} from './turnkit.ts';

let rig: Rig;
afterEach(() => rig?.cleanup());

/** A rig whose sessions run `sc`. */
function rigWith(sc: Scenario, over: Parameters<typeof makeRig>[0] = {}): Rig {
  const r = makeRig(over);
  r.store.scenario = sc.make;
  return r;
}

/** A rig whose n-th session runs the n-th scenario (each has its own scripted model). */
function rigEach(make: () => Scenario, over: Parameters<typeof makeRig>[0] = {}): Rig {
  const r = makeRig(over);
  r.store.scenario = (req) => make().make(req);
  return r;
}

const completed = (id: string): number => notes(rig, id, 'turn.completed').length;
async function finished(id: string, n = 1): Promise<void> {
  await until(() => completed(id) >= n, 'turn.completed');
  await settle(3);
}
const send = (id: string, text: string) => rig.call('session.send', { sessionId: id, text });
const ask = async (id: string, n = 1): Promise<Record<string, unknown>> => {
  await until(() => approvalRequests(rig).length >= n, 'approval.request');
  return approvalRequests(rig)[n - 1] as Record<string, unknown>;
};

describe('session.send', () => {
  it('answers with the turn number BEFORE the first notification, then streams the turn in order', async () => {
    const sc = scenario([answer('hello there')]);
    rig = rigWith(sc);
    const id = await rig.open();
    const r = await send(id, 'hi');
    expect(r.result).toEqual({ turn: 1 });
    await finished(id);
    const answered = rig.out.findIndex(
      (m) => (m['result'] as { turn?: number } | undefined)?.turn === 1,
    );
    const first = rig.out.findIndex((m) => m['method'] === 'turn.started');
    expect(answered).toBeGreaterThanOrEqual(0);
    expect(first).toBeGreaterThan(answered);
    const kinds = methodsOf(rig, id);
    expect(kinds[0]).toBe('turn.started');
    expect(kinds.at(-1)).toBe('turn.completed');
    expect(kinds).toContain('message.delta');
    expect(kinds).toContain('message.completed');
    expect(kinds.filter((k) => k === 'turn.completed')).toHaveLength(1);
    const done = notes(rig, id, 'turn.completed')[0]!;
    expect(done).toMatchObject({ turn: 1, stopReason: 'complete', toolCalls: 0, deniedCount: 0 });
    expect(done['usage']).toMatchObject({ promptTokens: 10, completionTokens: 5 });
  });

  it('numbers the notifications of a session 1, 2, 3 ... with no gap and no repeat, per session', async () => {
    const sc = scenario([answer('one'), answer('two')]);
    rig = rigWith(sc);
    const a = await rig.open();
    const b = await (async () => {
      const r = await rig.call('session.start', { cwd: rig.project('p2') });
      return r.result!['sessionId'] as string;
    })();
    await send(a, 'x');
    await finished(a);
    await send(a, 'y');
    await finished(a, 2);
    await send(b, 'z');
    await finished(b);
    for (const id of [a, b]) {
      const seqs = notes(rig, id).map((n) => n['seq'] as number);
      expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    }
    expect(rig.server.outboxStats.invalid).toBe(0);
  });

  it('refuses a text over the byte limit before anything else (characters under, bytes over)', async () => {
    const sc = scenario([answer('x')]);
    rig = rigWith(sc);
    const id = await rig.open();
    // 3 bytes each: 200000 characters are 600000 bytes, over 524288
    const r = await send(id, '\u3042'.repeat(200_000));
    expect(r.error).toMatchObject({
      code: RPC_ERRORS.invalidParams,
      data: { code: 'text_too_long' },
    });
    expect(sc.backend.calls()).toBe(0);
    // exactly at the limit is fine
    const ok = await send(id, 'a'.repeat(524_288));
    expect(ok.ok).toBe(true);
    await finished(id);
  });

  it('refuses NUL, and a text with nothing but white space, and runs no turn for them', async () => {
    const sc = scenario([answer('x')]);
    rig = rigWith(sc);
    const id = await rig.open();
    expect((await send(id, 'a\0b')).error).toMatchObject({ data: { code: 'bad_text' } });
    expect((await send(id, ' \n\t \r\n ')).error).toMatchObject({ data: { code: 'empty_text' } });
    expect(sc.backend.calls()).toBe(0);
    expect(methodsOf(rig, id)).toEqual([]);
  });

  it('cleans the text as the terminal does (CRLF, tabs, control characters) before the model sees it', async () => {
    const sc = scenario([answer('x')]);
    rig = rigWith(sc);
    const id = await rig.open();
    await send(id, 'a\r\nb\tc\u0007d\u001b[31me');
    await finished(id);
    const sent = JSON.stringify(sc.backend.requests[0]!.messages);
    expect(sent).toContain('a\\nb  c');
    expect(sent).not.toContain('\\u0007');
    expect(sent).not.toContain('\\u001b');
  });

  it('a session that does not exist, or was closed, is an error of its own; nothing is run', async () => {
    const sc = scenario([answer('x')]);
    rig = rigWith(sc);
    const id = await rig.open();
    expect((await send('s_aaaaaaaaaaaaaaaa', 'hi')).error?.code).toBe(RPC_ERRORS.unknownSession);
    await rig.call('session.close', { sessionId: id });
    expect((await send(id, 'hi')).error?.code).toBe(RPC_ERRORS.sessionClosed);
    expect(sc.backend.calls()).toBe(0);
  });

  it('a second send while the turn runs is turn_in_progress; after the turn it works again', async () => {
    const sc = scenario([{ events: [], hang: 'until-abort' }, answer('later')]);
    rig = rigWith(sc);
    const id = await rig.open();
    expect((await send(id, 'one')).ok).toBe(true);
    await until(() => sc.backend.calls() === 1, 'model call');
    const busy = await send(id, 'two');
    expect(busy.error).toMatchObject({
      code: RPC_ERRORS.turnInProgress,
      data: { code: 'turn_in_progress' },
    });
    await rig.call('session.interrupt', { sessionId: id });
    await finished(id);
    expect((await send(id, 'three')).result).toEqual({ turn: 2 });
    await finished(id, 2);
  });
});

describe('session.interrupt', () => {
  it('aborts the turn: one turn.completed (aborted), a history that is valid, the session usable again', async () => {
    const sc = scenario([
      { events: [{ type: 'text', delta: 'par' }], hang: 'until-abort' },
      answer('fine'),
    ]);
    rig = rigWith(sc);
    const id = await rig.open();
    await send(id, 'go');
    await until(() => sc.backend.calls() === 1, 'model call');
    await settle(5);
    expect((await rig.call('session.interrupt', { sessionId: id })).result).toEqual({
      interrupted: true,
    });
    await finished(id);
    expect(notes(rig, id, 'turn.completed')[0]).toMatchObject({ stopReason: 'aborted' });
    expect(rig.store.built[0]!.state.history.at(-1)?.role).not.toBe('tool');
    expect((await rig.call('session.interrupt', { sessionId: id })).result).toEqual({
      interrupted: false,
    });
    expect((await send(id, 'again')).result).toEqual({ turn: 2 });
    await finished(id, 2);
    expect(notes(rig, id, 'turn.completed')).toHaveLength(2);
  });

  it('on an idle session, and on a session that does not exist, it does not pretend', async () => {
    rig = rigWith(scenario([answer('x')]));
    const id = await rig.open();
    expect((await rig.call('session.interrupt', { sessionId: id })).result).toEqual({
      interrupted: false,
    });
    expect(
      (await rig.call('session.interrupt', { sessionId: 's_bbbbbbbbbbbbbbbb' })).error?.code,
    ).toBe(RPC_ERRORS.unknownSession);
  });

  it('an interrupt right after the send (before the turn started) still ends the turn once, aborted', async () => {
    const sc = scenario([{ events: [], hang: 'until-abort' }]);
    rig = rigWith(sc);
    const id = await rig.open();
    await send(id, 'go');
    expect((await rig.call('session.interrupt', { sessionId: id })).result).toEqual({
      interrupted: true,
    });
    await finished(id);
    expect(notes(rig, id, 'turn.completed')).toHaveLength(1);
    expect(notes(rig, id, 'turn.completed')[0]).toMatchObject({ stopReason: 'aborted' });
  });
});

describe('approvals', () => {
  const tool = () => makeTool('write_file', { kind: 'write' });
  const steps = () => [
    toolCalls([call('write_file', { path: 'a.txt' }, 'call_1')]),
    answer('done'),
  ];

  it('asks the client with the whole action, after tool.proposed; approve runs the tool', async () => {
    const t = tool();
    rig = rigWith(scenario(steps(), [t]));
    const id = await rig.open();
    await send(id, 'write it');
    const q = await ask(id);
    const p = q['params'] as Record<string, unknown>;
    expect(p).toMatchObject({
      sessionId: id,
      toolCallId: 'call_1',
      turn: 1,
      tool: 'write_file',
      reason: 'the test asks',
      canRemember: true,
      timeoutMs: 600_000,
    });
    expect(p['approvalId']).toMatch(/^ap_[0-9a-f]{16}_\d+$/);
    expect(methodsOf(rig, id).indexOf('tool.proposed')).toBeGreaterThanOrEqual(0);
    const order = rig.out.map((m) => m['method'] ?? 'x');
    expect(order.indexOf('tool.proposed')).toBeLessThan(order.indexOf('approval.request'));
    expect(t.runs).toBe(0);
    reply(rig, q['id'], { decision: 'approve' });
    await finished(id);
    expect(t.runs).toBe(1);
    const resolved = notes(rig, id, 'approval.resolved')[0]!;
    expect(resolved).toMatchObject({ approvalId: p['approvalId'], decision: 'approve' });
    expect(methodsOf(rig, id).indexOf('approval.resolved')).toBeLessThan(
      methodsOf(rig, id).indexOf('tool.completed'),
    );
  });

  it('reject, a word that is not a decision, and an answer of the wrong shape are all "no"', async () => {
    for (const result of [
      { decision: 'reject' },
      { decision: 'yes' },
      { decision: 'approve', x: 1 },
      'approve',
      null,
      {},
    ]) {
      const t = tool();
      rig = rigWith(scenario(steps(), [t]));
      const id = await rig.open();
      await send(id, 'write it');
      const q = await ask(id);
      reply(rig, q['id'], result);
      await finished(id);
      expect(t.runs, JSON.stringify(result)).toBe(0);
      expect(notes(rig, id, 'turn.completed')[0]).toMatchObject({ deniedCount: 1 });
      rig.cleanup();
    }
  });

  it('approve_always is remembered once, for exactly that call', async () => {
    const sc = scenario(steps(), [tool()]);
    rig = rigWith(sc);
    const id = await rig.open();
    await send(id, 'write it');
    const q = await ask(id);
    reply(rig, q['id'], { decision: 'approve_always' });
    await finished(id);
    expect(sc.gate.remembered).toHaveLength(1);
    expect(sc.gate.remembered[0]!.call.id).toBe('call_1');
  });

  it('an answer under another id, or from nobody, approves nothing; the right one still works', async () => {
    const t = tool();
    rig = rigWith(scenario(steps(), [t]));
    const id = await rig.open();
    await send(id, 'write it');
    const q = await ask(id);
    for (const forged of ['ap_1', 'call_1', id, 1, 2, 'approval.request'])
      reply(rig, forged, { decision: 'approve' });
    await settle(5);
    expect(t.runs).toBe(0);
    expect(completed(id)).toBe(0);
    reply(rig, q['id'], { decision: 'reject' });
    await finished(id);
    expect(t.runs).toBe(0);
  });

  it('a second answer to the same question does nothing', async () => {
    const t = tool();
    rig = rigWith(scenario(steps(), [t]));
    const id = await rig.open();
    await send(id, 'write it');
    const q = await ask(id);
    reply(rig, q['id'], { decision: 'reject' });
    reply(rig, q['id'], { decision: 'approve' });
    await finished(id);
    expect(t.runs).toBe(0);
  });

  it('no answer in 600 seconds is a rejection, and the client is told (fake clock)', async () => {
    const t = tool();
    rig = rigWith(scenario(steps(), [t]));
    const id = await rig.open();
    await send(id, 'write it');
    const q = await ask(id);
    rig.clock.advance(599_999);
    await settle(3);
    expect(notes(rig, id, 'approval.cancelled')).toHaveLength(0);
    rig.clock.advance(1);
    await finished(id);
    expect(t.runs).toBe(0);
    expect(notes(rig, id, 'approval.cancelled')[0]).toMatchObject({ reason: 'timeout' });
    // the late answer is nothing
    reply(rig, q['id'], { decision: 'approve' });
    await settle(3);
    expect(t.runs).toBe(0);
  });

  it('an interrupt while a question is open rejects it and ends the turn, aborted', async () => {
    const t = tool();
    rig = rigWith(scenario(steps(), [t]));
    const id = await rig.open();
    await send(id, 'write it');
    const q = await ask(id);
    expect((await rig.call('session.interrupt', { sessionId: id })).result).toEqual({
      interrupted: true,
    });
    await finished(id);
    expect(t.runs).toBe(0);
    expect(notes(rig, id, 'approval.cancelled')[0]).toMatchObject({ reason: 'interrupt' });
    expect(notes(rig, id, 'turn.completed')[0]).toMatchObject({ stopReason: 'aborted' });
    reply(rig, q['id'], { decision: 'approve' });
    await settle(3);
    expect(t.runs).toBe(0);
  });

  it('closing the session while a question is open rejects it; the lock is released after the turn ended', async () => {
    const t = tool();
    rig = rigWith(scenario(steps(), [t]));
    const id = await rig.open();
    await send(id, 'write it');
    await ask(id);
    expect((await rig.call('session.close', { sessionId: id })).ok).toBe(true);
    expect(t.runs).toBe(0);
    expect(rig.store.locks.size).toBe(0);
    const kinds = methodsOf(rig, id);
    expect(kinds.at(-1)).toBe('session.closed');
    expect(kinds.filter((k) => k === 'turn.completed')).toHaveLength(1);
    expect(kinds.indexOf('turn.completed')).toBeLessThan(kinds.indexOf('session.closed'));
    expect(notes(rig, id, 'approval.cancelled')[0]).toMatchObject({ reason: 'session_closed' });
    expect(notes(rig, id, 'session.closed')[0]).toMatchObject({ reason: 'closed' });
  });

  it('the end of the connection (EOF) rejects every question, ends every turn and says disconnected', async () => {
    const t = tool();
    rig = rigEach(() => scenario(steps(), [t]));
    const a = await rig.open();
    const rb = await rig.call('session.start', { cwd: rig.project('p2') });
    const b = rb.result!['sessionId'] as string;
    await send(a, 'x');
    await send(b, 'y');
    await ask(a, 1);
    await until(() => approvalRequests(rig).length === 2, 'two questions');
    await rig.server.shutdown('eof');
    expect(t.runs).toBe(0);
    for (const id of [a, b]) {
      expect(notes(rig, id, 'turn.completed')).toHaveLength(1);
      expect(notes(rig, id, 'session.closed')[0]).toMatchObject({ reason: 'disconnected' });
      expect(notes(rig, id, 'approval.cancelled')[0]).toMatchObject({ reason: 'disconnected' });
    }
    expect(rig.store.locks.size).toBe(0);
  });

  it('an answer to the question of one session cannot answer the question of another', async () => {
    const t = tool();
    rig = rigEach(() => scenario(steps(), [t]));
    const a = await rig.open();
    const b = (await rig.call('session.start', { cwd: rig.project('p2') })).result![
      'sessionId'
    ] as string;
    await send(a, 'x');
    await send(b, 'y');
    await until(() => approvalRequests(rig).length === 2, 'two questions');
    const [qa, qb] = approvalRequests(rig) as Record<string, unknown>[];
    expect(qa!['id']).not.toBe(qb!['id']);
    reply(rig, qb!['id'], { decision: 'reject' });
    await finished((qb!['params'] as { sessionId: string }).sessionId);
    expect(completed((qa!['params'] as { sessionId: string }).sessionId)).toBe(0);
    reply(rig, qa!['id'], { decision: 'approve' });
    await finished((qa!['params'] as { sessionId: string }).sessionId);
    expect(t.runs).toBe(1);
  });

  it('a stale answer of the turn before does not approve the next question', async () => {
    const t = tool();
    rig = rigWith(
      scenario(
        [
          toolCalls([call('write_file', {}, 'call_1')]),
          answer('one'),
          toolCalls([call('write_file', {}, 'call_2')]),
          answer('two'),
        ],
        [t],
      ),
    );
    const id = await rig.open();
    await send(id, 'a');
    const q1 = await ask(id, 1);
    reply(rig, q1['id'], { decision: 'reject' });
    await finished(id);
    await send(id, 'b');
    const q2 = await ask(id, 2);
    reply(rig, q1['id'], { decision: 'approve' });
    await settle(3);
    expect(t.runs).toBe(0);
    reply(rig, q2['id'], { decision: 'reject' });
    await finished(id, 2);
    expect(t.runs).toBe(0);
  });

  it('the answers are written to the audit (the decision, a fixed cause, never the arguments)', async () => {
    rig = rigWith(scenario(steps(), [tool()]));
    const id = await rig.open();
    await send(id, 'write it');
    const q = await ask(id);
    reply(rig, q['id'], { decision: 'approve' });
    await finished(id);
    expect(rig.audits).toEqual([
      expect.objectContaining({
        sessionId: id,
        toolCallId: 'call_1',
        decision: 'approve',
        cause: 'person',
        mode: 'suggest',
      }),
    ]);
  });
});

describe('what goes out', () => {
  it('a secret in the model text, a tool result or an error reaches no notification', async () => {
    const SECRET = 'sk-test-0123456789abcdefSECRETVALUE';
    const t = makeTool('read_it', {
      kind: 'read',
      run: async () => ({ content: `value ${SECRET}` }),
    });
    rig = rigWith(
      scenario([toolCalls([call('read_it', {}, 'c1')]), answer(`the key is ${SECRET} ok`)], [t], {
        secret: SECRET,
      }),
    );
    const id = await rig.open();
    await send(id, 'go');
    await finished(id);
    expect(notes(rig, id, 'message.delta').length).toBeGreaterThan(0);
    expect(JSON.stringify(rig.out)).not.toContain(SECRET);
  });

  it('an error of the model is told by its code and number; nothing of the peer text or the exception', async () => {
    const sc = scenario([
      () => {
        throw new RelayHttpError(500, 'upstream said: PEERSECRET /etc/passwd', 'x');
      },
    ]);
    rig = rigWith(sc);
    const id = await rig.open();
    await send(id, 'go');
    await finished(id);
    expect(notes(rig, id, 'turn.error')).toHaveLength(1);
    expect(notes(rig, id, 'turn.completed')[0]).toMatchObject({ stopReason: 'error' });
    const wire = JSON.stringify(rig.out);
    expect(wire).not.toContain('PEERSECRET');
    expect(wire).not.toContain('/etc/passwd');
  });

  it('nothing of a turn follows its turn.completed, and nothing of a closed session follows session.closed', async () => {
    rig = rigWith(scenario([answer('one'), answer('two')]));
    const id = await rig.open();
    await send(id, 'a');
    await finished(id);
    await send(id, 'b');
    await finished(id, 2);
    await rig.call('session.close', { sessionId: id });
    await settle(5);
    const kinds = methodsOf(rig, id);
    expect(kinds.at(-1)).toBe('session.closed');
    expect(kinds.filter((k) => k === 'session.closed')).toHaveLength(1);
    // within one turn: turn.completed is the last of that turn
    const first = kinds.indexOf('turn.completed');
    expect(kinds.slice(first + 1)[0]).toBe('turn.started');
  });
});

describe('a session whose log broke, a failing loop, a stalled client', () => {
  it('a broken session log ends that session (log_broken) and no other', async () => {
    const t = makeTool('r', { kind: 'read' });
    const bad = scenario([toolCalls([call('r', {}, 'c1')]), answer('x')], [t]);
    const good = scenario([answer('fine')]);
    rig = makeRig();
    let n = 0;
    rig.store.scenario = (req) => {
      const which = ++n === 1 ? bad : good;
      const o = which.make(req);
      if (which === bad) {
        (o.deps as { sink: { append: () => void } }).sink = {
          append: () => {
            throw new Error('disk full /secret/path');
          },
        };
      }
      return o;
    };
    const a = await rig.open();
    const b = (await rig.call('session.start', { cwd: rig.project('p2') })).result![
      'sessionId'
    ] as string;
    await send(a, 'x');
    await until(() => notes(rig, a, 'session.closed').length > 0, 'session.closed');
    expect(notes(rig, a, 'turn.completed')).toHaveLength(1);
    expect(notes(rig, a, 'session.closed')[0]).toMatchObject({ reason: 'log_broken' });
    expect(rig.store.built[0]!.disposeCount).toBe(1);
    expect((await send(a, 'again')).error?.code).toBe(RPC_ERRORS.sessionClosed);
    expect(JSON.stringify(rig.out)).not.toContain('/secret/path');
    await send(b, 'y');
    await finished(b);
    expect(notes(rig, b, 'turn.completed')[0]).toMatchObject({ stopReason: 'complete' });
    expect(rig.store.built[1]!.disposeCount).toBe(0);
  });

  it('a loop that throws is ended with turn.error(internal) + one turn.completed(error) and the session closed', async () => {
    const sc = scenario([answer('x')]);
    rig = rigWith(sc);
    const id = await rig.open();
    Object.defineProperty(rig.store.built[0]!.deps, 'systemPrompt', {
      get() {
        throw new Error('boom /private/path');
      },
    });
    await send(id, 'go');
    await until(() => notes(rig, id, 'session.closed').length > 0, 'closed');
    expect(notes(rig, id, 'turn.error')[0]).toMatchObject({ code: 'internal' });
    expect(notes(rig, id, 'turn.completed')).toHaveLength(1);
    expect(notes(rig, id, 'session.closed')[0]).toMatchObject({ reason: 'internal_error' });
    expect(JSON.stringify(rig.out)).not.toContain('/private/path');
    expect(rig.store.locks.size).toBe(0);
  });

  it('a client that stops reading is cut off once: every turn aborted, every question rejected, onFatal once', async () => {
    const t = makeTool('write_file', { kind: 'write' });
    let open = true;
    const sc = scenario(
      [
        toolCalls([call('write_file', {}, 'c1')]),
        {
          events: Array.from({ length: 400 }, (_, i) => ({
            type: 'text' as const,
            delta: `piece ${i} `.repeat(40),
          })),
          hang: 'until-abort',
        },
      ],
      [t],
    );
    rig = rigWith(sc, {
      server: { outbox: { maxQueueBytes: 20_000, maxDeltaBytes: 512 }, writable: () => open },
    });
    const a = await rig.open();
    const b = (await rig.call('session.start', { cwd: rig.project('p2') })).result![
      'sessionId'
    ] as string;
    await send(a, 'x');
    await ask(a);
    open = false; // from now on the client reads nothing
    await send(b, 'y');
    await until(() => rig.overflow.length > 0, 'overflow');
    await settle(10);
    expect(rig.overflow).toEqual(['outbox_overflow']);
    expect(rig.server.outboxStats.queuedBytes).toBeLessThanOrEqual(20_000);
    expect(rig.store.locks.size).toBe(0);
    expect(rig.server.stats.sessions).toBe(0);
    expect(t.runs).toBe(0);
    expect(rig.stderr.join('\n')).not.toMatch(/piece/);
  });
});
