// SPDX-License-Identifier: Apache-2.0
//
// The outbox: the one queue between the sessions and the peer. It numbers the notifications of each session, joins
// message.delta pieces that nobody has received yet (and nothing else), and is bounded: a client that stops reading
// is cut off, it never makes the server grow.
import { FrameWriter, MAX_DELTA_CHUNK_BYTES, RpcPeer } from '@frapto/app-server-protocol';
import { describe, expect, it } from 'vitest';
import { Outbox } from './outbox.ts';
import { sid } from './testkit.ts';

interface Sent {
  method: string;
  params: Record<string, unknown>;
}

function rig(o: { maxQueueBytes?: number; maxDeltaBytes?: number } = {}) {
  const sent: Sent[] = [];
  const state = { blocked: false, overflow: 0 };
  const outbox = new Outbox({
    peer: {
      notify: (method, params) => {
        sent.push({ method, params: params as Record<string, unknown> });
      },
    },
    maxQueueBytes: o.maxQueueBytes ?? 1_000_000,
    maxDeltaBytes: o.maxDeltaBytes ?? 64,
    onOverflow: () => {
      state.overflow++;
    },
    writable: () => !state.blocked,
  });
  return { outbox, sent, state };
}
const A = sid(1);
const B = sid(2);
const delta = (text: string, turn = 1) => ({ turn, text });

describe('seq', () => {
  it('rises by exactly one per session, starting at 1, independently for each session', () => {
    const { outbox, sent } = rig();
    outbox.push(A, 'turn.started', { turn: 1 });
    outbox.push(B, 'turn.started', { turn: 1 });
    outbox.push(A, 'message.completed', { turn: 1, text: 'x' });
    outbox.push(B, 'message.completed', { turn: 1, text: 'y' });
    outbox.push(A, 'turn.completed', { turn: 1 });
    const seqs = (id: string) =>
      sent.filter((s) => s.params['sessionId'] === id).map((s) => s.params['seq']);
    expect(seqs(A)).toEqual([1, 2, 3]);
    expect(seqs(B)).toEqual([1, 2]);
    expect(sent[0]!.params['sessionId']).toBe(A);
  });

  it('a pushed value cannot overwrite sessionId or seq', () => {
    const { outbox, sent } = rig();
    outbox.push(A, 'turn.started', { turn: 1, sessionId: B, seq: 99 });
    expect(sent[0]!.params).toMatchObject({ sessionId: A, seq: 1 });
  });
});

describe('mcp.status does not use a number of the stream', () => {
  it('an old client ignores a name it does not know, so a number it used would be a gap: it takes none', () => {
    const { outbox, sent } = rig();
    outbox.push(A, 'mcp.status', { servers: [] });
    outbox.push(A, 'turn.started', { turn: 1 });
    outbox.push(A, 'mcp.status', { servers: [] });
    outbox.push(A, 'message.completed', { turn: 1, text: 'x' });
    outbox.push(A, 'mcp.status', { servers: [] });
    outbox.push(A, 'turn.completed', { turn: 1 });
    expect(sent.map((s) => [s.method, s.params['seq']])).toEqual([
      ['mcp.status', 1],
      ['turn.started', 1],
      ['mcp.status', 1],
      ['message.completed', 2],
      ['mcp.status', 2],
      ['turn.completed', 3],
    ]);
  });
});

