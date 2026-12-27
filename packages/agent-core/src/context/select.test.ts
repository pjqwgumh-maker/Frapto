// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { repairHistory } from '../session/history.js';
import type { ChatMessage } from '../types.js';
import { assembleCompacted } from './compact.js';
import { estimateHistoryTokens, estimateMessageTokens } from './meter.js';
import { makeSummaryMessage } from './message.js';
import { isSafeCut, isValidHistory, openCallsBefore, planCut } from './select.js';
import {
  assistant,
  call,
  forSeeds,
  genHistory,
  result,
  shapeProblems,
  user,
  words,
} from './testkit.js';

/**
 *  0 U1   1 A(c1,c2)   2 T c1   3 T c2   4 A   5 U2   6 A(c3)   7 T c3   8 A   9 U3
 */
function fixture(size = 100): ChatMessage[] {
  const c1 = call('c1');
  const c2 = call('c2');
  const c3 = call('c3');
  return [
    user(words(size, 'u1')),
    assistant('', [c1, c2]),
    result(c1, words(size, 'r1')),
    result(c2, words(size, 'r2')),
    assistant(words(size, 'a1')),
    user(words(size, 'u2')),
    assistant('', [c3]),
    result(c3, words(size, 'r3')),
    assistant(words(size, 'a2')),
    user(words(size, 'u3')),
  ];
}

describe('isSafeCut', () => {
  it('is false inside a tool group, at a tool message and with an open call', () => {
    const h = fixture();
    const safe = h.map((_, i) => isSafeCut(h, i));
    expect(safe).toEqual([false, true, false, false, true, true, true, false, true, true]);
    expect(isSafeCut(h, h.length)).toBe(false); // nothing would be kept
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isSafeCut(h, bad)).toBe(false);
    }
    // a call that never got its result stays open until the end, even in front of an assistant message
    const c = call('x');
    const open = [user('q'), assistant('', [c]), assistant('next'), user('q2')];
    expect(isSafeCut(open, 2)).toBe(false);
  });
});

