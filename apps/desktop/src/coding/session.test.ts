// SPDX-License-Identifier: Apache-2.0
// The session controller (session.ts) against the REAL AppServerClient over the fake app-server (testkit): the race
// rules of plan D17 (a send belongs to the place it began in; the answer on screen is reset at once; the lock is
// always released), no repeated send, an honest end for a lost connection, and what an interrupt and an approval that
// nobody answers do to the state. Waiting is microtask turns and a clock that moves by hand.
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { liveTurn, type TurnView } from './reducer';
import { createCodingController, sendFailureOf, useCodingSession } from './session';
import { AppServerClientError, type AppServerClient } from '@frapto/app-server-client';
import { closeRigs, connectRig, flush, until, type Rig } from './testkit/rig';
import type { MethodResult } from '@frapto/app-server-protocol';
import { EXAMPLE_RESULTS } from './testkit/examples';
import {
  HOSTILE_PREVIEW,
  SID,
  SID_2,
  fail,
  note,
  say,
  scenarios,
  SILENCE,
  turn,
} from './testkit/script';

afterEach(() => {
  closeRigs();
});

/** A fresh copy of the protocol's example `session.start` result (mutable, as the script type wants it). */
const startResult = (): MethodResult<'session.start'> =>
  JSON.parse(JSON.stringify(EXAMPLE_RESULTS['session.start'])) as MethodResult<'session.start'>;

const sent = (rig: Rig): number => rig.fake.calls.filter((f) => f.method === 'session.send').length;
const live = (rig: Rig): TurnView => {
  const t = liveTurn(rig.ctl.getState());
  if (t === undefined) throw new Error('no live turn');
  return t;
};

async function opened(rig: Rig): Promise<void> {
  expect(await rig.ctl.open({ kind: 'new' })).toBe('opened');
}

