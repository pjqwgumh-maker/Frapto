// SPDX-License-Identifier: Apache-2.0
//
// The state machine of one session and the transcript a resumed session shows.
import { RPC_ERRORS } from '@frapto/app-server-protocol';
import { createRedactor, makeSummaryMessage, wrapToolResult } from '@frapto/agent-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@frapto/relay-client';
import { fakeRuntime, sid } from './testkit.ts';
import { SessionHandle, buildTranscript, type SessionState } from './session.ts';

// The permission engine needs a workspace root that exists; make our own, never rely on a leftover.
const ROOT = mkdtempSync(join(tmpdir(), 'frapto-session-test-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const handle = () => {
  const rt = fakeRuntime({ id: sid(1), root: ROOT });
  return { h: new SessionHandle(sid(1), rt), rt };
};

describe('SessionHandle', () => {
  it('starts idle with seq 0, and seq rises by exactly one', () => {
    const { h } = handle();
    expect(h.state).toBe<SessionState>('idle');
    expect(h.seq).toBe(0);
    expect([h.nextSeq(), h.nextSeq(), h.nextSeq()]).toEqual([1, 2, 3]);
    expect(h.seq).toBe(3);
  });

  it('one thing at a time: a turn, a compaction and an undo exclude each other', () => {
    for (const first of ['turn', 'compacting', 'undoing'] as const) {
      for (const second of ['turn', 'compacting', 'undoing'] as const) {
        const { h } = handle();
        h.begin(first);
        expect(h.state).toBe(first);
        expect(() => h.begin(second), `${first} then ${second}`).toThrow(
          expect.objectContaining({ code: RPC_ERRORS.turnInProgress }),
        );
        // the refused request changed nothing
        expect(h.state).toBe(first);
        h.end();
        expect(h.state).toBe('idle');
        h.begin(second);
        expect(h.state).toBe(second);
      }
    }
  });

  it('end() only leaves a working state: it does not reopen a closed session', () => {
    const { h } = handle();
    h.end();
    expect(h.state).toBe('idle');
    h.begin('turn');
    h.close();
    h.end();
    expect(h.state).toBe('closed');
    expect(() => h.begin('turn')).toThrow(
      expect.objectContaining({ code: RPC_ERRORS.sessionClosed }),
    );
  });

  it('close() disposes the runtime exactly once, whatever state it was in', () => {
    for (const state of ['idle', 'turn', 'compacting', 'undoing'] as const) {
      const { h, rt } = handle();
      if (state !== 'idle') h.begin(state);
      h.close();
      h.close();
      expect(rt.disposeCount, state).toBe(1);
      expect(h.state).toBe('closed');
      expect(h.closed).toBe(true);
    }
  });

  it('a runtime that throws on dispose still ends closed, and nothing is thrown', () => {
    const rt = fakeRuntime({ id: sid(2), root: ROOT, disposeThrows: true });
    const h = new SessionHandle(sid(2), rt);
    expect(() => h.close()).not.toThrow();
    expect(h.state).toBe('closed');
    expect(rt.disposeCount).toBe(1);
  });

  it('closing says so before it is done: a request in between is refused as closed', () => {
    const rt = fakeRuntime({ id: sid(3), root: ROOT });
    const h = new SessionHandle(sid(3), rt);
    let seen: SessionState | undefined;
    (rt as { dispose: () => void }).dispose = () => {
      seen = h.state;
    };
    h.close();
    expect(seen).toBe('closing');
  });
});

describe('buildTranscript', () => {
  const user = (t: string) => ({ role: 'user' as const, content: t });
  const assistant = (t: string | null) => ({ role: 'assistant' as const, content: t });

  it('without a trace the turns are counted from the user messages and end at the last turn', () => {
    const rt = fakeRuntime({
      id: sid(1),
      root: ROOT,
      history: [user('a'), assistant('b'), user('c'), assistant('d')],
      turn: 7,
    });
    const items = buildTranscript(rt);
    expect(items.map((i) => [i.kind, (i as { turn: number }).turn])).toEqual([
      ['user', 6],
      ['assistant', 6],
      ['user', 7],
      ['assistant', 7],
    ]);
  });

  it('takes the newest items when there are more than the protocol allows', () => {
    const history = Array.from({ length: 400 }, (_, i) =>
      i % 2 === 0 ? user(`u${i}`) : assistant(`a${i}`),
    );
    const rt = fakeRuntime({ id: sid(1), root: ROOT, history, turn: 200 });
    const items = buildTranscript(rt);
    expect(items).toHaveLength(100);
    expect(items.at(-1)).toMatchObject({ kind: 'assistant', text: 'a399' });
    expect(items[0]).toMatchObject({ text: 'u300' });
  });

  it('cuts a text by characters (code points), after it was made safe, never in the middle of a pair', () => {
    const rt = fakeRuntime({
      id: sid(1),
      root: ROOT,
      history: [user('😀'.repeat(5000)), assistant('x')],
      turn: 1,
    });
    const first = buildTranscript(rt)[0] as { text: string };
    expect([...first.text]).toHaveLength(4000);
    expect(first.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it('never has a turn below 1 even when the history is longer than the turn counter says', () => {
    const rt = fakeRuntime({
      id: sid(1),
      root: ROOT,
      history: [user('a'), assistant('b'), user('c'), assistant('d'), user('e')],
      turn: 1,
    });
    for (const i of buildTranscript(rt))
      expect((i as { turn?: number }).turn ?? 1).toBeGreaterThanOrEqual(1);
  });
});

describe('buildTranscript: made safe first, cut after, and the limits are exact', () => {
  const TOKEN = 'frl_registered-token-0123456789abcdef';
  const redact = createRedactor([TOKEN]);
  const rtOf = (history: ChatMessage[]) =>
    fakeRuntime({ id: sid(1), root: ROOT, history, turn: 1, redact });
  const toolMsg = (body: string): ChatMessage => ({
    role: 'tool',
    toolCallId: 'call_1',
    content: wrapToolResult('read_file', 'call_1', body, false, '0123456789abcdef'),
  });
  const summaryMsg = (text: string): ChatMessage =>
    makeSummaryMessage({ text, generation: 1, coversThroughTurn: 1, files: [], undoneTurns: [] })
      .message;
  const noSplit = (text: string): void => {
    expect(text).not.toContain('frl_');
    expect(text).not.toContain('registered');
  };

  it('a secret that starts just before the cut is not left half-written (assistant)', () => {
    const rt = rtOf([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'x'.repeat(3995) + TOKEN },
    ]);
    const items = buildTranscript(rt);
    noSplit((items[1] as { text: string }).text);
  });

  it('a secret that starts just before the cut is not left half-written (tool body)', () => {
    const rt = rtOf([{ role: 'user', content: 'hi' }, toolMsg('y'.repeat(195) + TOKEN)]);
    const item = buildTranscript(rt).find((i) => i.kind === 'tool') as { text: string };
    expect(item).toBeDefined();
    noSplit(item.text);
  });

  it('a secret that starts just before the cut is not left half-written (summary)', () => {
    const rt = rtOf([summaryMsg('z'.repeat(995) + TOKEN), { role: 'user', content: 'hi' }]);
    const item = buildTranscript(rt).find((i) => i.kind === 'summary') as { text: string };
    expect(item).toBeDefined();
    noSplit(item.text);
  });

  it('the limits are exactly 1000 characters for a summary and 200 for a tool body', () => {
    const rt = rtOf([
      summaryMsg('s'.repeat(1500)),
      { role: 'user', content: 'hi' },
      toolMsg('t'.repeat(500)),
    ]);
    const items = buildTranscript(rt);
    const sum = items.find((i) => i.kind === 'summary') as { text: string };
    const tool = items.find((i) => i.kind === 'tool') as { text: string };
    expect([...sum.text]).toHaveLength(1000);
    expect([...tool.text]).toHaveLength(200);
  });
});