describe('planCut', () => {
  const sizeOf = (h: ChatMessage[], from: number): number => estimateHistoryTokens(h.slice(from));

  it('keeps the newest keepRecentTokens and moves the boundary back to a safe cut', () => {
    const h = fixture();
    // each message is about 104 tokens. 250 -> the three newest (U3, A2, T3 = 312) would fit from index 7,
    // but index 7 is a tool message: the boundary moves back to 6.
    const plan = planCut(h, {
      keepRecentTokens: 250,
      minReplaceTokens: 1,
      currentTurnUserIndex: undefined,
    })!;
    expect(plan).toBeDefined();
    expect(plan.cut).toBe(6);
    expect(plan.pinned).toEqual([]);
    expect(sizeOf(h, plan.cut)).toBeGreaterThanOrEqual(250);
    expect(plan.replacedTokens).toBe(estimateHistoryTokens(h.slice(0, 6)));
    expect(plan.coversThroughTurn).toBe(1); // U1 is covered; the cut is inside U2's turn, which is not
    // a larger keep moves it further back
    const more = planCut(h, {
      keepRecentTokens: 520,
      minReplaceTokens: 1,
      currentTurnUserIndex: undefined,
    })!;
    expect(more.cut).toBe(4);
    // keeping a little less than a message boundary keeps at least what was asked for
    const exact = planCut(h, {
      keepRecentTokens: sizeOf(h, 8),
      minReplaceTokens: 1,
      currentTurnUserIndex: undefined,
    })!;
    expect(exact.cut).toBe(8);
  });

  it('the user message of the current turn is pinned and stays verbatim when the cut is inside the turn', () => {
    const h = fixture();
    // the current turn started at 5; a cut at 8 is inside it (after the tool group of the turn)
    const plan = planCut(h, {
      keepRecentTokens: 150,
      minReplaceTokens: 1,
      currentTurnUserIndex: 5,
    })!;
    expect(plan.cut).toBe(8);
    expect(plan.pinned).toEqual([5]);
    // replaced tokens count what is actually replaced (the pinned message stays)
    expect(plan.replacedTokens).toBe(
      estimateHistoryTokens(h.slice(0, 8)) - estimateMessageTokens(h[5]!),
    );
    // not pinned when the cut is before the turn (it is kept as part of the tail)
    const before = planCut(h, {
      keepRecentTokens: 520,
      minReplaceTokens: 1,
      currentTurnUserIndex: 9,
    })!;
    expect(before.pinned).toEqual([]);
    // a bogus index refuses instead of silently losing the user's request
    for (const bad of [-1, 1.5, 2, 99]) {
      expect(
        planCut(h, { keepRecentTokens: 150, minReplaceTokens: 1, currentTurnUserIndex: bad }),
        String(bad),
      ).toBeUndefined();
    }
  });

  it('a request is never replaced next to the pinned one: a cut on a later user message moves back', () => {
    const h = fixture();
    // the raw position is the message U3 (index 9), but U2 (5) is pinned: a second user message right after it
    // would be a request the model never answered. The cut moves back to the assistant message before U3.
    const plan = planCut(h, {
      keepRecentTokens: sizeOf(h, 9),
      minReplaceTokens: 1,
      currentTurnUserIndex: 5,
    })!;
    expect(plan.cut).toBe(8);
    expect(plan.pinned).toEqual([5]);
    // without a pinned request the same position is a fine cut
    const free = planCut(h, {
      keepRecentTokens: sizeOf(h, 9),
      minReplaceTokens: 1,
      currentTurnUserIndex: undefined,
    })!;
    expect(free.cut).toBe(9);
  });

  it('coversThroughTurn counts only turns that are summarised in full', () => {
    const h = fixture();
    const at = (cut: number, cur?: number): number =>
      planCut(h, {
        keepRecentTokens: sizeOf(h, cut),
        minReplaceTokens: 1,
        currentTurnUserIndex: cur,
      })!.coversThroughTurn;
    // the cut is at the start of a request: the turns in front of it are whole
    expect(at(5)).toBe(1);
    expect(at(9)).toBe(2);
    // the cut is inside a turn: that turn is half summarised, half kept
    expect(at(4)).toBe(0);
    expect(at(6)).toBe(1);
    expect(at(8)).toBe(1);
    // a pinned request is never counted: the current turn is not covered, however far the cut is inside it
    expect(at(8, 5)).toBe(1);
    expect(at(6, 5)).toBe(1);
  });

  it('planCut returns undefined when there is little to replace', () => {
    const h = fixture();
    expect(
      planCut(h, { keepRecentTokens: 1e9, minReplaceTokens: 1, currentTurnUserIndex: undefined }),
    ).toBeUndefined();
    expect(
      planCut(h, { keepRecentTokens: 250, minReplaceTokens: 1e9, currentTurnUserIndex: undefined }),
    ).toBeUndefined();
    expect(
      planCut([], { keepRecentTokens: 1, minReplaceTokens: 1, currentTurnUserIndex: undefined }),
    ).toBeUndefined();
    expect(
      planCut([user('x')], {
        keepRecentTokens: 0,
        minReplaceTokens: 1,
        currentTurnUserIndex: undefined,
      }),
    ).toBeUndefined();
    // everything replaceable is the pinned message itself
    const c = call('c1');
    const one = [user(words(500)), assistant('', [c]), result(c, 'ok')];
    expect(
      planCut(one, { keepRecentTokens: 1, minReplaceTokens: 1, currentTurnUserIndex: 0 }),
    ).toBeUndefined();
    for (const bad of [Number.NaN, -1]) {
      expect(
        planCut(h, { keepRecentTokens: bad, minReplaceTokens: 1, currentTurnUserIndex: undefined }),
      ).toBeUndefined();
    }
  });

  it('never cuts after a call that has no result, even in a history that is not valid', () => {
    const c = call('dangling');
    const h: ChatMessage[] = [
      user(words(200, 'q1')),
      assistant('', [c]),
      assistant(words(200, 'a')),
      user(words(200, 'q2')),
      assistant(words(200, 'b')),
      user(words(200, 'q3')),
    ];
    for (const keep of [1, 100, 300, 600]) {
      const plan = planCut(h, {
        keepRecentTokens: keep,
        minReplaceTokens: 1,
        currentTurnUserIndex: undefined,
      });
      if (plan !== undefined) expect(isSafeCut(h, plan.cut), `keep ${keep}`).toBe(true);
    }
  });

  it('a history that is one huge turn is cut between tool groups', () => {
    const h: ChatMessage[] = [user('do the big job')];
    for (let g = 0; g < 10; g++) {
      const c = call(`g${g}`);
      h.push(assistant('', [c]), result(c, words(1_000, `g${g}`)));
    }
    const plan = planCut(h, {
      keepRecentTokens: 2_500,
      minReplaceTokens: 100,
      currentTurnUserIndex: 0,
    })!;
    expect(plan.pinned).toEqual([0]);
    expect(h[plan.cut]!.role).toBe('assistant');
    expect(isSafeCut(h, plan.cut)).toBe(true);
    expect(sizeOf(h, plan.cut)).toBeGreaterThanOrEqual(2_500);
    // it is the nearest one: moving one group forward would keep less than asked
    expect(sizeOf(h, plan.cut + 2)).toBeLessThan(2_500);
  });
});

