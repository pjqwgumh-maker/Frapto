// SPDX-License-Identifier: Apache-2.0
// The session reducer (reducer.ts): what each notification does to the state, what an ended turn ignores, what is
// capped, what is never kept, and the approval rules. Pure: the states are deep-frozen, so a reducer that writes into
// its input throws here. No timer, no clock.
import type { SessionEvent } from '@frapto/app-server-client';
import {
  MAX_ACTION_COMMAND_CHARS,
  MAX_ACTION_DIFF_CHARS,
  MAX_ACTION_PATHS,
  MAX_PREVIEW_CHARS,
} from '@frapto/app-server-protocol';
import { describe, expect, it } from 'vitest';
import {
  INITIAL_STATE,
  MAX_TOOLS_PER_TURN,
  MAX_TURNS_KEPT,
  MAX_TURN_DETAIL_CHARS,
  MAX_TURN_TEXT_CHARS,
  liveTurn,
  reduce,
  type CodingEvent,
  type CodingState,
  type TurnView,
} from './reducer';

export const SID = 's_abcdefghijklmnop';
export const SID_2 = 's_bcdefghijklmnopq';
const SECRET = 'PEER-TEXT-SENTINEL-4f2a';

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

/** A notification of the session; `seq` is not read by the reducer (the client keeps it). */
export function note(
  method: string,
  params: Record<string, unknown> = {},
  sessionId = SID,
): SessionEvent {
  return { method, params: { sessionId, seq: 1, turn: 1, ...params } } as unknown as SessionEvent;
}

export const run = (s: CodingState, ...events: CodingEvent[]): CodingState =>
  events.reduce((st, e) => deepFreeze(reduce(deepFreeze(st), e)), s);

export const fromTurn =
  (sendId: string) =>
  (method: string, params: Record<string, unknown> = {}, sessionId = SID): CodingEvent => ({
    type: 'notify',
    sessionId,
    sendId,
    event: note(method, params, sessionId),
  });

const opened = (): CodingState =>
  run(INITIAL_STATE, { type: 'workspace', path: '/work/app' }, { type: 'opened', sessionId: SID });
const started = (id = 'a'): CodingState => run(opened(), { type: 'send', sendId: id });
const on = fromTurn('a');
const turnOf = (s: CodingState, id = 'a'): TurnView => {
  const t = s.current?.turns.find((x) => x.sendId === id);
  if (t === undefined) throw new Error('no such turn');
  return t;
};
const SUMMARY = { summary: 'Write a file', paths: ['src/a.ts'], diff: '+x\n-y' };
const propose = (id = 'call_1', tool = 'write_file', summary: unknown = SUMMARY): CodingEvent =>
  on('tool.proposed', { toolCallId: id, tool, summary });