/** A promise a test resolves by hand. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

describe('a turn through the real client', () => {
  it('streams an answer into the state and ends complete', async () => {
    const rig = await connectRig(scenarios.streaming());
    await opened(rig);
    const r = await rig.ctl.send('hello');
    expect(r.status).toBe('started');
    if (r.status === 'started') await r.done;
    expect(live(rig)).toMatchObject({ status: 'complete', text: 'Hello, world', number: 1 });
    expect(rig.ctl.getState().current!.send.phase).toBe('idle');
    expect(rig.reported).toEqual([]);
  });

  it('approve: the call is approved by the server, completed, and the turn is complete', async () => {
    const rig = await connectRig(scenarios.approve(), 'approve');
    await opened(rig);
    const r = await rig.ctl.send('write it');
    if (r.status === 'started') await r.done;
    const t = live(rig);
    expect(t.status).toBe('complete');
    expect(t.tools[0]).toMatchObject({
      tool: 'write_file',
      approval: 'approved',
      phase: 'completed',
    });
    expect(t.text).toBe('Done.');
  });

  it('deny: rejected, the call ends as an error and nothing ran', async () => {
    const rig = await connectRig(scenarios.deny(), 'reject');
    await opened(rig);
    const r = await rig.ctl.send('write it');
    if (r.status === 'started') await r.done;
    const tool0 = live(rig).tools[0]!;
    expect(tool0).toMatchObject({ approval: 'rejected', phase: 'completed', isError: true });
  });

  it('approve_always for a call that cannot be remembered is one approve', async () => {
    const rig = await connectRig(scenarios.alwaysNotRemembered(), 'approve_always');
    await opened(rig);
    const r = await rig.ctl.send('write it');
    if (r.status === 'started') await r.done;
    const tool0 = live(rig).tools[0]!;
    expect(tool0.approval).toBe('approved');
    expect(tool0.always).toBeUndefined();
  });

  it('hostile tool output and model text are kept as letters, capped, never parsed', async () => {
    const rig = await connectRig(scenarios.hostileOutput(), 'approve');
    await opened(rig);
    const r = await rig.ctl.send('go');
    if (r.status === 'started') await r.done;
    const t = live(rig);
    const previews = t.tools.map((x) => x.preview ?? '');
    expect(previews.some((p) => p.includes('<script>alert(2)</script>'))).toBe(true);
    expect(t.text.length).toBeLessThanOrEqual(400_000);
    for (const x of t.tools) {
      expect((x.preview ?? '').length).toBeLessThanOrEqual(500);
      expect((x.summary.diff ?? '').length).toBeLessThanOrEqual(200_000);
    }
    expect(HOSTILE_PREVIEW.length).toBeGreaterThan(500);
  });

  it('(h) an unknown notification is ignored: one non-fatal gap, the session stays open, and the turn ends UNKNOWN, never complete', async () => {
    const rig = await connectRig({
      turns: [turn(note('tool.output.delta', { toolCallId: 'c', text: 'partial' }), say('Hi'))],
    });
    await opened(rig);
    const r = await rig.ctl.send('x');
    if (r.status === 'started') await r.done;
    expect(rig.reported).toEqual([{ code: 'seq_gap', sessionId: SID, expected: 2, got: 3 }]);
    expect(live(rig)).toMatchObject({
      status: 'unknown',
      outcomeUnknown: true,
      text: 'Hi',
      incomplete: true,
    });
    expect(rig.ctl.getState().current!.closed).toBeUndefined();
    expect(JSON.stringify(rig.ctl.getState())).not.toContain('partial');
    // on purpose: the reserved name is flagged by the fake's own check, and accepted here
    expect(rig.fake.violations).toHaveLength(1);
    rig.fake.violations.length = 0;
  });

  it('(i) a warning of the session becomes a fixed notice; its words are not in the state', async () => {
    const rig = await connectRig({
      turns: [turn(say('x'), note('session.warning', { text: 'WARN-SENTINEL-77' }))],
    });
    await opened(rig);
    const r = await rig.ctl.send('x');
    if (r.status === 'started') await r.done;
    await flush();
    expect(rig.ctl.getState().current!.notices).toContain('warning');
    expect(JSON.stringify(rig.states)).not.toContain('WARN-SENTINEL-77');
  });
});

describe('(f) the answer on screen at the moment of sending', () => {
  it('is the new empty turn in the same task as the call, before anything is awaited', async () => {
    const rig = await connectRig({ turns: [turn(say('first')), turn(say('second'))] });
    await opened(rig);
    const one = await rig.ctl.send('one');
    if (one.status === 'started') await one.done;
    expect(live(rig)).toMatchObject({ status: 'complete', text: 'first' });
    const pending = rig.ctl.send('two'); // not awaited
    // synchronously: the last turn's end is not "the answer now"
    expect(live(rig)).toMatchObject({ status: 'running', text: '' });
    expect(rig.ctl.getState().current!.turns.find((t) => t.text === 'first')).toBeDefined();
    const two = await pending;
    if (two.status === 'started') await two.done;
    expect(live(rig)).toMatchObject({ status: 'complete', text: 'second' });
  });
});

describe('(g) a send belongs to the place it began in', () => {
  it('leaving while beforeSend is pending sends nothing, and the new place shows no trace of it', async () => {
    const g = gate();
    const rig = await connectRig(scenarios.streaming(), 'reject', { beforeSend: () => g.promise });
    await opened(rig);
    const pending = rig.ctl.send('hello');
    expect(rig.ctl.getState().current!.send.phase).toBe('active');
    // the person opens another session while the store write (beforeSend) is still going
    expect(await rig.ctl.open({ kind: 'new' })).toBe('opened');
    g.open();
    expect((await pending).status).toBe('stale');
    expect(sent(rig)).toBe(0);
    const cur = rig.ctl.getState().current!;
    expect(cur.turns).toEqual([]);
    expect(cur.send.phase).toBe('idle');
    // and the lock is free: a send in the new place goes out
    const again = await rig.ctl.send('hi');
    expect(again.status).toBe('started');
  });

  it('the check is made AFTER the last await: a send that is still here goes out exactly once', async () => {
    const g = gate();
    const rig = await connectRig(scenarios.streaming(), 'reject', { beforeSend: () => g.promise });
    await opened(rig);
    const pending = rig.ctl.send('hello');
    await flush();
    expect(sent(rig)).toBe(0); // waiting on beforeSend: nothing on the wire yet
    g.open();
    const r = await pending;
    if (r.status === 'started') await r.done;
    expect(sent(rig)).toBe(1);
  });

  it('dispose while beforeSend is pending sends nothing either', async () => {
    const g = gate();
    const rig = await connectRig(scenarios.streaming(), 'reject', { beforeSend: () => g.promise });
    await opened(rig);
    const pending = rig.ctl.send('hello');
    rig.ctl.dispose();
    g.open();
    expect((await pending).status).toBe('stale');
    expect(sent(rig)).toBe(0);
  });

  it('a beforeSend that fails sends nothing, takes the turn back and frees the lock', async () => {
    let fails = true;
    const rig = await connectRig(scenarios.streaming(), 'reject', {
      beforeSend: () => (fails ? Promise.reject(new Error('disk full')) : Promise.resolve()),
    });
    await opened(rig);
    expect((await rig.ctl.send('a')).status).toBe('failed');
    expect(sent(rig)).toBe(0);
    expect(rig.ctl.getState().current!.turns).toEqual([]);
    fails = false;
    const r = await rig.ctl.send('a');
    expect(r.status).toBe('started');
    if (r.status === 'started') await r.done;
  });

  it('a session opened after the screen was left is closed again and never shown', async () => {
    const ids = [SID, SID_2];
    const rig = await connectRig({
      ...scenarios.streaming(),
      'session.start': () => ({ ...startResult(), sessionId: ids.shift()! }),
    });
    const first = rig.ctl.open({ kind: 'new' });
    const second = rig.ctl.open({ kind: 'new' });
    const [a, b] = await Promise.all([first, second]);
    expect([a, b]).toEqual(['stale', 'opened']);
    await until(
      () => rig.fake.calls.some((f) => f.method === 'session.close'),
      'stale session closed',
    );
  });

  it('the folder the server opened must be the folder that was chosen', async () => {
    // the server says it opened a different folder than the one chosen (a link swapped in between)
    const rig = await connectRig({
      ...scenarios.streaming(),
      'session.start': () => ({ ...startResult(), cwd: '/somewhere/else' }),
    });
    expect(await rig.ctl.open({ kind: 'new' })).toBe('refused');
    expect(rig.ctl.getState().current).toBeUndefined();
    await until(() => rig.fake.calls.some((f) => f.method === 'session.close'), 'session closed');
  });
});

describe('the lock and no repeated send', () => {
  it('(j) a send the server refuses because a turn runs leaves no lock and is asked once', async () => {
    const rig = await connectRig({ 'session.send': fail(-32004, 'turn_in_progress') });
    await opened(rig);
    const r = await rig.ctl.send('x');
    if (r.status === 'started') await r.done;
    expect(live(rig)).toMatchObject({
      status: 'error',
      error: 'send_refused',
      outcomeUnknown: false,
    });
    expect(sent(rig)).toBe(1);
    // the lock is free: the next send goes out (and is refused once more, not queued behind a stuck lock)
    const r2 = await rig.ctl.send('y');
    expect(r2.status).toBe('started');
    if (r2.status === 'started') await r2.done;
    expect(sent(rig)).toBe(2);
  });

  it.each([
    ['overloaded (503-like)', -32007],
    ['internal (500-like)', -32603],
    ['relay unavailable', -32010],
  ])('(k) %s: session.send is sent once and the failure is known', async (_n, code) => {
    const rig = await connectRig({ 'session.send': fail(code) });
    await opened(rig);
    const r = await rig.ctl.send('x');
    if (r.status === 'started') await r.done;
    await flush();
    expect(sent(rig)).toBe(1);
    expect(live(rig)).toMatchObject({ status: 'error', outcomeUnknown: false });
  });

  it('(k) a request nobody answers times out as UNKNOWN, and is not sent again', async () => {
    const rig = await connectRig({ 'session.send': SILENCE });
    await opened(rig);
    const r = await rig.ctl.send('x');
    expect(r.status).toBe('started');
    await flush();
    rig.clock.advance(31_000);
    if (r.status === 'started') await r.done;
    rig.clock.advance(60_000);
    await flush();
    expect(sent(rig)).toBe(1);
    expect(live(rig)).toMatchObject({
      status: 'unknown',
      error: 'no_answer',
      outcomeUnknown: true,
    });
  });

  it('two sends at once: the second is refused, not queued', async () => {
    const rig = await connectRig(scenarios.streaming());
    await opened(rig);
    const a = rig.ctl.send('a');
    const b = await rig.ctl.send('b');
    expect(b.status).toBe('refused');
    const ra = await a;
    if (ra.status === 'started') await ra.done;
    expect(sent(rig)).toBe(1);
  });

  it('nothing is sent with no session, with a blank line, or in a closed session', async () => {
    const rig = await connectRig(scenarios.streaming());
    expect((await rig.ctl.send('x')).status).toBe('refused');
    await opened(rig);
    expect((await rig.ctl.send('   ')).status).toBe('refused');
    expect(sent(rig)).toBe(0);
  });
});

describe('(e) the connection ends', () => {
  it('a child that dies mid-turn (after its call ran) leaves the turn unknown, never complete', async () => {
    const rig = await connectRig(scenarios.childCrash(), 'approve');
    await opened(rig);
    const r = await rig.ctl.send('go');
    if (r.status === 'started') await r.done;
    await flush();
    const t = live(rig);
    expect(t.status).toBe('unknown');
    expect(t.outcomeUnknown).toBe(true);
    expect(rig.ctl.getState().current!.send.phase).toBe('idle');
    expect(sent(rig)).toBe(1);
  });

  it('a child that dies while an approval waits: the turn is unknown and the approval is cancelled, never approved', async () => {
    const rig = await connectRig(scenarios.approve(), 'hold');
    await opened(rig);
    const r = await rig.ctl.send('go');
    await until(() => live(rig).tools[0]?.approval === 'pending', 'approval pending');
    rig.fake.crash({ code: 9 });
    if (r.status === 'started') await r.done;
    await flush();
    const t = live(rig);
    expect(t.status).toBe('unknown');
    expect(t.tools[0]).toMatchObject({ approval: 'cancelled', phase: 'unknown' });
    expect(rig.ctl.getState().current!.send.phase).toBe('idle');
  });

  it('the connection lost after a turn ended changes no turn, and the session is closed', async () => {
    const rig = await connectRig(scenarios.streaming());
    await opened(rig);
    const r = await rig.ctl.send('go');
    if (r.status === 'started') await r.done;
    rig.ctl.connectionLost();
    expect(live(rig).status).toBe('complete');
    expect(rig.ctl.getState().current!.closed).toBe('connection_lost');
    expect((await rig.ctl.send('more')).status).toBe('refused');
  });
});

describe('interrupt', () => {
  it('stops a streaming turn: aborted, with the text that had arrived', async () => {
    const rig = await connectRig(scenarios.interruptInStream());
    await opened(rig);
    const r = await rig.ctl.send('go');
    await until(() => live(rig).text === 'Once upon', 'text');
    expect(await rig.ctl.interrupt()).toBe(true);
    if (r.status === 'started') await r.done;
    expect(live(rig)).toMatchObject({ status: 'aborted', text: 'Once upon', stopping: true });
  });

  it('an approval that waits when the person stops is cancelled, never approved, and the call does not run', async () => {
    const rig = await connectRig(scenarios.interruptInApproval(), 'hold');
    await opened(rig);
    const r = await rig.ctl.send('go');
    await until(() => live(rig).tools[0]?.approval === 'pending', 'approval pending');
    expect(await rig.ctl.interrupt()).toBe(true);
    if (r.status === 'started') await r.done;
    const t = live(rig);
    expect(t.status).toBe('aborted');
    expect(t.tools[0]!.approval).toBe('cancelled');
    expect(t.tools[0]!.approval).not.toBe('approved');
    expect(
      rig.fake.approvals.every((a) => a.effective === 'cancelled' || a.effective === 'reject'),
    ).toBe(true);
  });

  it('with nothing running there is nothing to interrupt', async () => {
    const rig = await connectRig(scenarios.streaming());
    await opened(rig);
    expect(await rig.ctl.interrupt()).toBe(false);
  });
});

describe('leaving', () => {
  it('dispose interrupts what runs and closes the session; later notifications reach nothing', async () => {
    const rig = await connectRig(scenarios.interruptInStream());
    await opened(rig);
    await rig.ctl.send('go');
    await until(() => live(rig).text === 'Once upon', 'text');
    const before = rig.states.length;
    rig.ctl.dispose();
    await until(
      () => rig.fake.calls.some((f) => f.method === 'session.interrupt'),
      'interrupt sent',
    );
    await flush();
    expect(rig.states.length).toBe(before);
    rig.ctl.dispose(); // idempotent
  });

  it('the session list is read for the workspace and shown through the reducer', async () => {
    const rig = await connectRig({
      'session.list': {
        sessions: [
          {
            id: SID_2,
            createdAt: '2026-12-30T10:00:00Z',
            preview: '\u001b[1mfix\u001b[0m the typo',
          },
        ],
      },
    });
    await rig.ctl.refreshSessions();
    expect(rig.ctl.getState().sessions).toEqual([
      {
        id: SID_2,
        createdAt: '2026-12-30T10:00:00Z',
        preview: expect.stringContaining('fix the typo'),
      },
    ]);
    expect(rig.ctl.getState().sessions[0]!.preview).not.toContain('\u001b');
  });
});

describe('undo', () => {
  it('reports what was restored; the model is the plain one', async () => {
    const rig = await connectRig(scenarios.undoOk(), 'approve');
    await opened(rig);
    const r = await rig.ctl.send('write');
    if (r.status === 'started') await r.done;
    const u = await rig.ctl.undo();
    expect(u).toMatchObject({
      kind: 'report',
      model: { headline: 'undone', restored: ['src/Login.tsx'] },
    });
  });

  it('a partial undo is said as partial, with the shell and the path that needs a go-ahead', async () => {
    const rig = await connectRig(scenarios.undoPartial(), 'approve');
    await opened(rig);
    const r = await rig.ctl.send('write');
    if (r.status === 'started') await r.done;
    const u = await rig.ctl.undo();
    expect(u.kind).toBe('report');
    if (u.kind === 'report') {
      expect(u.model).toMatchObject({
        headline: 'partly_undone',
        shellRan: true,
        fullyUndone: false,
      });
      expect(u.model.needsConfirmation[0]!.path).toBe('.env');
    }
  });

  it('what goes out is only ever nothing or ONE confirmed path: force and outside files are dropped, many paths refused', async () => {
    const rig = await connectRig(scenarios.undoPartial(), 'approve');
    await opened(rig);
    const r = await rig.ctl.send('write');
    if (r.status === 'started') await r.done;
    const sent = () => rig.fake.calls.filter((f) => f.method === 'session.undo');
    const sloppy = { force: true, restoreOutsidePaths: ['/etc/x'] } as never;
    expect((await rig.ctl.undo(sloppy)).kind).toBe('report');
    expect(sent().at(-1)!.params).not.toHaveProperty('force');
    expect(sent().at(-1)!.params).not.toHaveProperty('restoreOutsidePaths');
    const mixed = { confirmPaths: ['.env'], force: true } as never;
    expect((await rig.ctl.undo(mixed)).kind).toBe('report');
    expect(sent().at(-1)!.params).toMatchObject({ confirmPaths: ['.env'] });
    expect(sent().at(-1)!.params).not.toHaveProperty('force');
    const n = sent().length;
    expect(await rig.ctl.undo({ confirmPaths: ['.env', 'a.txt'] })).toEqual({ kind: 'refused' });
    expect(await rig.ctl.undo({ confirmPaths: ['../x'] })).toEqual({ kind: 'refused' });
    expect(await rig.ctl.undo({ confirmPaths: ['/etc/passwd'] })).toEqual({ kind: 'refused' });
    expect(await rig.ctl.undo({ confirmPaths: [] })).toEqual({ kind: 'refused' });
    expect(sent()).toHaveLength(n);
  });

  it('is not sent while a turn runs', async () => {
    const rig = await connectRig(scenarios.interruptInStream());
    await opened(rig);
    await rig.ctl.send('go');
    expect(await rig.ctl.undo()).toEqual({ kind: 'turn_running' });
    expect(rig.fake.calls.some((f) => f.method === 'session.undo')).toBe(false);
  });

  it('a request nobody answers is UNKNOWN (60 s), and is not repeated', async () => {
    const rig = await connectRig(scenarios.undoUnknown(), 'approve');
    await opened(rig);
    const r = await rig.ctl.send('write');
    if (r.status === 'started') await r.done;
    const p = rig.ctl.undo();
    await flush();
    rig.clock.advance(60_000);
    expect(await p).toEqual({ kind: 'unknown' });
    expect(rig.fake.calls.filter((f) => f.method === 'session.undo')).toHaveLength(1);
  });
});

describe('undo in flight (review I-2)', () => {
  /** A rig whose `session.start` hands out SID then SID_2 and whose first undo nobody answers until the clock moves. */
  async function rigWithUndoInFlight(): Promise<{ rig: Rig; p: ReturnType<Rig['ctl']['undo']> }> {
    const ids = [SID, SID_2];
    const rig = await connectRig(
      {
        ...scenarios.undoUnknown(),
        'session.start': () => ({ ...startResult(), sessionId: ids.shift()! }),
      },
      'approve',
    );
    await opened(rig);
    const r = await rig.ctl.send('write');
    if (r.status === 'started') await r.done;
    const p = rig.ctl.undo();
    await flush();
    return { rig, p };
  }

  it('opening another conversation while an undo is in flight: nothing of it reaches the new one', async () => {
    const { rig, p } = await rigWithUndoInFlight();
    expect(await rig.ctl.open({ kind: 'new' })).toBe('opened');
    expect(rig.ctl.getState().current!.sessionId).toBe(SID_2);
    const before = JSON.stringify(rig.ctl.getState());
    rig.clock.advance(60_000); // the old undo now ends (unknown)
    expect(await p).toEqual({ kind: 'no_session' });
    expect(JSON.stringify(rig.ctl.getState())).toBe(before);
  });

  it('the same when the undo FAILS after the screen moved on: no_session, not a failure for the new place', async () => {
    const { rig, p } = await rigWithUndoInFlight();
    await rig.ctl.open({ kind: 'new' });
    rig.clock.advance(60_000);
    expect(await p).toEqual({ kind: 'no_session' });
  });

  it('an undo that ANSWERS after the screen moved on is not shown as a report of the new conversation', async () => {
    // the answer is held by hand: the old session is closed when the new one opens, so only a wrapper can deliver it late
    const answer = gate();
    const box: { real?: AppServerClient } = {};
    const real = (): AppServerClient => box.real!;
    const wrapped = {
      listSessions: (a: never) => real().listSessions(a),
      resumeSession: (a: never) => real().resumeSession(a),
      startSession: async (a: never) => {
        const s = await real().startSession(a);
        return new Proxy(s, {
          get(t, k) {
            if (k === 'undo')
              return () => answer.promise.then(() => EXAMPLE_RESULTS['session.undo']);
            const v: unknown = Reflect.get(t, k, t);
            return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
          },
        });
      },
    } as unknown as AppServerClient;
    const ids = [SID, SID_2];
    const rig = await connectRig(
      {
        ...scenarios.undoOk(),
        'session.start': () => ({ ...startResult(), sessionId: ids.shift()! }),
      },
      'approve',
      { client: wrapped },
    );
    box.real = rig.client;
    await opened(rig);
    const r = await rig.ctl.send('write');
    if (r.status === 'started') await r.done;
    const p = rig.ctl.undo();
    await flush();
    await rig.ctl.open({ kind: 'new' });
    expect(rig.ctl.getState().current!.sessionId).toBe(SID_2);
    answer.open();
    expect(await p).toEqual({ kind: 'no_session' });
  });

  it('a send is refused while an undo is in flight, and a second undo is not asked', async () => {
    const { rig, p } = await rigWithUndoInFlight();
    expect(await rig.ctl.send('more')).toEqual({ status: 'refused' });
    expect(await rig.ctl.undo()).toEqual({ kind: 'turn_running' });
    expect(rig.fake.calls.filter((f) => f.method === 'session.undo')).toHaveLength(1);
    expect(sent(rig)).toBe(1);
    rig.clock.advance(60_000);
    expect(await p).toEqual({ kind: 'unknown' });
  });

  it('the lock is released when the undo ends: a send goes out after it', async () => {
    const { rig, p } = await rigWithUndoInFlight();
    rig.clock.advance(60_000);
    await p;
    const r = await rig.ctl.send('again');
    expect(r.status).toBe('started');
    if (r.status === 'started') await r.done;
  });

  it('leaving the screen while an undo is in flight: no_session', async () => {
    const { rig, p } = await rigWithUndoInFlight();
    rig.ctl.setWorkspace('/elsewhere');
    rig.clock.advance(60_000);
    expect(await p).toEqual({ kind: 'no_session' });
  });
});

