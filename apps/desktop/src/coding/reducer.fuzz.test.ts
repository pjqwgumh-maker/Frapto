// SPDX-License-Identifier: Apache-2.0
// Properties of the session state over random event orders (seeded, so every run is the same run):
//  1. the reducer itself: arbitrary orders of valid, late, repeated, foreign and junk events;
//  2. the whole stack: the real client and controller over the fake app-server's scenarios, with the person's answer,
//     the moment of an interrupt and the moment the child dies chosen at random.
// The invariants are the ones the screen leans on: an ended turn never changes; an approval is `approved` only when the
// server said so; nothing pending or in progress survives an end; peer text that is not the model's or the action's
// own is nowhere in the state; everything stays within its cap; the same events give the same state.
import type { SessionEvent } from '@frapto/app-server-client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  INITIAL_STATE,
  MAX_TOOLS_PER_TURN,
  MAX_TURN_TEXT_CHARS,
  MAX_TURNS_KEPT,
  reduce,
  type CodingEvent,
  type CodingState,
  type TurnView,
} from './reducer';
import { closeRigs, connectRig, flush, until, type Decide } from './testkit/rig';
import { scenarios, type ServerScript } from './testkit/script';

const SID = 's_abcdefghijklmnop';
const SENTINEL = 'PEER-SENTINEL-9c1d';

/** A small, fixed-seed generator (mulberry32): the same numbers on every run and every machine. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

const CALLS = ['c1', 'c2', 'c3'] as const;
const APPROVALS = ['a1', 'a2', 'a3'] as const;
const SENDS = ['s1', 's2', 's3'] as const;
const DECISIONS = ['approve', 'approve_always', 'reject', 'denied', 'bogus'] as const;
const STOPS = ['complete', 'max_tool_calls', 'budget', 'aborted', 'error', 'odd'] as const;
const ERRORS = ['stream_dropped', 'relay_http', 'internal', SENTINEL] as const;

function note(method: string, params: Record<string, unknown>): SessionEvent {
  return { method, params: { sessionId: SID, seq: 1, ...params } } as unknown as SessionEvent;
}

/** One random event: mostly plausible, sometimes late, repeated, foreign or junk. */
function randomEvent(r: () => number): CodingEvent {
  const turn = pick(r, [1, 1, 1, 2]);
  const sendId = pick(r, SENDS);
  const call = pick(r, CALLS);
  const notify = (method: string, params: Record<string, unknown>): CodingEvent => ({
    type: 'notify',
    sessionId: r() < 0.05 ? 's_bcdefghijklmnopq' : SID,
    sendId,
    event: note(method, { turn, ...params }),
  });
  const n = Math.floor(r() * 24);
  switch (n) {
    case 0:
      return { type: 'send', sendId };
    case 1:
      return { type: 'sendCancelled', sendId };
    case 2:
      return { type: 'sendFailed', sendId, code: 'no_answer', unknown: r() < 0.5 };
    case 3:
      return { type: 'stopRequested', sendId };
    case 4:
      return notify('turn.started', {});
    case 5:
      return notify('message.delta', {
        text: pick(r, ['a', 'bb', 'x'.repeat(50_000), '\u{1F600}']),
      });
    case 6:
      return notify('message.completed', {
        text: pick(r, ['done', '', 'y'.repeat(120_000)]),
        truncated: r() < 0.2,
      });
    case 7:
      return notify('turn.retrying', { reason: SENTINEL });
    case 8:
      return notify('tool.proposed', {
        toolCallId: call,
        tool: 'write_file',
        summary: { summary: 's', paths: ['p'], diff: pick(r, ['+x', 'd'.repeat(150_000)]) },
      });
    case 9:
      return {
        type: 'approvalAsked',
        sessionId: SID,
        turn,
        toolCallId: call,
        approvalId: pick(r, APPROVALS),
      };
    case 10:
      return { type: 'approvalCancelled', sessionId: SID, approvalId: pick(r, APPROVALS) };
    case 11:
      return notify('approval.resolved', {
        toolCallId: call,
        approvalId: r() < 0.7 ? pick(r, APPROVALS) : undefined,
        decision: pick(r, DECISIONS),
      });
    case 12:
      return notify('tool.completed', {
        toolCallId: call,
        tool: 't',
        isError: r() < 0.5,
        preview: 'ok',
      });
    case 13:
      return notify('turn.error', {
        code: pick(r, ERRORS),
        message: SENTINEL,
        outcomeUnknown: r() < 0.5,
      });
    case 14:
      return notify('turn.completed', {
        stopReason: pick(r, STOPS),
        detailCode: r() < 0.5 ? 'wall_clock' : SENTINEL,
      });
    case 15:
      return { type: 'connectionLost' };
    case 16:
      return {
        type: 'notify',
        sessionId: SID,
        event: note('session.closed', {
          reason: pick(r, ['closed', 'disconnected', 'log_broken', SENTINEL]),
        }),
      };
    case 17:
      return {
        type: 'notify',
        sessionId: SID,
        event: note('session.warning', { text: SENTINEL }),
      };
    case 18:
      return notify(pick(r, ['tool.output.delta', 'from.the.future', 'relay.meta', 'mcp.status']), {
        text: SENTINEL,
        target: SENTINEL,
      });
    case 19:
      return {
        type: 'protocolError',
        error: pick(r, [
          { code: 'seq_gap', sessionId: SID, expected: 2, got: 3 },
          { code: 'seq_regress', sessionId: SID, expected: 4, got: 1 },
          { code: 'invalid_frame' },
        ] as const),
      };
    case 20:
      return { type: 'opened', sessionId: SID, hadWarnings: r() < 0.3 };
    case 21:
      return { type: 'leave' };
    case 22:
      // junk that a buggy caller could hand over: the reducer must not throw on it
      return {
        type: 'notify',
        sessionId: SID,
        sendId,
        event: pick(r, [
          null,
          7,
          'x',
          { method: 5 },
          { method: 'message.delta' },
          { method: 'message.delta', params: 3 },
        ]) as never,
      };
    default:
      return { type: 'workspace', path: pick(r, ['/w/a', '/w/a', '/w/b']) };
  }
}