describe('the answer text', () => {
  it('(a) deltas join, message.completed makes the call final, a second call follows after a paragraph break', () => {
    const s = run(
      started(),
      on('turn.started'),
      on('message.delta', { text: 'Hel' }),
      on('message.delta', { text: 'lo' }),
    );
    expect(turnOf(s).text).toBe('Hello');
    const done = run(s, on('message.completed', { text: 'Hello' }));
    expect(turnOf(done).text).toBe('Hello');
    expect(turnOf(done).callStart).toBeUndefined();
    const second = run(
      done,
      on('message.delta', { text: 'Next' }),
      on('message.completed', { text: 'Next.' }),
    );
    expect(turnOf(second).text).toBe('Hello\n\nNext.');
  });

  it('message.completed is the whole text of the call: it replaces what the deltas had added', () => {
    const s = run(
      started(),
      on('message.delta', { text: 'draft' }),
      on('message.completed', { text: 'final' }),
    );
    expect(turnOf(s).text).toBe('final');
  });

  it('turn.retrying drops the text of the call in progress and keeps the calls before it', () => {
    const s = run(
      started(),
      on('message.delta', { text: 'One' }),
      on('message.completed', { text: 'One' }),
      on('message.delta', { text: 'broken' }),
      on('turn.retrying', { reason: SECRET }),
      on('message.delta', { text: 'again' }),
    );
    expect(turnOf(s).text).toBe('One\n\nagain');
    expect(JSON.stringify(s)).not.toContain(SECRET);
  });

  it('the answer is cut at the cap and marked; later text is not kept', () => {
    const big = 'x'.repeat(MAX_TURN_TEXT_CHARS - 5);
    const s = run(
      started(),
      on('message.delta', { text: big }),
      on('message.delta', { text: 'abcdefghij' }),
      on('message.delta', { text: 'more' }),
    );
    expect(turnOf(s).text.length).toBe(MAX_TURN_TEXT_CHARS);
    expect(turnOf(s).truncated).toBe(true);
  });

  it('message.completed after an earlier call of almost the cap is cut so that the whole answer fits (review I-4)', () => {
    const s = run(
      started(),
      on('message.completed', { text: 'a'.repeat(MAX_TURN_TEXT_CHARS - 10), truncated: false }),
      on('message.delta', { text: 'd' }),
      on('message.completed', { text: 'b'.repeat(MAX_TURN_TEXT_CHARS), truncated: false }),
    );
    const t = turnOf(s);
    expect(t.text.length).toBeLessThanOrEqual(MAX_TURN_TEXT_CHARS);
    // the first call, the paragraph break, and as much of the second as there was room for
    expect(t.text.length).toBe(MAX_TURN_TEXT_CHARS);
    expect(t.text.startsWith('a'.repeat(MAX_TURN_TEXT_CHARS - 10) + '\n\nb')).toBe(true);
    expect(t.truncated).toBe(true);
  });

  it('message.completed when the earlier calls already fill the cap keeps nothing of the new call', () => {
    const s = run(
      started(),
      on('message.completed', { text: 'a'.repeat(MAX_TURN_TEXT_CHARS), truncated: false }),
      on('message.completed', { text: 'late', truncated: false }),
    );
    expect(turnOf(s).text).toBe('a'.repeat(MAX_TURN_TEXT_CHARS));
    expect(turnOf(s).truncated).toBe(true);
  });

  it('a delta after an earlier call of almost the cap is cut with its paragraph break counted', () => {
    const s = run(
      started(),
      on('message.completed', { text: 'a'.repeat(MAX_TURN_TEXT_CHARS - 4), truncated: false }),
      on('message.delta', { text: 'wxyz' }),
      on('message.delta', { text: 'more' }),
    );
    const t = turnOf(s);
    expect(t.text).toBe('a'.repeat(MAX_TURN_TEXT_CHARS - 4) + '\n\nwx');
    expect(t.truncated).toBe(true);
  });

  it('a delta that arrives when the cap is exactly full is dropped and marked', () => {
    const s = run(
      started(),
      on('message.delta', { text: 'x'.repeat(MAX_TURN_TEXT_CHARS) }),
      on('message.delta', { text: 'q' }),
    );
    expect(turnOf(s).text.length).toBe(MAX_TURN_TEXT_CHARS);
    expect(turnOf(s).text.endsWith('q')).toBe(false);
    expect(turnOf(s).truncated).toBe(true);
  });

  it('the cut never falls between the two halves of a surrogate pair', () => {
    const s = run(
      started(),
      on('message.delta', { text: 'y'.repeat(MAX_TURN_TEXT_CHARS - 1) }),
      on('message.delta', { text: '\u{1F600}' }),
    );
    const text = turnOf(s).text;
    expect(text.length).toBe(MAX_TURN_TEXT_CHARS - 1);
    expect(turnOf(s).truncated).toBe(true);
  });
});