describe('coalescing', () => {
  it('deltas that nobody has received yet are joined, and seq counts the joined one once', () => {
    const { outbox, sent, state } = rig();
    state.blocked = true;
    for (const t of ['a', 'b', 'c']) outbox.push(A, 'message.delta', delta(t));
    outbox.push(A, 'message.completed', { turn: 1, text: 'abc' });
    state.blocked = false;
    outbox.flush();
    expect(sent.map((s) => [s.method, s.params['seq'], s.params['text']])).toEqual([
      ['message.delta', 1, 'abc'],
      ['message.completed', 2, 'abc'],
    ]);
  });

  it('nothing but message.delta is ever joined or dropped', () => {
    const { outbox, sent, state } = rig();
    state.blocked = true;
    for (let i = 0; i < 50; i++) {
      outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: `c${i}` });
      outbox.push(A, 'tool.completed', { turn: 1, toolCallId: `c${i}` });
      outbox.push(A, 'turn.retrying', { turn: 1, reason: 'same' });
      outbox.push(A, 'turn.retrying', { turn: 1, reason: 'same' });
    }
    state.blocked = false;
    outbox.flush();
    expect(sent).toHaveLength(200);
    expect(sent.map((s) => s.params['seq'])).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
  });

  it('a delta of another turn, or after another notification, starts a new notification', () => {
    const { outbox, sent, state } = rig();
    state.blocked = true;
    outbox.push(A, 'message.delta', delta('a', 1));
    outbox.push(A, 'message.delta', delta('b', 2));
    outbox.push(A, 'tool.proposed', { turn: 2, toolCallId: 'c' });
    outbox.push(A, 'message.delta', delta('c', 2));
    state.blocked = false;
    outbox.flush();
    expect(sent.map((s) => s.params['text'] ?? s.method)).toEqual(['a', 'b', 'tool.proposed', 'c']);
  });

  it('pieces of two sessions are joined per session and each keeps its own order', () => {
    const { outbox, sent, state } = rig();
    state.blocked = true;
    outbox.push(A, 'message.delta', delta('a1'));
    outbox.push(B, 'message.delta', delta('b1'));
    outbox.push(A, 'message.delta', delta('a2'));
    outbox.push(B, 'message.delta', delta('b2'));
    state.blocked = false;
    outbox.flush();
    expect(sent.map((s) => [s.params['sessionId'] === A ? 'A' : 'B', s.params['text']])).toEqual([
      ['A', 'a1a2'],
      ['B', 'b1b2'],
    ]);
  });

  it('a delta over the coalescing bound starts a new notification; the bound is in UTF-8 bytes and never splits a character', () => {
    const { outbox, sent, state } = rig({ maxDeltaBytes: 10 });
    state.blocked = true;
    outbox.push(A, 'message.delta', delta('abcdef'));
    outbox.push(A, 'message.delta', delta('ghijkl'));
    outbox.push(A, 'message.delta', delta('あいうえお')); // 15 bytes: three characters fit in 10 bytes
    outbox.push(A, 'message.delta', delta('😀😀😀')); // 4 bytes each
    state.blocked = false;
    outbox.flush();
    const texts = sent.map((s) => s.params['text'] as string);
    for (const t of texts) {
      expect(Buffer.byteLength(t), t).toBeLessThanOrEqual(10);
      expect(
        (t as unknown as { isWellFormed(): boolean }).isWellFormed(),
        'no lone surrogate',
      ).toBe(true);
      expect(t.length).toBeGreaterThan(0);
    }
    expect(texts.join('')).toBe('abcdefghijklあいうえお😀😀😀');
    expect(texts[0]).toBe('abcdefghij');
  });

  it('the delta bound can never exceed what the protocol allows', () => {
    expect(
      () =>
        new Outbox({
          peer: { notify: () => undefined },
          maxQueueBytes: 100,
          maxDeltaBytes: MAX_DELTA_CHUNK_BYTES + 1,
          onOverflow: () => undefined,
        }),
    ).toThrow(RangeError);
  });

  it('100000 deltas and other notifications: order and seq have no gap, the deltas add up to the original', () => {
    const { outbox, sent, state } = rig({ maxQueueBytes: 50_000_000, maxDeltaBytes: 1024 });
    state.blocked = true;
    let original = '';
    let marks = 0;
    for (let i = 0; i < 100_000; i++) {
      const piece = `${i % 10}`;
      original += piece;
      outbox.push(A, 'message.delta', delta(piece));
      if (i % 5000 === 0) {
        outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: `m${marks++}` });
        original += `<${marks - 1}>`;
      }
    }
    state.blocked = false;
    outbox.flush();
    let rebuilt = '';
    for (const s of sent) {
      if (s.method === 'message.delta') rebuilt += s.params['text'];
      else rebuilt += `<${String(s.params['toolCallId']).slice(1)}>`;
    }
    expect(rebuilt).toBe(original);
    expect(sent.length).toBeLessThan(400);
    expect(sent.map((s) => s.params['seq'])).toEqual(sent.map((_, i) => i + 1));
  });
});