const isTerminal = (t: TurnView): boolean => t.status !== 'running';

/** Checks one state against the invariants; `fromServer` is what the server said about each call. */
function checkInvariants(s: CodingState, fromServer: { approved: Set<string> }): void {
  const text = JSON.stringify(s);
  expect(text).not.toContain(SENTINEL);
  const c = s.current;
  if (c === undefined) return;
  expect(c.turns.length).toBeLessThanOrEqual(MAX_TURNS_KEPT);
  const running = c.turns.filter((t) => t.status === 'running');
  expect(running.length).toBeLessThanOrEqual(1);
  // the send state and the running turn agree
  expect(c.send.phase === 'active').toBe(running.length === 1);
  if (c.closed !== undefined) expect(running).toHaveLength(0);
  for (const t of c.turns) {
    expect(t.text.length).toBeLessThanOrEqual(MAX_TURN_TEXT_CHARS);
    expect(t.tools.length).toBeLessThanOrEqual(MAX_TOOLS_PER_TURN);
    expect(t.asks.length).toBeLessThanOrEqual(8);
    if (t.status === 'unknown') expect(t.outcomeUnknown).toBe(true);
    // a turn that lost frames is never shown as complete (D16)
    if (t.incomplete) expect(t.status).not.toBe('complete');
    if (isTerminal(t)) {
      expect(t.asks).toEqual([]);
      expect(t.callStart).toBeUndefined();
      for (const x of t.tools) {
        expect(x.approval).not.toBe('pending');
        expect(x.phase).not.toBe('proposed');
      }
    }
    for (const x of t.tools) {
      // the only way to an approved call is the server having said so
      if (x.approval === 'approved') expect(fromServer.approved.has(x.toolCallId)).toBe(true);
      expect(x.summary.diff === undefined || x.summary.diff.length <= 200_000).toBe(true);
    }
  }
}

describe('the reducer over random orders of events', () => {
  it('keeps every invariant, never throws, never changes an ended turn, and is deterministic', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = prng(seed);
      const events: CodingEvent[] = [
        { type: 'workspace', path: '/w/a' },
        { type: 'opened', sessionId: SID },
      ];
      for (let i = 0; i < 60; i++) events.push(randomEvent(r));

      let s = INITIAL_STATE;
      const ended = new Map<string, TurnView>();
      const approved = new Set<string>();
      const cancelledTools = new Set<string>();
      for (const e of events) {
        const before = s;
        s = reduce(before, e);
        if (
          e.type === 'notify' &&
          (e.event as SessionEvent | null)?.method === 'approval.resolved'
        ) {
          const p = (e.event as { params: { toolCallId: string; decision: string } }).params;
          if (p.decision === 'approve' || p.decision === 'approve_always')
            approved.add(p.toolCallId);
        }
        // an ended turn (same session) is never different afterwards
        for (const t of s.current?.turns ?? []) {
          const was = ended.get(t.sendId);
          if (was !== undefined && s.current === before.current) expect(t).toEqual(was);
        }
        for (const t of s.current?.turns ?? []) {
          if (isTerminal(t)) {
            const was = before.current?.turns.find((x) => x.sendId === t.sendId);
            if (was !== undefined && isTerminal(was)) {
              // ended before: only a sweep of old turns may have removed it, never a change
              expect(t.status).toBe(was.status);
              expect(t.text).toBe(was.text);
              expect(t.tools).toEqual(was.tools);
            }
          }
        }
        // a cancelled approval is never approved later
        for (const t of s.current?.turns ?? []) {
          for (const x of t.tools) {
            const key = `${t.sendId}/${x.toolCallId}`;
            if (x.approval === 'cancelled') cancelledTools.add(key);
            else if (cancelledTools.has(key)) expect(x.approval).toBe('cancelled');
          }
        }
        // a session that is opened again, left, or another workspace: what it held is gone, history starts over
        if (e.type === 'opened' || e.type === 'leave' || e.type === 'workspace') {
          ended.clear();
          cancelledTools.clear();
        }
        for (const t of s.current?.turns ?? []) if (isTerminal(t)) ended.set(t.sendId, t);
        checkInvariants(s, { approved });
      }
      // same events, same state
      const again = events.reduce(reduce, INITIAL_STATE);
      expect(again).toEqual(s);
    }
  });

  it('an arbitrary event never throws (shapes a caller should never hand over included)', () => {
    const r = prng(99);
    const junk: unknown[] = [
      null,
      undefined,
      1,
      'x',
      [],
      {},
      { type: 'nope' },
      { type: 'notify' },
      { type: 'sessions', sessions: 7 },
      { type: 'opened', sessionId: {} },
      { type: 'approvalAsked' },
      { type: 'protocolError', error: null },
    ];
    let s: CodingState = reduce(reduce(INITIAL_STATE, { type: 'workspace', path: '/w' }), {
      type: 'opened',
      sessionId: SID,
    });
    s = reduce(s, { type: 'send', sendId: 's1' });
    for (let i = 0; i < 2000; i++) {
      const e = r() < 0.5 ? (pick(r, junk) as CodingEvent) : randomEvent(r);
      expect(() => (s = reduce(s, e))).not.toThrow();
    }
  });
});

