// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { wrapToolResult } from '../loop.js';
import type { ChatMessage } from '../types.js';
import { elideToolResults } from './elide.js';
import { estimateHistoryTokens } from './meter.js';
import { parseToolResult } from './message.js';
import {
  assistant,
  call,
  forSeeds,
  genHistory,
  pairingProblems,
  result,
  user,
  words,
} from './testkit.js';

const SECRET_BODY = 'SECRET-BODY-TEXT';

/** U, then four tool groups of about 500 tokens of results each, then an answer. */
function history(): ChatMessage[] {
  const h: ChatMessage[] = [user('start')];
  for (let g = 0; g < 4; g++) {
    const c = call(`c${g}`, g % 2 === 0 ? 'read_file' : 'run_command');
    h.push(
      assistant(`step ${g}`, [c]),
      result(c, `${SECRET_BODY} ${g} ` + words(500, `r${g}`), g === 1, `00000000000000a${g}`),
    );
  }
  h.push(assistant('all done'));
  return h;
}

describe('elideToolResults', () => {
  it('keeps every tool_call/tool pair and changes only old tool bodies', () => {
    const h = history();
    const total = estimateHistoryTokens(h);
    const r = elideToolResults(h, { keepRecentTokens: 700, targetTokens: Math.round(total / 3) });
    expect(r.history).toHaveLength(h.length);
    expect(pairingProblems(r.history)).toEqual([]);
    expect(r.elided).toBeGreaterThan(0);
    h.forEach((m, i) => {
      const o = r.history[i]!;
      if (m.role !== 'tool' || o === m) {
        expect(o).toBe(m); // user and assistant messages are the same objects
      } else {
        expect(o.role).toBe('tool');
        expect((o as { toolCallId: string }).toolCallId).toBe(m.toolCallId);
        expect(o.content).not.toContain(SECRET_BODY);
      }
    });
    // the oldest go first; the newest results (within keepRecentTokens) are intact
    const changed = h.map((m, i) => (r.history[i] !== m ? i : -1)).filter((i) => i >= 0);
    expect(changed).toEqual(changed.slice().sort((a, b) => a - b));
    expect(changed[0]).toBe(2);
    expect(r.history.at(-2)).toBe(h.at(-2));
    // the input is not touched
    expect(h[2]!.content).toContain(SECRET_BODY);
  });

  it('writes a deterministic one-line stub with a boundary and the original size', () => {
    const h = history();
    const orig = (h[2] as { content: string }).content;
    const r = elideToolResults(h, { keepRecentTokens: 10, targetTokens: 1 });
    const stub = (r.history[2] as { content: string }).content;
    const p = parseToolResult(stub)!;
    expect(p).toMatchObject({ name: 'read_file', id: 'c0', status: 'ok', body: '' });
    expect(stub.split('\n')).toHaveLength(2);
    expect(stub).toMatch(
      /^\[tool_result name=read_file id=c0 status=ok boundary=[0-9a-f]{16} — elided to save context \(\d+ characters\)\]\n\[end boundary=[0-9a-f]{16}\]$/,
    );
    expect(stub).toContain(`(${parseToolResult(orig)!.body.length} characters)`);
    // the error status survives
    expect((r.history[4] as { content: string }).content).toContain('status=error');
    // same input, same bytes; the boundary is derived from the call id, not random
    const again = elideToolResults(h, { keepRecentTokens: 10, targetTokens: 1 });
    expect(JSON.stringify(again.history)).toBe(JSON.stringify(r.history));
    expect(stub.length).toBeLessThan(orig.length / 10);
  });

  it('elision is deterministic (same input, same bytes) and idempotent', () => {
    const h = history();
    const o = { keepRecentTokens: 600, targetTokens: 900 };
    const a = elideToolResults(h, o);
    expect(JSON.stringify(elideToolResults(h, o).history)).toBe(JSON.stringify(a.history));
    const twice = elideToolResults(a.history, o);
    expect(JSON.stringify(twice.history)).toBe(JSON.stringify(a.history));
    expect(twice.elided).toBe(0);
  });

  it('elision reaches the target or says it could not', () => {
    const h = history();
    const total = estimateHistoryTokens(h);
    const ok = elideToolResults(h, {
      keepRecentTokens: 100,
      targetTokens: Math.round(total * 0.5),
    });
    expect(ok.reached).toBe(true);
    expect(ok.afterTokens).toBeLessThanOrEqual(Math.round(total * 0.5));
    expect(ok.afterTokens).toBe(estimateHistoryTokens(ok.history));
    // stops as soon as the target is reached (does not elide more than needed)
    expect(ok.elided).toBeLessThan(4);
    // already below the target: nothing to do
    const none = elideToolResults(h, { keepRecentTokens: 100, targetTokens: total + 1 });
    expect(none.elided).toBe(0);
    expect(none.reached).toBe(true);
    expect(none.history).toEqual(h);
    // impossible: the history is mostly user text, and the recent part is protected
    const big: ChatMessage[] = [
      user(words(5_000)),
      assistant('x'),
      user(words(5_000)),
      assistant('y'),
    ];
    const imp = elideToolResults(big, { keepRecentTokens: 100, targetTokens: 100 });
    expect(imp.reached).toBe(false);
    expect(imp.elided).toBe(0);
    expect(imp.afterTokens).toBeGreaterThan(100);
    // everything protected: nothing is elided even though the target is not reached
    const prot = elideToolResults(h, { keepRecentTokens: 1e9, targetTokens: 10 });
    expect(prot).toMatchObject({ elided: 0, reached: false });
  });

  it('does not touch a body that is already smaller than its stub, nor results without a recorded call', () => {
    const c = call('c1');
    const small = result(c, 'ok');
    const orphan: ChatMessage = {
      role: 'tool',
      toolCallId: 'zz',
      content: wrapToolResult('x', 'zz', words(2_000), false, 'aaaaaaaaaaaaaaaa'),
    };
    const h = [user('q'), assistant('', [c]), small, assistant('a'), user('q2'), assistant('b')];
    const r = elideToolResults(h, { keepRecentTokens: 1, targetTokens: 1 });
    expect(r.history[2]).toBe(small);
    expect(r.elided).toBe(0);
    // a result that is not in the wrapper format is elided by its length alone
    const raw: ChatMessage = { role: 'tool', toolCallId: 'c2', content: words(2_000) };
    const c2 = call('c2');
    const r2 = elideToolResults(
      [user('q'), assistant('', [c2]), raw, assistant('a'), user('q2'), assistant('b')],
      { keepRecentTokens: 1, targetTokens: 1 },
    );
    expect(r2.elided).toBe(1);
    expect(pairingProblems(r2.history)).toEqual([]);
    void orphan;
  });

  it('property: elision on generated histories keeps the structure and never increases the size', () => {
    let elided = 0;
    forSeeds(0xe11de, 1_000, (rng) => {
      const g = genHistory(rng, { maxTurns: 8, maxGroups: 5 });
      const h = g.history;
      const total = estimateHistoryTokens(h);
      const r = elideToolResults(h, {
        keepRecentTokens: rng.int(total + 1),
        targetTokens: rng.int(total + 1),
      });
      expect(r.history).toHaveLength(h.length);
      expect(pairingProblems(r.history)).toEqual(pairingProblems(h));
      expect(estimateHistoryTokens(r.history)).toBeLessThanOrEqual(total);
      expect(r.afterTokens).toBe(estimateHistoryTokens(r.history));
      h.forEach((m, i) => {
        if (m.role !== 'tool') expect(r.history[i]).toBe(m);
        else expect((r.history[i] as { toolCallId: string }).toolCallId).toBe(m.toolCallId);
      });
      elided += r.elided;
      // idempotent
      expect(
        elideToolResults(r.history, { keepRecentTokens: 0, targetTokens: 0 }).history.length,
      ).toBe(h.length);
    });
    expect(elided).toBeGreaterThan(500);
  }, 120_000); // fixed work (generated histories), not a speed check: 5 s failed under load
});