describe('isValidHistory', () => {
  it('uses the definition repairHistory repairs to, and accepts a pending user message', () => {
    const h = fixture();
    expect(isValidHistory(h)).toBe(true); // ends on a user message: the loop is about to answer it
    expect(isValidHistory(h.slice(0, 9))).toBe(true);
    expect(isValidHistory(h.slice(2))).toBe(false); // starts with a tool message
    expect(isValidHistory(h.slice(0, 2))).toBe(false); // open call at the end
    expect(isValidHistory([])).toBe(false);
    expect(isValidHistory([user('a'), user('b'), assistant('c')])).toBe(false); // two questions in a row
    expect(isValidHistory([{ role: 'system', content: 's' }, user('a')])).toBe(false);
    const c = call('x');
    expect(isValidHistory([user('a'), assistant('', [c]), result(c), result(c)])).toBe(false);
  });
});

describe('one cut rule', () => {
  it('isSafeCut is openCallsBefore with the two range rules, for every position of 500 generated histories', () => {
    let safe = 0;
    forSeeds(0xc07001, 500, (rng) => {
      const h = genHistory(rng).history;
      const open = openCallsBefore(h);
      expect(open).toHaveLength(h.length);
      for (let i = -1; i <= h.length + 1; i++) {
        const byRule = i > 0 && i < h.length && h[i]!.role !== 'tool' && open[i] === 0;
        expect(isSafeCut(h, i), `position ${i} of ${h.length}`).toBe(byRule);
        if (byRule) safe++;
      }
    });
    expect(safe).toBeGreaterThan(100);
  });
});

