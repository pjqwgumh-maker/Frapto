// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { wrapToolResult } from '../loop.js';
import type { ChatMessage } from '../types.js';
import { repairHistory, trimHistory } from './history.js';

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
    expect(trimHistory([], 10)).toEqual({ history: [], dropped: 0 });
  });
});