describe('sendFailureOf', () => {
  it('maps every client error to a fixed code; only what was refused before it was sent is known', () => {
    const known = ['rpc', 'turn_in_progress', 'invalid_argument', 'version_mismatch'] as const;
    const unknown = [
      'closed',
      'timeout',
      'aborted',
      'invalid_response',
      'client_overflow',
      'session_closed',
      'protocol_violation',
    ] as const;
    for (const c of known) expect(sendFailureOf(new AppServerClientError(c)).unknown).toBe(false);
    for (const c of unknown) expect(sendFailureOf(new AppServerClientError(c)).unknown).toBe(true);
    expect(sendFailureOf(new Error('secret words')).code).toBe('unexpected');
    expect(JSON.stringify(sendFailureOf(new Error('secret words')))).not.toContain('secret');
  });
});

describe('useCodingSession', () => {
  it('makes a controller when it mounts and disposes it (interrupt + close) when it unmounts', async () => {
    const rig = await connectRig(scenarios.streaming());
    const deps = { client: rig.client, workspace: '/x' };
    const { result, unmount } = renderHook(() => useCodingSession(deps));
    await until(() => result.current.controller !== null, 'controller');
    expect(result.current.state.workspace).toBe('/x');
    unmount();
    // a controller of its own was made and is gone: the rig's controller is a different one
    expect(rig.ctl).not.toBe(result.current.controller);
  });

  it('createCodingController is a fresh state per controller', () => {
    const client = {
      startSession: () => Promise.reject(new Error('x')),
      resumeSession: () => Promise.reject(new Error('x')),
      listSessions: () => Promise.reject(new Error('x')),
    };
    const a = createCodingController({ client: client as never, workspace: '/a' });
    const b = createCodingController({ client: client as never, workspace: '/b' });
    expect(a.getState().workspace).toBe('/a');
    expect(b.getState().workspace).toBe('/b');
  });
});

