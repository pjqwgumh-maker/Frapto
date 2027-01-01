// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { buildContext, MAX_CONTEXT_CHARS, type Exchange } from './context';

const ex = (user: string, answer: string, status: Exchange['status'] = 'complete'): Exchange => ({
  user,
  answer,
  status,
});

describe('buildContext', () => {
  it('sends only complete exchanges', () => {
    const { messages, droppedOlder } = buildContext(
      [
        ex('q1', 'a1'),
        ex('q2', 'a2 partial', 'partial'),
        ex('q3', 'a3 stopped', 'stopped'),
        ex('q4', '', 'unknown'),
        ex('q5', '', 'failed'),
        ex('q6', '', 'pending'),
        ex('q7', 'a7'),
      ],
      'now',
    );
    expect(messages).toEqual([
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'q7' },
      { role: 'assistant', content: 'a7' },
      { role: 'user', content: 'now' },
    ]);
    expect(droppedOlder).toBe(false);
  });

  it('never includes the user line of an exchange whose answer is not complete', () => {
    const secretLine = 'the question whose answer was cut off';
    for (const status of ['partial', 'stopped', 'unknown', 'failed', 'pending'] as const) {
      const { messages } = buildContext([ex(secretLine, 'half an ans', status)], 'next');
      expect(JSON.stringify(messages)).not.toContain(secretLine);
      expect(JSON.stringify(messages)).not.toContain('half an ans');
      expect(messages).toEqual([{ role: 'user', content: 'next' }]);
    }
  });

  it('roles alternate user, assistant, ... and end with the new user line', () => {
    const { messages } = buildContext([ex('a', 'b'), ex('c', 'd'), ex('e', 'f')], 'g');
    expect(messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ]);
  });

  it('with no history the request is the one user line', () => {
    expect(buildContext([], 'hello')).toEqual({
      messages: [{ role: 'user', content: 'hello' }],
      droppedOlder: false,
    });
  });

  it('drops oldest exchanges first above the limit and reports droppedOlder', () => {
    const big = 'x'.repeat(10_000);
    const pairs = [
      ex('OLDEST', big),
      ex('OLDER', big),
      ex('NEWER', big),
      ex('NEWEST', big),
      ex('LAST', big),
    ];
    // Each exchange costs about 10,000 characters: four fit in 48,000 with the next line, five do not.
    const { messages, droppedOlder } = buildContext(pairs, 'next');
    const users = messages.filter((m) => m.role === 'user').map((m) => m.content);
    expect(droppedOlder).toBe(true);
    expect(users).not.toContain('OLDEST');
    expect(users).toContain('LAST');
    expect(users[users.length - 1]).toBe('next');
    const total = messages.reduce((n, m) => n + (m.content?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
    // What is kept is a contiguous run of the newest exchanges, never a gap.
    const kept = users.slice(0, -1);
    expect(kept).toEqual(['OLDER', 'NEWER', 'NEWEST', 'LAST']);
  });

  it('the limit is exact: a history of exactly the limit is kept whole, one more character drops the oldest', () => {
    const next = 'n';
    const room = MAX_CONTEXT_CHARS - next.length;
    // The newest exchange costs 2 ('q' + 'b'); the older one costs U + 1 ('a').
    const exact = [ex('u'.repeat(room - 3), 'a'), ex('q', 'b')];
    const kept = buildContext(exact, next);
    expect(kept.droppedOlder).toBe(false);
    expect(kept.messages).toHaveLength(5);
    const over = [ex('u'.repeat(room - 2), 'a'), ex('q', 'b')];
    const cut = buildContext(over, next);
    expect(cut.droppedOlder).toBe(true);
    expect(cut.messages.map((m) => m.content)).toEqual(['q', 'b', 'n']);
  });

  it('a newer exchange that does not fit stops the walk: an older small one is not kept in its place', () => {
    const { messages, droppedOlder } = buildContext(
      [ex('small-old', 'ok'), ex('y'.repeat(MAX_CONTEXT_CHARS), 'z')],
      'n',
    );
    expect(droppedOlder).toBe(true);
    expect(messages).toEqual([{ role: 'user', content: 'n' }]);
  });

  it('a complete exchange with an empty answer is not sent (an empty assistant turn is rejected by providers)', () => {
    const { messages } = buildContext([ex('q', '   '), ex('q2', 'a2')], 'n');
    expect(messages.map((m) => m.content)).toEqual(['q2', 'a2', 'n']);
  });

  it('the new line is always sent, even when it alone is over the limit', () => {
    const huge = 'h'.repeat(MAX_CONTEXT_CHARS + 5);
    const { messages, droppedOlder } = buildContext([ex('q', 'a')], huge);
    expect(messages).toEqual([{ role: 'user', content: huge }]);
    expect(droppedOlder).toBe(true);
  });

  it('the limit is 48,000 characters', () => {
    expect(MAX_CONTEXT_CHARS).toBe(48_000);
  });

  it('does not change its input', () => {
    const pairs = [ex('q', 'a'), ex('q2', 'a2', 'partial')];
    const copy = structuredClone(pairs);
    buildContext(pairs, 'n');
    expect(pairs).toEqual(copy);
  });
});
