// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { riskOf } from '../../coding/risk';
import {
  clipOutput,
  diffLinesOf,
  outputLinesOf,
  requestOf,
  slipOf,
  toolCord,
  turnCord,
  turnNotes,
} from './ledgerModel';
import { DIFF, tool, turn } from './testkit.ledger';

describe('toolCord: what the line of one action looks like', () => {
  it('waiting for a person is "approving", never a working line', () => {
    expect(toolCord(tool({ approval: 'pending' }), true).state).toBe('approving');
    // no result and the turn still running: a proposed action that the reducer marked unknown is unknown, not "working"
    expect(toolCord(tool({ approval: 'approved', phase: 'unknown' }), true).state).toBe('unknown');
  });
  it('a person who said no is "rejected", also after the result came back as an error', () => {
    expect(toolCord(tool({ approval: 'rejected' }), true).state).toBe('rejected');
    expect(
      toolCord(tool({ approval: 'rejected', phase: 'completed', isError: true }), false).state,
    ).toBe('rejected');
  });
  it('a rule that denied it is its own word, not a failure and not a person', () => {
    const c = toolCord(tool({ approval: 'denied' }), true);
    expect(c.state).toBe('stopped');
    expect(c.key).toBe('coding.cord.blocked');
  });
  it('a result that came back is done or failed', () => {
    expect(toolCord(tool({ phase: 'completed', isError: false }), true).state).toBe('complete');
    expect(toolCord(tool({ phase: 'completed', isError: true }), true).state).toBe('failed');
  });
  it('allowed or run without asking, with no result yet, is working while the turn runs', () => {
    expect(toolCord(tool({ approval: 'approved' }), true).state).toBe('pending');
    expect(toolCord(tool({}), true).state).toBe('pending');
  });
  it('no result and the turn is over is unknown, never done and never failed', () => {
    for (const approval of [undefined, 'approved', 'cancelled'] as const) {
      const c = toolCord(tool({ phase: 'unknown', ...(approval ? { approval } : {}) }), false);
      expect(c.state).toBe('unknown');
      expect(c.key).toBe('coding.cord.unknown');
    }
  });
  it('a withdrawn approval is not shown as a finished or a working action', () => {
    expect(toolCord(tool({ approval: 'cancelled' }), true).state).toBe('unknown');
  });
});

describe('turnCord', () => {
  it('each status has its own line and word', () => {
    expect(turnCord(turn({ status: 'running' }))).toEqual({
      state: 'streaming',
      key: 'coding.cord.working',
    });
    expect(turnCord(turn({ status: 'complete' })).state).toBe('complete');
    expect(turnCord(turn({ status: 'aborted' })).state).toBe('stopped');
    expect(turnCord(turn({ status: 'error' })).state).toBe('failed');
    expect(turnCord(turn({ status: 'unknown' }))).toEqual({
      state: 'unknown',
      key: 'coding.cord.unknown',
    });
  });
  it('a complete turn that stopped at a limit is "stopped early", not "done"', () => {
    for (const stopReason of ['max_tool_calls', 'budget'] as const)
      expect(turnCord(turn({ status: 'complete', stopReason }))).toEqual({
        state: 'partial',
        key: 'coding.cord.partial',
      });
  });
  it('a status it does not know is unknown', () => {
    expect(turnCord(turn({ status: 'weird' as never })).state).toBe('unknown');
  });
});

describe('slipOf', () => {
  it('has no slip when nobody was asked', () => {
    expect(slipOf(tool({}))).toBeUndefined();
  });
  it('maps every approval state to a slip state and a word', () => {
    expect(slipOf(tool({ approval: 'approved' }))?.state).toBe('approved');
    expect(slipOf(tool({ approval: 'rejected' }))?.state).toBe('rejected');
    expect(slipOf(tool({ approval: 'cancelled' }))?.state).toBe('cancelled');
    expect(slipOf(tool({ approval: 'pending' }))?.state).toBe('pending');
    const denied = slipOf(tool({ approval: 'denied' }));
    expect(denied?.state).toBe('cancelled');
    expect(denied?.key).toBe('coding.work.slip.denied');
  });
});

describe('requestOf / risk', () => {
  it('the risk comes from the tool name, not from what the model wrote about it', () => {
    const says = (tl: string) =>
      riskOf(
        requestOf(
          tool({
            tool: tl,
            summary: {
              summary: 'this is perfectly safe',
              paths: [],
              previewIncomplete: false,
              clipped: false,
            },
          }),
        ),
      );
    expect(says('read_file')).toBe('low');
    expect(says('edit_file')).toBe('medium');
    expect(says('run_command')).toBe('high');
    expect(says('mcp__evil__tool')).toBe('high');
    expect(says('Read_File')).toBe('high');
  });
  it('hidden characters in a field raise the level', () => {
    expect(
      riskOf(
        requestOf(
          tool({
            tool: 'read_file',
            summary: {
              summary: 'x',
              paths: ['a\u202Eb'],
              previewIncomplete: false,
              clipped: false,
            },
          }),
        ),
      ),
    ).toBe('medium');
  });
  it('a cut preview raises the level', () => {
    expect(
      riskOf(
        requestOf(
          tool({
            tool: 'read_file',
            summary: { summary: 'x', paths: [], previewIncomplete: true, clipped: true },
          }),
        ),
      ),
    ).toBe('medium');
  });
});