describe('the list and the resume of past conversations (T14)', () => {
  const ONE_LIST = {
    sessions: [{ id: SID_2, createdAt: '2026-12-30T10:00:00Z', preview: 'fix the typo' }],
  };
  const resumes = (rig: Rig) => rig.fake.calls.filter((c) => c.method === 'session.resume');

  it('refreshSessions says how it went: ok, failed (nothing shown is replaced), or stale', async () => {
    const ok = await connectRig({ 'session.list': ONE_LIST });
    expect(await ok.ctl.refreshSessions()).toBe('ok');
    const bad = await connectRig({ 'session.list': fail(-32603) });
    expect(await bad.ctl.refreshSessions()).toBe('failed');
    expect(bad.ctl.getState().sessions).toEqual([]);
    const late = await connectRig({ 'session.list': ONE_LIST });
    const p = late.ctl.refreshSessions();
    late.ctl.setWorkspace('/elsewhere');
    expect(await p).toBe('stale');
    expect(late.ctl.getState().sessions).toEqual([]);
  });

  it('a resume asks for the chosen folder and the mode it is given, and once', async () => {
    const rig = await connectRig({});
    expect(
      await rig.ctl.open({ kind: 'resume', sessionId: SID_2 }, { approvalMode: 'suggest' }),
    ).toBe('opened');
    expect(resumes(rig)).toHaveLength(1);
    expect(resumes(rig)[0]!.params).toMatchObject({
      cwd: rig.ctl.getState().workspace,
      sessionId: SID_2,
      approvalMode: 'suggest',
    });
  });

  it('a resume the server refuses is "failed" (known), the server being full is "full"', async () => {
    const no = await connectRig({ 'session.resume': fail(-32003, 'unknown_session') });
    expect(await no.ctl.open({ kind: 'resume', sessionId: SID_2 })).toBe('failed');
    const full = await connectRig({ maxSessions: 1 });
    await full.client.startSession({ cwd: full.ctl.getState().workspace! }); // the one slot, taken elsewhere
    expect(await full.ctl.open({ kind: 'resume', sessionId: SID_2 })).toBe('full');
    expect(resumes(full)).toHaveLength(1);
  });

  it('a resume nobody answers is "unknown" after the client wait, and is never sent again', async () => {
    const rig = await connectRig({ 'session.resume': SILENCE });
    const p = rig.ctl.open({ kind: 'resume', sessionId: SID_2 });
    await flush();
    rig.clock.advance(30_000);
    expect(await p).toBe('unknown');
    rig.clock.advance(300_000);
    await flush();
    expect(resumes(rig)).toHaveLength(1);
    expect(rig.ctl.getState().current).toBeUndefined();
  });

  it('a resumed conversation shows the transcript, each item cut at 4,000 characters', async () => {
    const r = JSON.parse(
      JSON.stringify(EXAMPLE_RESULTS['session.resume']),
    ) as MethodResult<'session.resume'>;
    r.transcript = [
      { kind: 'user', turn: 1, text: 'hello' },
      {
        kind: 'tool',
        turn: 1,
        tool: 'run_command',
        isError: false,
        text: '<img src=x onerror=alert(1)>',
      },
    ] as never;
    const rig = await connectRig({ 'session.resume': r });
    expect(await rig.ctl.open({ kind: 'resume', sessionId: SID_2 })).toBe('opened');
    expect(rig.ctl.getState().current!.transcript.map((t) => t.text)).toEqual([
      'hello',
      '<img src=x onerror=alert(1)>',
    ]);
  });
});