describe('property: for every cut point the compacted history is valid', () => {
  const summary: ChatMessage = makeSummaryMessage({
    text: 'S',
    generation: 1,
    coversThroughTurn: 1,
    files: [],
    undoneTurns: [],
  }).message;

  it('agrees with an independent oracle on 2,000 generated histories and every cut position', () => {
    let cuts = 0;
    let unsafe = 0;
    forSeeds(0x5eed01, 2_000, (rng) => {
      const g = genHistory(rng);
      const h = g.history;
      expect(shapeProblems(h, false).filter((p) => !p.startsWith('end:'))).toEqual([]);
      for (let i = 0; i <= h.length + 1; i++) {
        const pinned = g.currentTurnUserIndex < i ? [g.currentTurnUserIndex] : [];
        const naive = [summary, ...pinned.map((p) => h[p]!), ...h.slice(i)];
        const oracleOk = i >= 1 && i < h.length && shapeProblems(naive, true).length === 0;
        const safe = isSafeCut(h, i);
        expect(safe, `isSafeCut(${i}) of ${h.length}`).toBe(oracleOk);
        if (safe) {
          cuts++;
          const out = assembleCompacted(h, { cut: i, pinned }, summary);
          // valid by BOTH definitions
          expect(shapeProblems(out, true)).toEqual([]);
          expect(isValidHistory(out)).toBe(true);
          const repaired = repairHistory(
            out.at(-1)!.role === 'user'
              ? [...out, assistant('[No reply was recorded for this turn.]')]
              : out,
          );
          expect(repaired.warnings).toEqual([]);
          expect(out[0]).toBe(summary);
          expect(out.at(-1)).toBe(h.at(-1));
          pinned.forEach((p, k) => expect(out[1 + k]).toBe(h[p]));
          h.slice(i).forEach((m, k) => expect(out[1 + pinned.length + k]).toBe(m));
        } else {
          unsafe++;
          expect(() => assembleCompacted(h, { cut: i, pinned }, summary)).toThrow(RangeError);
        }
      }
    });
    expect(cuts).toBeGreaterThan(5_000);
    expect(unsafe).toBeGreaterThan(2_000);
  }, 120_000); // fixed work (generated histories), not a speed check: 5 s failed under load

  it('planCut always returns a safe cut that keeps what was asked for, on generated histories', () => {
    let planned = 0;
    forSeeds(0x5eed02, 2_000, (rng) => {
      const g = genHistory(rng, { maxTurns: 8, maxGroups: 5 });
      const h = g.history;
      const total = estimateHistoryTokens(h);
      const keep = rng.int(Math.max(1, total));
      const min = 1 + rng.int(200);
      const plan = planCut(h, {
        keepRecentTokens: keep,
        minReplaceTokens: min,
        currentTurnUserIndex: g.currentTurnUserIndex,
      });
      if (plan === undefined) return;
      planned++;
      expect(isSafeCut(h, plan.cut)).toBe(true);
      expect(estimateHistoryTokens(h.slice(plan.cut))).toBeGreaterThanOrEqual(keep);
      expect(plan.replacedTokens).toBeGreaterThanOrEqual(min);
      // it is the LATEST safe cut that still keeps `keep` tokens (nothing more is replaced than needed)
      for (let j = plan.cut + 1; j < h.length; j++) {
        if (isSafeCut(h, j)) expect(estimateHistoryTokens(h.slice(j))).toBeLessThan(keep);
      }
      expect(plan.pinned).toEqual(
        g.currentTurnUserIndex < plan.cut ? [g.currentTurnUserIndex] : [],
      );
      const out = assembleCompacted(h, plan, summary);
      expect(shapeProblems(out, true)).toEqual([]);
    });
    expect(planned).toBeGreaterThan(500);
  }, 120_000); // fixed work (generated histories), not a speed check: 5 s failed under load
});

describe('assembleCompacted refuses a bad cut with the reason', () => {
  const summary = assistant('summary');
  const c = call('c1');
  const SAFE = /not at a safe position/;
  const SEPARATE = /would separate a tool call from its result/;
  const plan = (cut: number) => ({ cut, pinned: [] as number[] });

  it('a cut outside the history, not a whole number, or at a tool result is "not at a safe position"', () => {
    const h = fixture();
    for (const cut of [0, -1, h.length, h.length + 1, 1.5, Number.NaN, 2, 3, 7]) {
      expect(() => assembleCompacted(h, plan(cut), summary), String(cut)).toThrow(SAFE);
    }
  });

  it('a cut with a call still waiting for its result is "would separate a tool call from its result"', () => {
    // a call that never got its result: the cut is in range and not at a tool message, yet a call is open
    const h = [user('q'), assistant('', [c]), user('q2'), assistant('x'), user('q3')];
    expect(() => assembleCompacted(h, plan(2), summary)).toThrow(SEPARATE);
    expect(() => assembleCompacted(h, plan(3), summary)).toThrow(SEPARATE);
    expect(isSafeCut(h, 2)).toBe(false);
  });

  it('a result with no call before it never makes a cut safe (malformed histories, hand written)', () => {
    const orphan = [user('q'), result(c, 'r'), user('q2'), assistant('x'), user('q3')];
    expect(isSafeCut(orphan, 1)).toBe(false); // the first kept message is a tool result
    expect(isSafeCut(orphan, 2)).toBe(false); // more results than calls before the cut is not "no open call"
    expect(() => assembleCompacted(orphan, plan(1), summary)).toThrow(SAFE);
    expect(() => assembleCompacted(orphan, plan(2), summary)).toThrow(SEPARATE);
  });

  it('the answer of isSafeCut and the assembling agree for every cut of the fixture', () => {
    const h = fixture();
    for (let i = -1; i <= h.length + 1; i++) {
      const ok = isSafeCut(h, i);
      let threw = false;
      try {
        assembleCompacted(h, plan(i), summary);
      } catch {
        threw = true;
      }
      expect(threw, String(i)).toBe(!ok);
    }
  });
});