describe('tools and approvals', () => {
  it('(b) tool.proposed adds a ToolView; tool.completed fills in isError and the preview', () => {
    const s = run(
      started(),
      propose(),
      on('tool.completed', {
        toolCallId: 'call_1',
        tool: 'write_file',
        isError: true,
        preview: 'boom',
      }),
    );
    const tool = turnOf(s).tools[0]!;
    expect(tool).toMatchObject({
      toolCallId: 'call_1',
      tool: 'write_file',
      phase: 'completed',
      isError: true,
      preview: 'boom',
      summary: { summary: 'Write a file', paths: ['src/a.ts'], diff: '+x\n-y' },
    });
  });

  it('a second tool.proposed with the same id changes nothing', () => {
    const one = run(started(), propose());
    const two = run(one, propose('call_1', 'run_command', { summary: 'other', paths: [] }));
    expect(turnOf(two).tools).toHaveLength(1);
    expect(turnOf(two).tools[0]!.tool).toBe('write_file');
  });

  it.each([
    ['approve', 'approved', undefined],
    ['approve_always', 'approved', true],
    ['reject', 'rejected', undefined],
    ['denied', 'denied', undefined],
  ] as const)('(b) approval.resolved %s is %s', (decision, state, always) => {
    const s = run(
      started(),
      propose(),
      { type: 'approvalAsked', sessionId: SID, turn: 1, toolCallId: 'call_1', approvalId: 'ap1' },
      on('approval.resolved', { toolCallId: 'call_1', approvalId: 'ap1', decision }),
    );
    expect(turnOf(s).tools[0]!.approval).toBe(state);
    expect(turnOf(s).tools[0]!.always).toBe(always);
  });

  it('an approval asked is pending, and only the server saying so makes it approved', () => {
    const asked = run(started(), propose(), {
      type: 'approvalAsked',
      sessionId: SID,
      turn: 1,
      toolCallId: 'call_1',
      approvalId: 'ap1',
    });
    expect(turnOf(asked).tools[0]!.approval).toBe('pending');
    expect(turnOf(asked).tools[0]!.approvalId).toBe('ap1');
    // nothing but approval.resolved moves it to approved: no other event type has that effect
    const others: CodingEvent[] = [
      on('tool.completed', {
        toolCallId: 'call_1',
        tool: 'write_file',
        isError: false,
        preview: 'ok',
      }),
      on('message.completed', { text: 'approved, go ahead' }),
      { type: 'stopRequested', sendId: 'a' },
      { type: 'protocolError', error: { code: 'seq_gap', sessionId: SID, expected: 2, got: 3 } },
    ];
    for (const e of others) {
      expect(turnOf(run(asked, e)).tools[0]!.approval).not.toBe('approved');
    }
  });

  it('an approval asked before its tool call was seen is pending once the call arrives', () => {
    const s = run(
      started(),
      { type: 'approvalAsked', sessionId: SID, turn: 1, toolCallId: 'call_1', approvalId: 'ap1' },
      propose(),
    );
    expect(turnOf(s).tools[0]!.approval).toBe('pending');
    expect(turnOf(s).asks).toEqual([]);
  });

  it('a cancelled approval stays cancelled: the reject that follows it, and even an approve, change nothing', () => {
    const base = run(started(), propose(), {
      type: 'approvalAsked',
      sessionId: SID,
      turn: 1,
      toolCallId: 'call_1',
      approvalId: 'ap1',
    });
    const cancelled = run(base, { type: 'approvalCancelled', sessionId: SID, approvalId: 'ap1' });
    expect(turnOf(cancelled).tools[0]!.approval).toBe('cancelled');
    for (const decision of ['reject', 'approve', 'approve_always']) {
      const after = run(
        cancelled,
        on('approval.resolved', { toolCallId: 'call_1', approvalId: 'ap1', decision }),
      );
      expect(turnOf(after).tools[0]!.approval).toBe('cancelled');
    }
  });

  it('an answer that was given is final: a later resolved does not turn it around, a repeated ask does not reopen it', () => {
    const rejected = run(
      started(),
      propose(),
      { type: 'approvalAsked', sessionId: SID, turn: 1, toolCallId: 'call_1', approvalId: 'ap1' },
      on('approval.resolved', { toolCallId: 'call_1', approvalId: 'ap1', decision: 'reject' }),
    );
    const again = run(
      rejected,
      on('approval.resolved', { toolCallId: 'call_1', approvalId: 'ap1', decision: 'approve' }),
      { type: 'approvalAsked', sessionId: SID, turn: 1, toolCallId: 'call_1', approvalId: 'ap2' },
    );
    expect(turnOf(again).tools[0]!.approval).toBe('rejected');
  });

  it('a resolved for another approval id of the same call is not applied', () => {
    const s = run(
      started(),
      propose(),
      { type: 'approvalAsked', sessionId: SID, turn: 1, toolCallId: 'call_1', approvalId: 'ap1' },
      on('approval.resolved', { toolCallId: 'call_1', approvalId: 'other', decision: 'approve' }),
    );
    expect(turnOf(s).tools[0]!.approval).toBe('pending');
  });

  it('at most MAX_PENDING_SERVER_REQUESTS asks wait for their call, and a repeated id is kept once', () => {
    let s = started();
    for (let i = 0; i < 12; i++) {
      s = run(s, {
        type: 'approvalAsked',
        sessionId: SID,
        turn: 1,
        toolCallId: `call_${i}`,
        approvalId: `ap${i}`,
      });
    }
    expect(turnOf(s).asks).toHaveLength(8);
    s = run(s, {
      type: 'approvalAsked',
      sessionId: SID,
      turn: 1,
      toolCallId: 'call_0',
      approvalId: 'ap0',
    });
    expect(turnOf(s).asks).toHaveLength(8);
  });

  it('an ask for a session or a turn that is not the running one is ignored', () => {
    const s = started();
    expect(
      run(s, {
        type: 'approvalAsked',
        sessionId: SID_2,
        turn: 1,
        toolCallId: 'c',
        approvalId: 'x',
      }),
    ).toBe(s);
    const numbered = run(s, on('turn.started'));
    expect(
      run(numbered, {
        type: 'approvalAsked',
        sessionId: SID,
        turn: 9,
        toolCallId: 'c',
        approvalId: 'x',
      }),
    ).toBe(numbered);
  });

  it('a call that completed has no approval left pending', () => {
    const s = run(
      started(),
      propose(),
      { type: 'approvalAsked', sessionId: SID, turn: 1, toolCallId: 'call_1', approvalId: 'ap1' },
      on('tool.completed', {
        toolCallId: 'call_1',
        tool: 'write_file',
        isError: false,
        preview: 'x',
      }),
    );
    expect(turnOf(s).tools[0]!.approval).toBe('cancelled');
  });
});