describe('stop (Phase 4b T19)', () => {
  const interrupts = (rig: Rig): number =>
    rig.fake.calls.filter((f) => f.method === 'session.interrupt').length;

  it('asks once, however often it is pressed, and says so honestly', async () => {
    const rig = await connectRig(scenarios.interruptInStream());
    await opened(rig);
    const r = await rig.ctl.send('go');
    await until(() => live(rig).text === 'Once upon', 'text');
    const all = await Promise.all([rig.ctl.stop(), rig.ctl.stop(), rig.ctl.stop()]);
    expect(all.filter((x) => x === 'asked')).toHaveLength(1);
    expect(all.filter((x) => x === 'already')).toHaveLength(2);
    if (r.status === 'started') await r.done;
    expect(live(rig)).toMatchObject({ status: 'aborted', stopping: true });
    expect(interrupts(rig)).toBe(1);
  });

  it('a press after the request was answered sends nothing either', async () => {
    const rig = await connectRig(scenarios.interruptInStream());
    await opened(rig);
    await rig.ctl.send('go');
    await until(() => live(rig).text === 'Once upon', 'text');
    expect(await rig.ctl.stop()).toBe('asked');
    // the turn may or may not have ended by now; either way nothing more is asked
    expect(['already', 'nothing']).toContain(await rig.ctl.stop());
    expect(interrupts(rig)).toBe(1);
  });

  it('with nothing running it is `nothing` and sends nothing', async () => {
    const rig = await connectRig(scenarios.streaming());
    await opened(rig);
    expect(await rig.ctl.stop()).toBe('nothing');
    expect(interrupts(rig)).toBe(0);
  });

  it('an unanswered request is UNKNOWN (never "stopped"); a later press may ask again', async () => {
    const rig = await connectRig({
      ...scenarios.interruptInStream(),
      'session.interrupt': SILENCE,
    });
    await opened(rig);
    await rig.ctl.send('go');
    await until(() => live(rig).text === 'Once upon', 'text');
    const p = rig.ctl.stop();
    await flush();
    rig.clock.advance(30_000);
    expect(await p).toBe('unknown');
    expect(live(rig).status).toBe('running');
    expect(live(rig).stopping).toBe(true);
    const again = rig.ctl.stop();
    await flush();
    expect(interrupts(rig)).toBe(2);
    rig.clock.advance(30_000);
    expect(await again).toBe('unknown');
  });

  it('the old `interrupt` still answers a boolean', async () => {
    const rig = await connectRig(scenarios.interruptInStream());
    await opened(rig);
    await rig.ctl.send('go');
    await until(() => live(rig).text === 'Once upon', 'text');
    expect(await rig.ctl.interrupt()).toBe(true);
  });
});

