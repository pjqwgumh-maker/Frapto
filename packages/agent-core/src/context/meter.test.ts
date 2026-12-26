// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../loop.js';
import type { ChatMessage } from '../types.js';
import { ContextMeter, estimateHistoryTokens, estimateMessageTokens } from './meter.js';
import { assistant, call, result, user, words } from './testkit.js';

const history = (): ChatMessage[] => {
  const c = call('c1', 'read_file', { path: 'a.ts' });
  return [
    user(words(100, 'u1')),
    assistant('', [c]),
    result(c, words(300, 'r1')),
    assistant(words(50, 'a1')),
    user(words(200, 'u2')),
    assistant(words(80, 'a2')),
  ];
};

describe('estimateMessageTokens', () => {
  it('counts framing, content and tool calls', () => {
    const c = call('c1', 'read_file', { path: 'a.ts' });
    expect(estimateMessageTokens(user('abcdefgh'))).toBe(4 + estimateTokens('abcdefgh'));
    expect(estimateMessageTokens(assistant(null, [c]))).toBe(
      4 + estimateTokens('read_file') + estimateTokens(c.argsJson) + 4,
    );
    expect(estimateHistoryTokens([user('abcd'), assistant('efgh')])).toBe(
      estimateMessageTokens(user('abcd')) + estimateMessageTokens(assistant('efgh')),
    );
  });
});

describe('ContextMeter', () => {
  it('uses the last observed prompt size plus an estimate of what was added since', () => {
    const h = history();
    const m = new ContextMeter();
    m.observe(5_000, 4, false); // the request carried the first four messages
    const added = estimateHistoryTokens(h.slice(4));
    expect(m.estimateNext(h, 9_999)).toBe(5_000 + added); // the reserve is already inside the observed size
    expect(m.basis()).toBe('observed');
  });

  it('falls back to a full estimate before any observation', () => {
    const h = history();
    const m = new ContextMeter();
    expect(m.basis()).toBe('none');
    expect(m.estimateNext(h, 700)).toBe(700 + estimateHistoryTokens(h));
    expect(m.estimateNext([], 0)).toBe(0);
  });

  it('an estimated observation is flagged and never trusted over a real one', () => {
    const h = history();
    const m = new ContextMeter();
    m.observe(900, 4, true);
    expect(m.basis()).toBe('estimated');
    expect(m.estimateNext(h, 0)).toBe(900 + estimateHistoryTokens(h.slice(4)));
    m.observe(5_000, 4, false); // a real one replaces the estimate
    expect(m.basis()).toBe('observed');
    m.observe(100, 6, true); // a later estimate does not replace the real one
    expect(m.basis()).toBe('observed');
    expect(m.estimateNext(h, 0)).toBe(5_000 + estimateHistoryTokens(h.slice(4)));
    m.observe(6_000, 6, false); // the next real one does
    expect(m.estimateNext(h, 0)).toBe(6_000);
  });

  it('ignores an observation that does not describe a prefix of this history', () => {
    const h = history();
    const m = new ContextMeter();
    m.observe(5_000, 50, false); // longer than the history: it was made for another one
    expect(m.estimateNext(h, 10)).toBe(10 + estimateHistoryTokens(h));
    for (const bad of [Number.NaN, -5, Number.POSITIVE_INFINITY]) {
      const n = new ContextMeter();
      n.observe(bad, 2, false);
      expect(n.basis()).toBe('none');
    }
    const k = new ContextMeter();
    k.observe(100, -1, false);
    k.observe(100, 1.5, false);
    expect(k.basis()).toBe('none');
  });

  it('reset forgets the observation (the history was replaced)', () => {
    const h = history();
    const m = new ContextMeter();
    m.observe(5_000, 4, false);
    m.reset();
    expect(m.basis()).toBe('none');
    expect(m.estimateNext(h, 0)).toBe(estimateHistoryTokens(h));
  });
});