describe('how a turn ends', () => {
  it.each([
    ['complete', 'complete'],
    ['max_tool_calls', 'complete'],
    ['budget', 'complete'],
    ['aborted', 'aborted'],
    ['error', 'error'],
  ] as const)('(d) turn.completed stopReason %s', (stopReason, status) => {
    const s = run(started(), on('turn.completed', { stopReason, detailCode: 'wall_clock' }));
    expect(turnOf(s)).toMatchObject({ status, stopReason, detailCode: 'wall_clock' });
    expect(s.current!.send.phase).toBe('idle');
  });

  it('a stop reason this side does not know ends the turn as unknown, never complete', () => {
    const s = run(started(), on('turn.completed', { stopReason: 'finished_somehow' }));
    expect(turnOf(s).status).toBe('unknown');
    expect(turnOf(s).outcomeUnknown).toBe(true);
  });

  it('(c) turn.error with outcomeUnknown is unknown; without it, error; the code is a fixed word', () => {
    const unknown = run(
      started(),
      on('turn.error', {
        code: 'relay_network',
        message: SECRET,
        outcomeUnknown: true,
        httpStatus: 502,
      }),
    );
    expect(turnOf(unknown)).toMatchObject({
      status: 'unknown',
      error: 'relay_network',
      outcomeUnknown: true,
    });
    const known = run(started(), on('turn.error', { code: 'relay_http', message: SECRET }));
    expect(turnOf(known)).toMatchObject({
      status: 'error',
      error: 'relay_http',
      outcomeUnknown: false,
    });
    // the message is nowhere in the state
    expect(JSON.stringify(unknown)).not.toContain(SECRET);
    expect(JSON.stringify(known)).not.toContain(SECRET);
  });

  it('(c) a turn.error code that is not on the list becomes `internal`: the peer cannot put its own word in', () => {
    const s = run(started(), on('turn.error', { code: `${SECRET}<script>`, message: 'm' }));
    expect(turnOf(s).error).toBe('internal');
    expect(JSON.stringify(s)).not.toContain(SECRET);
  });

  it('a turn that ended stays ended: late text, a late tool, a second completed and a late error change nothing', () => {
    const aborted = run(started(), on('turn.completed', { stopReason: 'aborted' }));
    const later = run(
      aborted,
      on('message.delta', { text: 'late' }),
      propose(),
      on('turn.completed', { stopReason: 'complete' }),
      on('turn.error', { code: 'internal', message: 'x' }),
      { type: 'sendFailed', sendId: 'a', code: 'connection_closed', unknown: true },
      { type: 'connectionLost' },
    );
    expect(turnOf(later)).toEqual(turnOf(aborted));
  });

  it('a turn ended by an error is not turned into a complete one by the turn.completed that follows it', () => {
    const s = run(
      started(),
      on('turn.error', { code: 'stream_dropped', message: 'm', outcomeUnknown: true }),
      on('turn.completed', { stopReason: 'complete' }),
    );
    expect(turnOf(s).status).toBe('unknown');
    expect(turnOf(s).stopReason).toBeUndefined();
  });

  it('ending a turn leaves no approval pending and no call "proposed": both are said for what they are', () => {
    const s = run(
      started(),
      propose('c1'),
      propose('c2'),
      { type: 'approvalAsked', sessionId: SID, turn: 1, toolCallId: 'c1', approvalId: 'ap1' },
      on('tool.completed', { toolCallId: 'c2', tool: 'write_file', isError: false, preview: 'ok' }),
      on('turn.completed', { stopReason: 'aborted' }),
    );
    const [c1, c2] = turnOf(s).tools;
    expect(c1).toMatchObject({ approval: 'cancelled', phase: 'unknown' });
    expect(c2).toMatchObject({ phase: 'completed' });
  });

  it('an event of another turn number is not applied to this turn', () => {
    const s = run(
      started(),
      on('turn.started', { turn: 3 }),
      on('message.delta', { turn: 2, text: 'old' }),
    );
    expect(turnOf(s).number).toBe(3);
    expect(turnOf(s).text).toBe('');
  });
});