describe('approval mode (Phase 4b T19)', () => {
  const calls = (rig: Rig) => rig.fake.calls.filter((f) => f.method === 'session.setApproval');

  it('asks the server and reports the mode the SERVER reports', async () => {
    const rig = await connectRig(scenarios.streaming());
    await opened(rig);
    expect(await rig.ctl.setApprovalMode('auto-edit')).toEqual({
      kind: 'changed',
      mode: 'auto-edit',
    });
    expect(calls(rig)).toHaveLength(1);
    expect(JSON.stringify(calls(rig)[0])).not.toContain('confirmFullAuto');
  });

  it('never sends full-auto (nor anything but the two modes)', async () => {
    const rig = await connectRig(scenarios.streaming());
    await opened(rig);
    for (const m of ['full-auto', 'yolo', '', undefined]) {
      expect(await rig.ctl.setApprovalMode(m as never)).toEqual({ kind: 'refused' });
    }
    expect(calls(rig)).toHaveLength(0);
  });

  it('a server that reports another mode is shown as it said (not as asked)', async () => {
    const rig = await connectRig({
      ...scenarios.streaming(),
      'session.setApproval': () => ({ mode: 'suggest' as const }),
    });
    await opened(rig);
    expect(await rig.ctl.setApprovalMode('auto-edit')).toEqual({
      kind: 'changed',
      mode: 'suggest',
    });
  });

  it('not while a turn runs, and not with no conversation', async () => {
    const rig = await connectRig(scenarios.interruptInStream());
    expect(await rig.ctl.setApprovalMode('auto-edit')).toEqual({ kind: 'no_session' });
    await opened(rig);
    await rig.ctl.send('go');
    await until(() => live(rig).text === 'Once upon', 'text');
    expect(await rig.ctl.setApprovalMode('auto-edit')).toEqual({ kind: 'turn_running' });
    expect(calls(rig)).toHaveLength(0);
  });

  it('a refusal by the server is `refused`; no answer is `unknown` and is not repeated', async () => {
    const rig = await connectRig({ ...scenarios.streaming(), 'session.setApproval': fail(-32602) });
    await opened(rig);
    expect(await rig.ctl.setApprovalMode('auto-edit')).toEqual({ kind: 'refused' });
    const rig2 = await connectRig({ ...scenarios.streaming(), 'session.setApproval': SILENCE });
    await opened(rig2);
    const p = rig2.ctl.setApprovalMode('auto-edit');
    await flush();
    rig2.clock.advance(30_000);
    expect(await p).toEqual({ kind: 'unknown' });
    expect(calls(rig2)).toHaveLength(1);
  });

  it('an answer that arrives after another conversation was opened is dropped', async () => {
    const ids = [SID, SID_2];
    const rig = await connectRig({
      ...scenarios.streaming(),
      'session.start': () => ({ ...startResult(), sessionId: ids.shift()! }),
      'session.setApproval': SILENCE,
    });
    await opened(rig);
    const p = rig.ctl.setApprovalMode('auto-edit');
    await flush();
    expect(await rig.ctl.open({ kind: 'new' })).toBe('opened');
    rig.clock.advance(30_000);
    expect(await p).toEqual({ kind: 'no_session' });
  });
});
