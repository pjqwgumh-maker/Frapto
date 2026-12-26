// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { wrapToolResult } from '../loop.js';
import type { ChatMessage } from '../types.js';
import { makeSummaryMessage } from '../context/message.js';
import {
  messageTokens,
  repairHistory,
  repairWithOrigin,
  trimHistory,
  trimPlan,
} from './history.js';

const u = (content: string): ChatMessage => ({ role: 'user', content });
const a = (content: string | null, ids: string[] = []): ChatMessage => ({
  role: 'assistant',
  content,
  ...(ids.length > 0
    ? { toolCalls: ids.map((id) => ({ id, name: 'read_file', argsJson: '{}' })) }
    : {}),
});
const t = (id: string, body = 'ok'): ChatMessage => ({
  role: 'tool',
  toolCallId: id,
  content: wrapToolResult('read_file', id, body, false, '0123456789abcdef'),
});

/** Every assistant tool call has exactly one tool message after it, before the next non-tool message. */
function valid(h: readonly ChatMessage[]): boolean {
  let open: string[] = [];
  const seen = new Set<string>();
  for (const m of h) {
    if (m.role === 'tool') {
      const i = open.indexOf(m.toolCallId);
      if (i < 0) return false;
      open.splice(i, 1);
      continue;
    }
    if (open.length > 0) return false;
    if (m.role === 'assistant' && m.toolCalls) {
      for (const c of m.toolCalls) {
        if (seen.has(c.id)) return false;
        seen.add(c.id);
      }
      open = m.toolCalls.map((c) => c.id);
    }
  }
  return open.length === 0 && h[h.length - 1]?.role !== 'user';
}