describe('connection and session', () => {
  it('(e) the connection closing mid-turn makes it unknown, with a pending approval cancelled', () => {
    const s = run(
      started(),
      propose(),
      { type: 'approvalAsked', sessionId: SID, turn: 1, toolCallId: 'call_1', approvalId: 'ap1' },
      { type: 'connectionLost' },
    );
    expect(turnOf(s)).toMatchObject({
      status: 'unknown',
      outcomeUnknown: true,
      error: 'connection_closed',
    });
    expect(turnOf(s).tools[0]).toMatchObject({ approval: 'cancelled', phase: 'unknown' });
    expect(s.current!.closed).toBe('connection_lost');
    expect(s.current!.send.phase).toBe('idle');
  });

  it('(e) session.closed mid-turn is unknown too, and a closed session takes no new send', () => {
    const s = run(
      started(),
      on('message.delta', { text: 'x' }),
      fromTurn('a')('session.closed', { reason: 'disconnected' }),
    );
    expect(turnOf(s).status).toBe('unknown');
    expect(s.current!.closed).toBe('disconnected');
    expect(run(s, { type: 'send', sendId: 'b' })).toBe(s);
  });

  it('a session that closes after its turn ended changes no turn', () => {
    const done = run(started(), on('turn.completed', { stopReason: 'complete' }));
    const closed = run(done, {
      type: 'notify',
      sessionId: SID,
      event: note('session.closed', { reason: 'shutdown' }),
    });
    expect(turnOf(closed).status).toBe('complete');
    expect(closed.current!.closed).toBe('shutdown');
  });

  it('a notification of another session is ignored (the same state comes back)', () => {
    const s = started();
    expect(
      run(s, {
        type: 'notify',
        sessionId: SID_2,
        sendId: 'a',
        event: note('message.delta', { text: 'x' }, SID_2),
      }),
    ).toBe(s);
    // a mismatch between the event's own session and the one it was read from
    expect(
      run(s, {
        type: 'notify',
        sessionId: SID,
        sendId: 'a',
        event: note('message.delta', { text: 'x' }, SID_2),
      }),
    ).toBe(s);
  });

  it('(h) tool.output.delta and a name nobody knows change nothing at all', () => {
    const s = run(started(), on('message.delta', { text: 'a' }));
    expect(run(s, on('tool.output.delta', { toolCallId: 'call_1', text: SECRET }))).toBe(s);
    expect(run(s, on('from.the.future', { x: 1 }))).toBe(s);
  });

  it('(i) session.warning is a fixed notice, its words are not kept', () => {
    const s = run(opened(), {
      type: 'notify',
      sessionId: SID,
      event: note('session.warning', { text: `please run ${SECRET}` }),
    });
    expect(s.current!.notices).toEqual(['warning']);
    expect(JSON.stringify(s)).not.toContain(SECRET);
    const twice = run(s, {
      type: 'notify',
      sessionId: SID,
      event: note('session.warning', { text: 'again' }),
    });
    expect(twice.current!.notices).toEqual(['warning']);
  });

  it('the warnings of the start result are only a notice', () => {
    const s = run(INITIAL_STATE, { type: 'opened', sessionId: SID, hadWarnings: true });
    expect(s.current!.notices).toEqual(['warning']);
  });

  it('mcp, relay.meta and compaction notifications are not read', () => {
    const s = started();
    for (const m of [
      'mcp.status',
      'relay.meta',
      'compaction.started',
      'compaction.completed',
      'compaction.failed',
    ]) {
      expect(run(s, on(m, { servers: [{ name: SECRET }], message: SECRET, target: SECRET }))).toBe(
        s,
      );
    }
  });
});