describe('the bound', () => {
  it('past maxQueueBytes the overflow callback runs once, nothing more is queued or sent, and the queue never passes the bound', () => {
    const { outbox, sent, state } = rig({ maxQueueBytes: 2000 });
    state.blocked = true;
    let peak = 0;
    for (let i = 0; i < 200; i++) {
      outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: `c${i}` });
      peak = Math.max(peak, outbox.stats.queuedBytes);
    }
    expect(state.overflow).toBe(1);
    expect(peak).toBeLessThanOrEqual(2000);
    expect(outbox.stats.queuedBytes).toBe(0);
    state.blocked = false;
    outbox.flush();
    outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: 'late' });
    expect(sent).toHaveLength(0);
    expect(state.overflow).toBe(1);
  });

  it('a slow client that catches up loses nothing', () => {
    const { outbox, sent, state } = rig({ maxQueueBytes: 100_000 });
    state.blocked = true;
    for (let i = 0; i < 100; i++) outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: `c${i}` });
    expect(sent).toHaveLength(0);
    expect(outbox.stats.queuedBytes).toBeGreaterThan(0);
    state.blocked = false;
    outbox.flush();
    expect(sent.map((s) => s.params['toolCallId'])).toEqual(
      Array.from({ length: 100 }, (_, i) => `c${i}`),
    );
    expect(outbox.stats.queuedBytes).toBe(0);
    expect(state.overflow).toBe(0);
  });

  it('a sink that fills up in the middle of a flush stops the flush there and resumes in order', () => {
    const sent: string[] = [];
    let room = 3;
    const outbox = new Outbox({
      peer: { notify: (_m, p) => void sent.push((p as { toolCallId: string }).toolCallId) },
      maxQueueBytes: 1_000_000,
      maxDeltaBytes: 64,
      onOverflow: () => undefined,
      writable: () => room-- > 0,
    });
    for (let i = 0; i < 10; i++) outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: `c${i}` });
    expect(sent).toEqual(['c0', 'c1', 'c2']);
    room = 100;
    outbox.flush();
    expect(sent).toEqual(Array.from({ length: 10 }, (_, i) => `c${i}`));
  });

  it('a client that does not read, behind a real FrameWriter and peer, is cut off by the queue bound (fake slow reader)', () => {
    let drain: (() => void) | undefined;
    const writes: Uint8Array[] = [];
    const writer = new FrameWriter({
      sink: {
        write: (c) => {
          writes.push(c);
          return false; // full from the first byte on, and it never drains
        },
        onDrain: (cb) => {
          drain = cb;
        },
      },
      maxLineBytes: 1_000_000,
      maxQueueBytes: 8_000_000,
      onOverflow: () => undefined,
      onError: () => undefined,
    });
    const peer = new RpcPeer({
      role: 'server',
      write: (m, o) => writer.send(m, o),
      onRequest: () => Promise.resolve({}),
      onNotification: () => undefined,
      limits: { maxInflight: 4, maxPendingOutbound: 4, maxConsecutiveErrors: 10 },
      onFatal: () => undefined,
    });
    let overflow = 0;
    const outbox = new Outbox({
      peer,
      maxQueueBytes: 20_000,
      maxDeltaBytes: 100,
      onOverflow: () => void overflow++,
      writable: () => writer.queuedBytes < 1000 && writes.length < 2,
    });
    for (let i = 0; i < 1000 && overflow === 0; i++) {
      outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: `c${i}` });
    }
    expect(overflow).toBe(1);
    expect(writer.queuedBytes).toBeLessThan(2000);
    expect(outbox.stats.queuedBytes).toBe(0);
    void drain;
  });
});