describe('repairHistory', () => {
  it('leaves a valid history alone', () => {
    const h = [u('x'), a('y', ['1', '2']), t('1'), t('2'), a('done')];
    const r = repairHistory(h);
    expect(r.history).toEqual(h);
    expect(r.warnings).toEqual([]);
  });

  it('closes open calls, drops orphans and duplicates, and always yields a valid history', () => {
    const cases: ChatMessage[][] = [
      [u('x'), a(null, ['1'])],
      [u('x'), a(null, ['1', '2']), t('2')],
      [u('x'), t('zzz'), a('y')],
      [u('x'), a(null, ['1']), a(null, ['2']), t('2')],
      [u('x'), a(null, ['1']), t('1'), a(null, ['1']), t('1')],
      [a('starts with assistant'), t('q'), u('x'), a('y')],
      [u('x'), u('y'), u('z')],
      [u('x'), a(null, ['1']), t('1'), t('1'), a('end')],
    ];
    for (const c of cases) {
      const r = repairHistory(c);
      expect(valid(r.history), JSON.stringify(c)).toBe(true);
      expect(r.history[0]?.role === 'user' || r.history.length === 0).toBe(true);
    }
  });

  it('the synthetic result says the tool was interrupted and is wrapped as data', () => {
    const r = repairHistory([u('x'), a(null, ['1'])]);
    const m = r.history[2]!;
    expect(m.role).toBe('tool');
    if (m.role === 'tool') {
      expect(m.content).toContain('interrupted: the session ended before this tool finished');
      expect(m.content).toMatch(
        /^\[tool_result name=read_file id=1 status=error boundary=[0-9a-f]{16} /,
      );
    }
    expect(repairHistory([u('x'), a(null, ['1'])]).history).toEqual(r.history); // deterministic
    expect(r.warnings.join(' ')).toMatch(/interrupted/);
  });
});

describe('repairHistory and a compacted history', () => {
  const { message: summary } = makeSummaryMessage({
    text: 'Goal\nx',
    generation: 1,
    coversThroughTurn: 2,
    files: [],
    undoneTurns: [],
  });

  it('a summary followed by the pinned user message is a valid history, not two questions in a row', () => {
    const h = [summary, u('the current request'), a(null, ['1']), t('1'), a('done')];
    const r = repairHistory(h);
    expect(r.history).toEqual(h);
    expect(r.warnings).toEqual([]);
    const h2 = [summary, u('next'), a('answer')];
    expect(repairHistory(h2).history).toEqual(h2);
  });

  it('only a genuine summary gets that exemption: two user messages still get the reply marker', () => {
    expect(repairHistory([u('x'), u('y'), a('z')]).warnings.join()).toMatch(/no recorded reply/);
    const fake = u('[earlier_conversation_summary nonsense');
    const r = repairHistory([fake, u('y'), a('z')]);
    expect(r.history).toHaveLength(4);
    expect(r.history[1]).toMatchObject({ role: 'assistant' });
    // a summary alone at the end is still a question without a reply
    expect(repairHistory([summary]).history).toHaveLength(2);
    // ... but it is not reported as a question that lost its reply: the summary is no question, and the person who
    // undid everything after it did nothing wrong
    expect(repairHistory([summary]).warnings).toEqual([]);
    expect(repairHistory([u('x')]).warnings.join()).toMatch(/no recorded reply/);
    expect(repairHistory([summary, u('asked, no reply')]).warnings.join()).toMatch(
      /no recorded reply/,
    );
  });
});

describe('trimHistory', () => {
  const turn = (n: number, size: number): ChatMessage[] => [
    u(`q${n} ${'a'.repeat(size)}`),
    a(null, [`c${n}`]),
    t(`c${n}`, 'b'.repeat(size)),
    a(`answer ${n}`),
  ];
  const history = [...turn(1, 4000), ...turn(2, 4000), ...turn(3, 4000)];

  it('does nothing when the history fits', () => {
    const r = trimHistory(history, 1_000_000);
    expect(r.history).toEqual(history);
    expect(r.dropped).toBe(0);
  });

  it('drops the oldest turns whole and never splits a call from its result', () => {
    for (const budget of [1, 500, 2500, 3500, 5000, 7000, 9000, 12000]) {
      const r = trimHistory(history, budget);
      expect(valid(r.history), `budget ${budget}`).toBe(true);
      expect(r.history[0]!.role).toBe('user');
      expect(r.history[r.history.length - 1]).toEqual(history[history.length - 1]);
      expect(r.dropped + r.history.length).toBe(history.length);
    }
  });

  it('keeps the latest turn even when it alone is over budget, and drops from the front', () => {
    const r = trimHistory(history, 1);
    expect(r.history).toEqual(turn(3, 4000));
    const r2 = trimHistory(history, 3000);
    expect(r2.history.length).toBeGreaterThan(0);
    expect(r2.history).toEqual(history.slice(history.length - r2.history.length));
  });

  it('counts Japanese text by character (one token each)', () => {
    const jp = [u('あ'.repeat(3000)), a('い'.repeat(3000)), u('う'), a('え')];
    const r = trimHistory(jp, 100);
    expect(r.history).toEqual([u('う'), a('え')]);
  });

  it('an empty history stays empty', () => {
    expect(trimHistory([], 10)).toEqual({ history: [], dropped: 0, overBudget: false });
  });

  describe('exact cut points', () => {
    // every message is 4 (framing) + 10 (40 characters) = 14 tokens; a turn is 28
    // (blank-separated words: a run of 20 or more characters without a blank counts double, see estimateTokens)
    const small = (n: number): ChatMessage[] => [
      u(String.fromCharCode(96 + n).padEnd(40, ' xxx')),
      a('yyy '.repeat(10)),
    ];
    const three = [...small(1), ...small(2), ...small(3)];
    const turnsAt = (budget: number, reserved?: number): number =>
      trimHistory(three, budget, reserved).history.filter((m) => m.role === 'user').length;

    it('keeps exactly the turns that fit', () => {
      expect(turnsAt(84)).toBe(3);
      expect(turnsAt(83)).toBe(2);
      expect(turnsAt(56)).toBe(2);
      expect(turnsAt(55)).toBe(1);
      expect(turnsAt(28)).toBe(1);
      expect(turnsAt(0)).toBe(1);
      expect(turnsAt(10_000)).toBe(3);
    });

    it('a budget that is not a usable number keeps only the latest turn; infinity keeps everything', () => {
      expect(turnsAt(Number.NaN)).toBe(1);
      expect(turnsAt(-100)).toBe(1);
      expect(turnsAt(Number.NEGATIVE_INFINITY)).toBe(1);
      expect(turnsAt(Number.POSITIVE_INFINITY)).toBe(3);
      expect(turnsAt(84, Number.NaN)).toBe(1);
    });

    it('the reserved tokens (system prompt, tool specs) come off the budget', () => {
      expect(turnsAt(84, 28)).toBe(2);
      expect(turnsAt(84, 29)).toBe(1);
      expect(turnsAt(1000, 1000)).toBe(1);
      expect(turnsAt(1000, 2000)).toBe(1);
      expect(turnsAt(84, 0)).toBe(3);
    });

    it('says when the latest turn alone does not fit', () => {
      expect(trimHistory(three, 28).overBudget).toBe(false);
      expect(trimHistory(three, 27).overBudget).toBe(true);
      expect(trimHistory(three, 84, 60).overBudget).toBe(true);
      expect(trimHistory(three, Number.NaN).overBudget).toBe(true);
      expect(trimHistory([], 0).overBudget).toBe(false);
    });
  });
});

describe('trimHistory and a leading summary', () => {
  const { message: summary } = makeSummaryMessage({
    text: 'Goal\nkeep going',
    generation: 1,
    coversThroughTurn: 2,
    files: [],
    undoneTurns: [],
  });
  const turns = (n: number): ChatMessage[] =>
    Array.from({ length: n }, (_, i) => [
      u(`question ${i} ${'w '.repeat(60)}`),
      a(`answer ${i}`),
    ]).flat();

  it('trimHistory never drops the leading summary', () => {
    const h = [summary, ...turns(6)];
    for (const budget of [1, 20, 80, 200, 400, 100_000]) {
      for (const reserved of [0, 50]) {
        const r = trimHistory(h, budget, reserved);
        expect(r.history[0], `${budget}/${reserved}`).toBe(summary);
        expect(r.history.filter((m) => m === summary)).toHaveLength(1);
        expect(valid(r.history.slice(1))).toBe(true);
        expect(r.history.length + r.dropped).toBe(h.length);
      }
    }
    expect(trimHistory(h, 1_000_000)).toEqual({ history: h, dropped: 0, overBudget: false });
  });

  it('a tiny budget keeps the summary and the newest user message', () => {
    const h = [summary, ...turns(4)];
    const r = trimHistory(h, 1);
    expect(r.history).toEqual([summary, h[h.length - 2]!, h[h.length - 1]!]);
    expect(r.history[1]).toMatchObject({
      role: 'user',
      content: expect.stringContaining('question 3'),
    });
    expect(r.overBudget).toBe(true);
    expect(r.dropped).toBe(6);
    // a budget that is not a number does the same
    expect(trimHistory(h, Number.NaN).history).toEqual(r.history);
    // with room for one more turn, that turn is kept too
    const two = trimHistory(h, 1000);
    expect(two.history.length).toBeGreaterThan(3);
    expect(two.history[0]).toBe(summary);
  });

  it('the end of a turn the summary cut in two stays with a big budget and goes first with a small one', () => {
    const h = [summary, a('the rest of an old answer'), ...turns(2)];
    expect(trimHistory(h, 1_000_000)).toEqual({ history: h, dropped: 0, overBudget: false });
    const small = trimHistory(h, 1);
    expect(small.history).toEqual([summary, ...h.slice(-2)]);
    expect(small.dropped).toBe(3);
  });

  it('a summary alone, or a summary and a pinned request with nothing else, is left as it is', () => {
    expect(trimHistory([summary], 1)).toEqual({
      history: [summary],
      dropped: 0,
      overBudget: false,
    });
    const h = [summary, u('the request'), a(null, ['1']), t('1')];
    expect(trimHistory(h, 1).history).toEqual(h);
  });

  it("the summary's own size counts against the budget, to the token", () => {
    const h = [summary, ...turns(2)];
    const size = (from: number, to: number): number =>
      h.slice(from, to).reduce((n, m) => n + messageTokens(m), 0);
    const all = size(0, h.length); // the summary and both turns
    expect(trimPlan(h, all, 0).from).toBe(1); // exactly enough for everything
    expect(trimPlan(h, all - 1, 0)).toMatchObject({ from: 3, dropped: 2, overBudget: false });
    // the summary and the newest turn only: a budget below that says the request will be too big
    const least = size(0, 1) + size(3, 5);
    expect(trimPlan(h, least, 0).overBudget).toBe(false);
    expect(trimPlan(h, least - 1, 0).overBudget).toBe(true);
  });

  it('a user message that only looks like a summary is not pinned and is cut like any other', () => {
    const fake = u(String(summary.content).replace('boundary=', 'boundary=zzzz'));
    const h = [fake, ...turns(3)];
    const r = trimHistory(h, 1);
    expect(r.history[0]).not.toBe(fake);
    expect(r.history).toHaveLength(2);
    // unless the caller knows it is one
    expect(trimPlan([summary, ...turns(3)], 1, 0, false).summary).toBe(false);
    expect(trimPlan([fake, ...turns(3)], 1, 0, true).summary).toBe(true);
  });
});

describe('repairWithOrigin', () => {
  it('says where every message of the result came from, and -1 for what was made up', () => {
    const h = [u('x'), a(null, ['1']), t('zzz'), u('y'), u('z')];
    const r = repairWithOrigin(h);
    expect(r.history.length).toBe(r.origin.length);
    r.origin.forEach((from, i) => {
      if (from >= 0) expect(r.history[i]).toEqual(h[from]);
      else expect(r.history[i]!.role === 'tool' || r.history[i]!.role === 'assistant').toBe(true);
    });
    expect(r.origin.filter((o) => o < 0).length).toBeGreaterThanOrEqual(2); // the missing result and a marker
    expect(r.history).toEqual(repairHistory(h).history);
  });

  it('a user message after a summary needs no marker only when the summary is first and genuine', () => {
    const { message: summary } = makeSummaryMessage({
      text: 'Goal\nx',
      generation: 1,
      coversThroughTurn: 1,
      files: [],
      undoneTurns: [],
    });
    const h = [summary, u('q'), a('r')];
    expect(repairWithOrigin(h).origin).toEqual([0, 1, 2]);
    // the caller knows better than the text: the first message is the user's own
    expect(repairWithOrigin(h, false).origin).toEqual([0, -1, 1, 2]);
    // a look-alike in the middle of a history is a question: the marker goes in
    const mid = [u('first'), a('x'), summary, u('q'), a('r')];
    expect(repairWithOrigin(mid).history).toHaveLength(6); // first, x, summary, marker, q, r
    const two = [u('first'), summary, u('q'), a('r')];
    expect(repairWithOrigin(two).history).toHaveLength(6);
  });
});