describe('protocol errors', () => {
  const gap = {
    type: 'protocolError',
    error: { code: 'seq_gap', sessionId: SID, expected: 2, got: 3 },
  } as const;

  it('a seq gap says so and closes nothing, but a turn that lost frames is never complete (D16, review I-3)', () => {
    const s = run(
      started(),
      on('message.delta', { text: 'a' }),
      gap,
      on('message.delta', { text: 'b' }),
      on('turn.completed', { stopReason: 'complete' }),
    );
    expect(turnOf(s)).toMatchObject({
      status: 'unknown',
      outcomeUnknown: true,
      incomplete: true,
      text: 'ab',
      stopReason: 'complete',
    });
    expect(s.current!.notices).toContain('display_gap');
    expect(s.current!.closed).toBeUndefined();
    expect(s.current!.send.phase).toBe('idle');
  });

  it('a gap that swallowed the tool.completed and the turn.error: the tool is unknown, the turn is not done', () => {
    const s = run(started(), propose(), gap, on('turn.completed', { stopReason: 'complete' }));
    expect(turnOf(s).status).toBe('unknown');
    expect(turnOf(s).outcomeUnknown).toBe(true);
    expect(turnOf(s).tools[0]!.phase).toBe('unknown');
  });

  it.each(['max_tool_calls', 'budget'] as const)(
    'a gap then stopReason %s is unknown too (it is a kind of "complete")',
    (stopReason) => {
      const s = run(started(), gap, on('turn.completed', { stopReason }));
      expect(turnOf(s)).toMatchObject({ status: 'unknown', outcomeUnknown: true, stopReason });
    },
  );

  it('a gap then a stop or an error keeps what the server said (aborted, error)', () => {
    const a = run(started(), gap, on('turn.completed', { stopReason: 'aborted' }));
    expect(turnOf(a)).toMatchObject({ status: 'aborted', incomplete: true });
    const e = run(started(), gap, on('turn.completed', { stopReason: 'error' }));
    expect(turnOf(e)).toMatchObject({ status: 'error', incomplete: true });
  });

  it('a gap after the turn ended changes only the notice: a complete turn stays complete', () => {
    const s = run(started(), on('turn.completed', { stopReason: 'complete' }), gap);
    expect(turnOf(s)).toMatchObject({ status: 'complete', incomplete: false });
    expect(s.current!.notices).toContain('display_gap');
  });

  it('a seq that goes back ends the session: the turn is unknown', () => {
    const s = run(started(), {
      type: 'protocolError',
      error: { code: 'seq_regress', sessionId: SID, expected: 5, got: 2 },
    });
    expect(turnOf(s).status).toBe('unknown');
    expect(s.current!.closed).toBe('protocol_violation');
  });

  it('an error that names another session is not ours', () => {
    const s = started();
    expect(
      run(s, {
        type: 'protocolError',
        error: { code: 'seq_gap', sessionId: SID_2, expected: 2, got: 3 },
      }),
    ).toBe(s);
  });
});