describe('closing', () => {
  it('after a session is closed, nothing of it is queued or sent; other sessions go on', () => {
    const { outbox, sent, state } = rig();
    state.blocked = true;
    outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: 'before' });
    outbox.push(A, 'session.closed', { reason: 'closed' });
    outbox.closeSession(A);
    outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: 'after' });
    outbox.push(B, 'tool.proposed', { turn: 1, toolCallId: 'other' });
    state.blocked = false;
    outbox.flush();
    expect(sent.map((s) => s.params['toolCallId'] ?? s.method)).toEqual([
      'before',
      'session.closed',
      'other',
    ]);
  });

  it('dispose drops what is queued and refuses more', () => {
    const { outbox, sent, state } = rig();
    state.blocked = true;
    outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: 'x' });
    outbox.dispose();
    state.blocked = false;
    outbox.flush();
    outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: 'y' });
    expect(sent).toHaveLength(0);
    expect(outbox.stats.queuedBytes).toBe(0);
  });
});

describe('drained', () => {
  it('resolves when everything pushed before the call has been handed to the peer, not when later items have', async () => {
    const { outbox, state } = rig();
    state.blocked = true;
    outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: 'x' });
    let done = false;
    void outbox.drained().then(() => {
      done = true;
    });
    outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: 'y' });
    await Promise.resolve();
    expect(done).toBe(false);
    state.blocked = false;
    outbox.flush();
    await Promise.resolve();
    expect(done).toBe(true);
  });

  it('resolves at once when nothing waits, and when the outbox is cut off', async () => {
    const { outbox, state } = rig({ maxQueueBytes: 100 });
    await outbox.drained();
    state.blocked = true;
    const pending = outbox.drained();
    outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: 'x' });
    const late = outbox.drained();
    for (let i = 0; i < 5; i++) outbox.push(A, 'tool.proposed', { turn: 1, toolCallId: `c${i}` });
    await Promise.all([pending, late]);
  });
});

describe('what it checks in development', () => {
  it('a notification the check refuses is counted and not sent', () => {
    const sent: string[] = [];
    const outbox = new Outbox({
      peer: { notify: (m) => void sent.push(m) },
      maxQueueBytes: 10_000,
      maxDeltaBytes: 64,
      onOverflow: () => undefined,
      check: (m) => (m === 'turn.started' ? 'bad' : undefined),
    });
    outbox.push(A, 'turn.started', { turn: 1 });
    outbox.push(A, 'turn.retrying', { turn: 1, reason: 'r' });
    expect(sent).toEqual(['turn.retrying']);
    expect(outbox.stats.invalid).toBe(1);
  });
});

// ------------------------------------------------------------------------------------- review fixes (round 1)

describe('a session that is closed and opened again with the same id (close, then resume)', () => {
  it('is heard again from seq 1, while the closed one stayed silent; other sessions are not touched', () => {
    const { outbox, sent } = rig();
    outbox.push(A, 'turn.started', { turn: 1 });
    outbox.push(B, 'turn.started', { turn: 1 });
    outbox.push(A, 'session.closed', { reason: 'closed' });
    outbox.closeSession(A);
    outbox.push(A, 'turn.retrying', { turn: 1, reason: 'late' });
    expect(sent.map((s) => `${s.params['sessionId'] === A ? 'A' : 'B'}:${s.method}`)).toEqual([
      'A:turn.started',
      'B:turn.started',
      'A:session.closed',
    ]);
    outbox.openSession(A);
    outbox.push(A, 'turn.started', { turn: 1 });
    outbox.push(A, 'message.delta', delta('hi'));
    outbox.push(B, 'turn.completed', { turn: 1 });
    const mine = sent.filter((s) => s.params['sessionId'] === A).slice(2);
    expect(mine.map((s) => [s.method, s.params['seq']])).toEqual([
      ['turn.started', 1],
      ['message.delta', 2],
    ]);
    // B went on counting
    expect(sent.at(-1)!.params).toMatchObject({ sessionId: B, seq: 2 });
  });

  it('opening a session that was never closed changes nothing (no reset of its seq, its queued deltas stay joinable)', () => {
    const { outbox, sent, state } = rig();
    state.blocked = true;
    outbox.push(A, 'message.delta', delta('a'));
    outbox.openSession(A);
    outbox.push(A, 'message.delta', delta('b'));
    state.blocked = false;
    outbox.flush();
    expect(sent.map((s) => [s.params['seq'], s.params['text']])).toEqual([[1, 'ab']]);
    outbox.openSession(A);
    outbox.push(A, 'turn.completed', { turn: 1 });
    expect(sent.at(-1)!.params['seq']).toBe(2);
  });

  it('the memory of closed sessions is bounded, and opening a forgotten one is harmless', () => {
    const { outbox, sent } = rig();
    for (let i = 0; i < 5000; i++) outbox.closeSession(sid(10 + i));
    outbox.openSession(sid(10));
    outbox.push(sid(10), 'turn.started', { turn: 1 });
    expect(sent).toHaveLength(1);
  });
});