// ---------- the whole stack over the fake app-server ----------

afterEach(() => {
  closeRigs();
});

const SCENARIOS: readonly [string, () => ServerScript][] = [
  ['streaming', scenarios.streaming],
  ['approve', scenarios.approve],
  ['alwaysNotRemembered', scenarios.alwaysNotRemembered],
  ['hazardCommand', scenarios.hazardCommand],
  ['hostileOutput', scenarios.hostileOutput],
  ['interruptInApproval', scenarios.interruptInApproval],
  ['interruptInStream', scenarios.interruptInStream],
  ['childCrash', scenarios.childCrash],
  ['undoPartial', scenarios.undoPartial],
];
const ANSWERS: readonly Decide[] = ['approve', 'reject', 'approve_always', 'hold'];

describe('the real client and controller over the fake app-server, with random timing', () => {
  it('never approves what the person did not, and ends every turn honestly', async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = prng(seed * 7919);
      const [name, make] = pick(r, SCENARIOS);
      const answer = pick(r, ANSWERS);
      const rig = await connectRig(make(), answer);
      expect(await rig.ctl.open({ kind: 'new' }), name).toBe('opened');
      const res = await rig.ctl.send('go');
      expect(res.status, name).toBe('started');
      // at a random moment: stop it, kill the child, or leave it
      const action = pick(r, ['none', 'interrupt', 'crash', 'interrupt', 'crash'] as const);
      const wait = Math.floor(r() * 400);
      for (let i = 0; i < wait; i++) await Promise.resolve();
      if (action === 'interrupt') await rig.ctl.interrupt();
      if (action === 'crash') rig.fake.crash({ code: 3 });
      // a held approval with nobody to stop the turn never ends on its own: stop it (the person's own way out)
      await flush(300);
      if (rig.ctl.getState().current?.send.phase === 'active') await rig.ctl.interrupt();
      if (res.status === 'started') {
        await Promise.race([res.done, until(() => rig.fake.ended, 'ended')]);
      }
      await flush(300);

      const approvedByServer = new Set(
        rig.fake.approvals
          .filter((a) => a.effective === 'approve' || a.effective === 'approve_always')
          .map((a) => a.approvalId),
      );
      for (const st of rig.states) {
        checkInvariants(st, { approved: new Set(rig.asked.map((a) => a.toolCallId)) });
        for (const t of st.current?.turns ?? []) {
          for (const x of t.tools) {
            if (x.approval === 'approved') {
              // nobody answered yes unless the person's answer was yes
              expect(answer, `${name}: approved without a yes`).not.toBe('reject');
              expect(answer, `${name}: approved while holding`).not.toBe('hold');
              expect(x.approvalId === undefined || approvedByServer.has(x.approvalId), name).toBe(
                true,
              );
            }
          }
        }
      }
      const last = rig.ctl.getState();
      const t = last.current?.turns.at(-1);
      if (t !== undefined) {
        // at the end nothing is left running or pending
        expect(t.status, name).not.toBe('running');
        // a turn the child's death cut short is never called complete
        if (action === 'crash' && rig.fake.ended && t.stopReason === undefined) {
          expect(['unknown', 'aborted', 'error'], name).toContain(t.status);
        }
        if (t.status === 'complete') expect(t.stopReason, name).toBeDefined();
      }
      // the per-seed rig is closed before the next one
      closeRigs();
    }
  });
});