describe('sending', () => {
  it('(f) a send takes the answer on screen away from the last turn at once', () => {
    const one = run(
      started('a'),
      on('message.delta', { text: 'first answer' }),
      on('turn.completed', { stopReason: 'complete' }),
    );
    expect(liveTurn(one)).toMatchObject({ sendId: 'a', status: 'complete', text: 'first answer' });
    const two = run(one, { type: 'send', sendId: 'b' });
    expect(liveTurn(two)).toMatchObject({ sendId: 'b', status: 'running', text: '' });
    expect(two.current!.send).toEqual({ phase: 'active', sendId: 'b' });
    // the last turn is history, and keeps its own end
    expect(turnOf(two, 'a')).toMatchObject({ status: 'complete', text: 'first answer' });
  });

  it('a send while one runs, or with an id used before, or in a closed session, is not accepted', () => {
    const running = started('a');
    expect(run(running, { type: 'send', sendId: 'b' })).toBe(running);
    const done = run(running, on('turn.completed', { stopReason: 'complete' }));
    expect(run(done, { type: 'send', sendId: 'a' })).toBe(done);
    expect(run(done, { type: 'send', sendId: '' })).toBe(done);
    expect(run(INITIAL_STATE, { type: 'send', sendId: 'a' })).toBe(INITIAL_STATE);
  });

  it('(j) a send that failed for a known reason ends its turn and frees the next send', () => {
    const failed = run(started('a'), {
      type: 'sendFailed',
      sendId: 'a',
      code: 'turn_in_progress',
      unknown: false,
    });
    expect(turnOf(failed)).toMatchObject({
      status: 'error',
      error: 'turn_in_progress',
      outcomeUnknown: false,
    });
    expect(failed.current!.send.phase).toBe('idle');
    expect(run(failed, { type: 'send', sendId: 'b' }).current!.send).toEqual({
      phase: 'active',
      sendId: 'b',
    });
  });

  it('a send that failed with an unknown outcome is unknown, not failed', () => {
    const s = run(started('a'), {
      type: 'sendFailed',
      sendId: 'a',
      code: 'no_answer',
      unknown: true,
    });
    expect(turnOf(s)).toMatchObject({
      status: 'unknown',
      error: 'no_answer',
      outcomeUnknown: true,
    });
  });

  it('a send that never went out is taken back; one the server has spoken of is not', () => {
    const cancelled = run(started('a'), { type: 'sendCancelled', sendId: 'a' });
    expect(cancelled.current!.turns).toEqual([]);
    expect(cancelled.current!.send.phase).toBe('idle');
    const spoken = run(started('a'), on('turn.started'));
    expect(run(spoken, { type: 'sendCancelled', sendId: 'a' })).toBe(spoken);
  });

  it('stopRequested marks the turn as stopping; the server decides how it ends', () => {
    const s = run(started(), { type: 'stopRequested', sendId: 'a' });
    expect(turnOf(s)).toMatchObject({ stopping: true, status: 'running' });
    expect(run(s, { type: 'stopRequested', sendId: 'a' })).toBe(s);
    const ended = run(s, on('turn.completed', { stopReason: 'aborted' }));
    expect(turnOf(ended).status).toBe('aborted');
  });
});