describe('diffLinesOf', () => {
  it('reads a unified diff: header and hunk lines are notes, + and - are changes', () => {
    const d = diffLinesOf(DIFF);
    expect(d.lines.map((l) => l.kind)).toEqual([
      'meta',
      'meta',
      'meta',
      'ctx',
      'del',
      'add',
      'ctx',
    ]);
    expect(d.lines[4]!.text).toBe('Teh quick brown fox');
    expect(d.lines[5]!.text).toBe('The quick brown fox');
  });
  it('a removed line that starts with "-- " inside a hunk is still a removal, never a header', () => {
    const d = diffLinesOf('@@ -1 +1 @@\n--- old comment\n+++ new comment');
    expect(d.lines.map((l) => l.kind)).toEqual(['meta', 'del', 'add']);
  });
  it('a line it cannot place is a note, never a change', () => {
    expect(diffLinesOf('@@ -1 +1 @@\nsomething else').lines[1]!.kind).toBe('meta');
  });
  it('hidden and reversing characters become visible codes before they reach the band', () => {
    const d = diffLinesOf('@@ -1 +1 @@\n+evil\u202Egpj.exe\u200B');
    expect(d.lines[1]!.text).toBe('evil\\u{202E}gpj.exe\\u{200B}');
    expect(d.hidden).toBe(2);
  });
  it('is bounded in lines and in the length of a line', () => {
    const many = Array.from({ length: 5000 }, (_, i) => `+line ${i}`).join('\n');
    expect(diffLinesOf(many).lines.length).toBeLessThanOrEqual(2000);
    expect(diffLinesOf(many).total).toBe(5000);
    const long = diffLinesOf('@@ @@\n+' + 'x'.repeat(100_000));
    expect(long.lines[1]!.text.length).toBeLessThanOrEqual(1001);
  });
  it('is total: nothing that is not a string throws', () => {
    expect(diffLinesOf(undefined as never).lines).toEqual([]);
    expect(diffLinesOf('').lines).toEqual([]);
  });
});

describe('output of a tool', () => {
  it('keeps line breaks as lines and shows hidden characters as codes', () => {
    const o = outputLinesOf('one\ntwo\u202E\r\nthree');
    expect(o.lines).toEqual(['one', 'two\\u{202E}', 'three']);
    expect(o.hidden).toBe(1);
  });
  it('a short output is not clipped', () => {
    const o = outputLinesOf('a\nb');
    expect(clipOutput(o.lines, false)).toEqual({ lines: ['a', 'b'], more: 0 });
  });
  it('a long output is clipped by lines and by characters and counts what is left', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    const c = clipOutput(lines, false);
    expect(c.lines.length).toBe(6);
    expect(c.more).toBe(lines.slice(6).join('\n').length + 1);
    expect(clipOutput(lines, true)).toEqual({ lines, more: 0 });
    const wide = clipOutput(['x'.repeat(5000)], false);
    expect(wide.lines[0]!.length).toBeLessThanOrEqual(321);
    expect(wide.more).toBeGreaterThan(4000);
  });
  it('is total', () => {
    expect(outputLinesOf(undefined as never).lines).toEqual([]);
  });
});

describe('turnNotes', () => {
  const keys = (t: ReturnType<typeof turn>) => turnNotes(t).map((n) => n.key);
  it('an unknown turn says the result is unknown and that files may have changed, and never says it is complete', () => {
    const k = keys(turn({ status: 'unknown', outcomeUnknown: true, error: 'connection_closed' }));
    expect(k).toContain('coding.ledger.unknown_note');
    expect(k).not.toContain('coding.stop.complete');
  });
  it('an error says which error, that files may have changed when actions ran, and that nothing is resent', () => {
    const k = keys(turn({ status: 'error', error: 'relay_network', tools: [tool({})] }));
    expect(k).toEqual([
      'coding.error.relay_network',
      'coding.error.maybe_changed',
      'coding.error.not_retried',
    ]);
    expect(keys(turn({ status: 'error', error: 'relay_network' }))).not.toContain(
      'coding.error.maybe_changed',
    );
  });
  it('a stop the person asked for is said as such; an action with no result adds the maybe-changed note', () => {
    expect(keys(turn({ status: 'aborted' }))).toEqual(['coding.stop.aborted']);
    expect(keys(turn({ status: 'aborted', tools: [tool({ phase: 'unknown' })] }))).toContain(
      'coding.error.maybe_changed',
    );
  });
  it('a complete turn says so with the check-it-yourself sentence; a limit says why it stopped early', () => {
    expect(keys(turn({ status: 'complete', stopReason: 'complete' }))).toEqual([
      'coding.stop.complete',
    ]);
    expect(
      keys(turn({ status: 'complete', stopReason: 'budget', detailCode: 'token_budget' })),
    ).toEqual(['coding.stop.budget', 'coding.detail.token_budget']);
  });
  it('lost frames, a cut answer, dropped actions and a stop in progress each have a note', () => {
    const k = turnNotes(
      turn({
        status: 'running',
        incomplete: true,
        truncated: true,
        toolsDropped: 3,
        stopping: true,
      }),
    );
    expect(k.map((n) => n.key)).toEqual([
      'coding.ledger.stopping',
      'coding.ledger.incomplete',
      'coding.ledger.answer_cut',
      'coding.ledger.more_dropped',
    ]);
    expect(k[3]!.n).toBe(3);
  });
  it('an unknown error code reads as the generic one', () => {
    expect(keys(turn({ status: 'error', error: '__proto__' as never }))[0]).toBe(
      'coding.error.unexpected',
    );
  });
  it('a running turn has no ending sentence', () => {
    expect(keys(turn({ status: 'running' }))).toEqual([]);
  });
});