describe('what joining must never do (mutants of the first review)', () => {
  it('a delta that arrives after the one before it was SENT is a new notification, never added to the sent one', () => {
    const { outbox, sent, state } = rig();
    state.blocked = true;
    outbox.push(A, 'message.delta', delta('a'));
    state.blocked = false;
    outbox.flush();
    outbox.push(A, 'message.delta', delta('b'));
    expect(sent.map((s) => [s.params['seq'], s.params['text']])).toEqual([
      [1, 'a'],
      [2, 'b'],
    ]);
    expect(outbox.stats.queuedBytes).toBe(0);
    expect(outbox.stats.queuedItems).toBe(0);
  });

  it('the bound holds for a delta that is JOINED into one that waits: the piece that alone passes it overflows', () => {
    // one delta costs its text plus the fixed overhead (96); the room above it is 5 bytes
    const { outbox, state } = rig({ maxQueueBytes: 10 + 96 + 5 });
    state.blocked = true;
    outbox.push(A, 'message.delta', delta('x'.repeat(10)));
    expect(state.overflow).toBe(0);
    outbox.push(A, 'message.delta', delta('y'.repeat(10)));
    expect(state.overflow).toBe(1);
    expect(outbox.stats.overflowed).toBe(true);
    expect(outbox.stats.queuedBytes).toBe(0);
  });

  it('a joined piece that fits the bound exactly does not overflow', () => {
    const { outbox, state } = rig({ maxQueueBytes: 10 + 96 + 10 });
    state.blocked = true;
    outbox.push(A, 'message.delta', delta('x'.repeat(10)));
    outbox.push(A, 'message.delta', delta('y'.repeat(10)));
    expect(state.overflow).toBe(0);
    expect(outbox.stats.queuedBytes).toBe(116);
  });
});

describe('what it does with a notification the check refuses', () => {
  it('tells the owner (onInvalid) with the method only, once per refused notification, and keeps seq without a gap', () => {
    const sent: { m: string; seq: unknown }[] = [];
    const seen: string[] = [];
    const outbox = new Outbox({
      peer: { notify: (m, p) => void sent.push({ m, seq: (p as { seq: unknown }).seq }) },
      maxQueueBytes: 10_000,
      maxDeltaBytes: 64,
      onOverflow: () => undefined,
      check: (m) => (m === 'turn.started' ? 'bad' : undefined),
      onInvalid: (m) => void seen.push(m),
    });
    outbox.push(A, 'turn.retrying', { turn: 1, reason: 'a' });
    outbox.push(A, 'turn.started', { turn: 1 });
    outbox.push(A, 'turn.started', { turn: 2 });
    outbox.push(A, 'turn.retrying', { turn: 1, reason: 'b' });
    expect(seen).toEqual(['turn.started', 'turn.started']);
    expect(sent).toEqual([
      { m: 'turn.retrying', seq: 1 },
      { m: 'turn.retrying', seq: 2 },
    ]);
    expect(outbox.stats.invalid).toBe(2);
  });

  it('an onInvalid that throws changes nothing', () => {
    const outbox = new Outbox({
      peer: { notify: () => undefined },
      maxQueueBytes: 10_000,
      maxDeltaBytes: 64,
      onOverflow: () => undefined,
      check: () => 'bad',
      onInvalid: () => {
        throw new Error('x');
      },
    });
    expect(() => outbox.push(A, 'turn.started', { turn: 1 })).not.toThrow();
    expect(outbox.stats.invalid).toBe(1);
  });
});