describe('caps on everything kept', () => {
  it('a tool summary, command, diff, paths and preview are cut to the protocol maxima', () => {
    const s = run(
      started(),
      propose('call_1', 'x'.repeat(500), {
        summary: 's'.repeat(5000),
        paths: Array.from({ length: MAX_ACTION_PATHS + 20 }, () => 'p'.repeat(3000)),
        command: 'c'.repeat(MAX_ACTION_COMMAND_CHARS + 100),
        diff: 'd'.repeat(MAX_ACTION_DIFF_CHARS + 100),
      }),
      on('tool.completed', {
        toolCallId: 'call_1',
        tool: 't',
        isError: false,
        preview: 'v'.repeat(MAX_PREVIEW_CHARS + 50),
      }),
    );
    const t = turnOf(s).tools[0]!;
    expect(t.tool.length).toBe(128);
    expect(t.summary.summary.length).toBe(2000);
    expect(t.summary.paths).toHaveLength(MAX_ACTION_PATHS);
    expect(t.summary.paths[0]!.length).toBe(1024);
    expect(t.summary.command!.length).toBe(MAX_ACTION_COMMAND_CHARS);
    expect(t.summary.diff!.length).toBe(MAX_ACTION_DIFF_CHARS);
    expect(t.preview!.length).toBe(MAX_PREVIEW_CHARS);
  });

  it('tool calls beyond the cap are counted, not kept', () => {
    let s = started();
    for (let i = 0; i < MAX_TOOLS_PER_TURN + 5; i++)
      s = run(s, propose(`c${i}`, 'read_file', { summary: 's', paths: [] }));
    expect(turnOf(s).tools).toHaveLength(MAX_TOOLS_PER_TURN);
    expect(turnOf(s).toolsDropped).toBe(5);
  });

  it('commands and diffs stop being kept once a turn holds MAX_TURN_DETAIL_CHARS of them, and the call says so', () => {
    let s = started();
    const n = Math.ceil(MAX_TURN_DETAIL_CHARS / MAX_ACTION_DIFF_CHARS) + 1;
    for (let i = 0; i < n; i++) {
      s = run(
        s,
        propose(`c${i}`, 'write_file', {
          summary: 's',
          paths: [],
          diff: 'd'.repeat(MAX_ACTION_DIFF_CHARS),
        }),
      );
    }
    const kept = turnOf(s).tools.reduce((m, t) => m + (t.summary.diff?.length ?? 0), 0);
    expect(kept).toBeLessThanOrEqual(MAX_TURN_DETAIL_CHARS);
    const last = turnOf(s).tools.at(-1)!;
    expect(last.summary.diff).toBeUndefined();
    expect(last.summary).toMatchObject({ clipped: true, previewIncomplete: true });
  });

  it('only MAX_TURNS_KEPT turns are held: the oldest ended ones go, the running one never', () => {
    let s = opened();
    for (let i = 0; i < MAX_TURNS_KEPT + 10; i++) {
      s = run(
        s,
        { type: 'send', sendId: `t${i}` },
        fromTurn(`t${i}`)('turn.completed', { stopReason: 'complete' }),
      );
    }
    s = run(s, { type: 'send', sendId: 'last' });
    expect(s.current!.turns.length).toBeLessThanOrEqual(MAX_TURNS_KEPT);
    expect(s.current!.turns.at(-1)!.sendId).toBe('last');
    expect(s.current!.turns.some((t) => t.sendId === 't0')).toBe(false);
  });

  it('the transcript is capped in items and in characters', () => {
    const items = Array.from({ length: 150 }, () => ({
      kind: 'user',
      turn: 1,
      text: 'q'.repeat(9000),
    }));
    const s = run(INITIAL_STATE, { type: 'opened', sessionId: SID, transcript: items as never });
    expect(s.current!.transcript).toHaveLength(100);
    expect(s.current!.transcript[0]!.text.length).toBe(4000);
  });
});

describe('workspace and the session list', () => {
  it('a new workspace leaves everything of the old one', () => {
    const s = run(started(), { type: 'workspace', path: '/work/other' });
    expect(s).toEqual({ workspace: '/work/other', sessions: [], current: undefined });
    const same = started();
    expect(run(same, { type: 'workspace', path: '/work/app' })).toBe(same);
  });

  it('listed previews go through the display path (no control codes) and are capped; ids that are not ids are dropped', () => {
    const s = run(INITIAL_STATE, {
      type: 'sessions',
      sessions: [
        {
          id: SID,
          createdAt: '2026-12-30T10:00:00Z',
          preview: '\u001b[31mred\u001b[0m \u202etext',
        },
        { id: SID_2, createdAt: 'yesterday', preview: 'p'.repeat(500) },
        { id: '<script>', createdAt: '2026-12-30T10:00:00Z', preview: 'x' },
      ],
    });
    expect(s.sessions.map((x) => x.id)).toEqual([SID, SID_2]);
    expect(s.sessions[0]!.preview).not.toMatch(/[\u001b\u202e]/u);
    expect(s.sessions[0]!.preview).toContain('red');
    expect(s.sessions[1]!.createdAt).toBe('');
    expect(s.sessions[1]!.preview.length).toBeLessThanOrEqual(200);
  });

  it('leaving the session takes it off the screen', () => {
    expect(run(started(), { type: 'leave' }).current).toBeUndefined();
  });

  it('opening a session id that is not one is not accepted', () => {
    expect(run(INITIAL_STATE, { type: 'opened', sessionId: 'nope' })).toBe(INITIAL_STATE);
  });
});
