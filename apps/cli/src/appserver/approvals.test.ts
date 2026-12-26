// SPDX-License-Identifier: Apache-2.0
//
// The approval bridge: the loop asks, a person (the client) answers, and everything else is a "no". It is tested with
// the REAL peer (so the request ids, the timeouts, the late and repeated answers are the peer's own) and a clock that
// moves only when told.
import { ApprovalUnavailableError } from '@frapto/agent-core';
import {
  MAX_ACTION_COMMAND_CHARS,
  MAX_ACTION_PATHS,
  MAX_ACTION_PATH_CHARS,
  MAX_ACTION_SUMMARY_CHARS,
  MAX_REASON_CHARS,
  RpcPeer,
  SERVER_REQUESTS,
  validate,
} from '@frapto/app-server-protocol';
import { describe, expect, it } from 'vitest';
import { ApprovalBridge, makeApprovalIdGenerator, type ApprovalAudit } from './approvals.ts';
import { Outbox } from './outbox.ts';
import { FakeClock, settle, sid } from './testkit.ts';

type Req = Parameters<ApprovalBridge['request']>[0];
const req = (over: Partial<Req> = {}): Req => ({
  id: 'call_1',
  tool: 'write_file',
  summary: { summary: 'write a.txt', paths: ['a.txt'], command: 'x', diff: '+a' },
  reason: 'writes a file',
  canRemember: true,
  hazards: 2,
  nonAscii: 1,
  ...over,
});

function rig(
  o: {
    timeoutMs?: number;
    session?: string;
    peer?: RpcPeer;
    turn?: () => number;
    /** The outbox holds notifications back while this says false. */
    writable?: () => boolean;
    newApprovalId?: () => string;
  } = {},
) {
  const clock = new FakeClock();
  const out: Record<string, unknown>[] = [];
  const peer =
    o.peer ??
    new RpcPeer({
      role: 'server',
      write: (m) => {
        out.push(m as Record<string, unknown>);
        return 'written';
      },
      onRequest: () => Promise.resolve({}),
      onNotification: () => undefined,
      limits: { maxInflight: 8, maxPendingOutbound: 8, maxConsecutiveErrors: 50 },
      onFatal: () => undefined,
      clock,
    });
  const outbox = new Outbox({
    peer,
    maxQueueBytes: 1_000_000,
    maxDeltaBytes: 100,
    onOverflow: () => undefined,
    ...(o.writable !== undefined ? { writable: o.writable } : {}),
  });
  const audits: ApprovalAudit[] = [];
  const disconnected: number[] = [];
  let n = 0;
  const bridge = new ApprovalBridge({
    peer,
    outbox,
    sessionId: o.session ?? sid(1),
    timeoutMs: o.timeoutMs ?? 600_000,
    clock,
    newApprovalId: o.newApprovalId ?? (() => `ap_${++n}`),
    audit: (e) => void audits.push(e),
    currentTurn: o.turn ?? (() => 4),
    onDisconnected: () => void disconnected.push(1),
  });
  const requests = () => out.filter((m) => m['method'] === 'approval.request');
  const notes = (method: string) => out.filter((m) => m['method'] === method);
  const answer = (id: unknown, result: unknown) =>
    peer.receive({ kind: 'line', text: JSON.stringify({ jsonrpc: '2.0', id, result }) });
  const lastRpcId = () => requests().at(-1)!['id'];
  return {
    clock,
    out,
    peer,
    outbox,
    bridge,
    audits,
    disconnected,
    requests,
    notes,
    answer,
    lastRpcId,
  };
}

describe('the question the client is asked', () => {
  it('carries the whole action as the TUI shows it, the ids, the turn and the time it has', async () => {
    const r = rig({ session: sid(7) });
    const p = r.bridge.request(req(), new AbortController().signal);
    await settle(2);
    expect(r.requests()).toHaveLength(1);
    const params = r.requests()[0]!['params'] as Record<string, unknown>;
    expect(params).toEqual({
      sessionId: sid(7),
      approvalId: 'ap_1',
      toolCallId: 'call_1',
      turn: 4,
      tool: 'write_file',
      summary: { summary: 'write a.txt', paths: ['a.txt'], command: 'x', diff: '+a' },
      reason: 'writes a file',
      canRemember: true,
      hazards: 2,
      nonAscii: 1,
      timeoutMs: 600_000,
    });
    expect(validate(SERVER_REQUESTS['approval.request'].params, params).ok).toBe(true);
    r.answer(r.lastRpcId(), { decision: 'approve' });
    await expect(p).resolves.toBe('approve');
  });

  it('a summary that says the preview is incomplete says so to the client', async () => {
    const r = rig();
    const p = r.bridge.request(
      req({ summary: { summary: 's', paths: [], previewIncomplete: true } }),
      new AbortController().signal,
    );
    await settle(2);
    expect((r.requests()[0]!['params'] as { summary: object }).summary).toMatchObject({
      previewIncomplete: true,
    });
    r.answer(r.lastRpcId(), { decision: 'reject' });
    await p;
  });

  it('is asked after everything told before it: tool.proposed first, then the question', async () => {
    const r = rig();
    // the peer is "full": the notification waits in the outbox
    let room = false;
    const blocked = new Outbox({
      peer: { notify: (m, p) => r.peer.notify(m, p) },
      maxQueueBytes: 100_000,
      maxDeltaBytes: 100,
      onOverflow: () => undefined,
      writable: () => room,
    });
    const bridge = new ApprovalBridge({
      peer: r.peer,
      outbox: blocked,
      sessionId: sid(1),
      timeoutMs: 1000,
      clock: r.clock,
      newApprovalId: () => 'ap_9',
      audit: () => undefined,
      currentTurn: () => 1,
    });
    blocked.push(sid(1), 'tool.proposed', { turn: 1, toolCallId: 'call_1' });
    const p = bridge.request(req(), new AbortController().signal);
    await settle(2);
    expect(r.requests()).toHaveLength(0);
    room = true;
    blocked.flush();
    await settle(2);
    const order = r.out.map((m) => m['method']);
    expect(order).toEqual(['tool.proposed', 'approval.request']);
    r.answer(r.lastRpcId(), { decision: 'reject' });
    await p;
  });
});

describe('the answer', () => {
  it('approve runs the tool, reject does not, and both are written to the audit log', async () => {
    const r = rig();
    const a = r.bridge.request(req(), new AbortController().signal);
    await settle(2);
    r.answer(r.lastRpcId(), { decision: 'approve' });
    expect(await a).toBe('approve');
    const b = r.bridge.request(req({ id: 'call_2' }), new AbortController().signal);
    await settle(2);
    r.answer(r.lastRpcId(), { decision: 'reject' });
    expect(await b).toBe('reject');
    expect(r.audits.map((e) => [e.toolCallId, e.decision, e.cause])).toEqual([
      ['call_1', 'approve', 'person'],
      ['call_2', 'reject', 'person'],
    ]);
  });

  it('an approval that is not answered in time is rejected, and the client is told', async () => {
    const r = rig({ timeoutMs: 600_000 });
    const p = r.bridge.request(req(), new AbortController().signal);
    await settle(2);
    r.clock.advance(599_999);
    await settle(2);
    expect(r.notes('approval.cancelled')).toHaveLength(0);
    r.clock.advance(1);
    expect(await p).toBe('reject');
    await settle(2);
    expect(r.notes('approval.cancelled')[0]!['params']).toMatchObject({
      approvalId: 'ap_1',
      reason: 'timeout',
    });
    expect(r.audits.at(-1)).toMatchObject({ decision: 'reject', cause: 'timeout' });
  });

  it('a late answer after the timeout changes nothing', async () => {
    const r = rig({ timeoutMs: 1000 });
    const p = r.bridge.request(req(), new AbortController().signal);
    await settle(2);
    const id = r.lastRpcId();
    r.clock.advance(1000);
    expect(await p).toBe('reject');
    const dropped = r.peer.stats.droppedResponses;
    r.answer(id, { decision: 'approve' });
    expect(r.peer.stats.droppedResponses).toBe(dropped + 1);
    expect(r.audits).toHaveLength(1);
    expect(r.bridge.pendingCount).toBe(0);
  });

  it('the second answer to the same approval is ignored', async () => {
    const r = rig();
    const p = r.bridge.request(req(), new AbortController().signal);
    await settle(2);
    const id = r.lastRpcId();
    r.answer(id, { decision: 'reject' });
    r.answer(id, { decision: 'approve' });
    r.answer(id, { decision: 'approve_always' });
    expect(await p).toBe('reject');
    expect(r.audits).toHaveLength(1);
  });

  it('a malformed answer (wrong shape, wrong word, extra words) is a rejection', async () => {
    const bad: unknown[] = [
      {},
      { decision: 'yes' },
      { decision: 'APPROVE' },
      { decision: 'approve ' },
      { decision: 'auto' },
      { decision: ['approve'] },
      { decision: null },
      { decision: 'approve', remember: true },
      { decision: 'approve', mode: 'full-auto' },
      'approve',
      true,
      1,
      null,
      ['approve'],
      { approve: true },
    ];
    for (const result of bad) {
      const r = rig();
      const p = r.bridge.request(req(), new AbortController().signal);
      await settle(2);
      r.answer(r.lastRpcId(), result);
      expect(await p, JSON.stringify(result)).toBe('reject');
      expect(r.audits.at(-1)).toMatchObject({ decision: 'reject', cause: 'invalid_answer' });
    }
  });

  it('an error reply from the client is a rejection', async () => {
    const r = rig();
    const p = r.bridge.request(req(), new AbortController().signal);
    await settle(2);
    r.peer.receive({
      kind: 'line',
      text: JSON.stringify({
        jsonrpc: '2.0',
        id: r.lastRpcId(),
        error: { code: -32000, message: 'no' },
      }),
    });
    expect(await p).toBe('reject');
    expect(r.audits.at(-1)).toMatchObject({ decision: 'reject', cause: 'client_error' });
  });

  it('approve_always on a request that cannot be remembered is a plain approve', async () => {
    const r = rig();
    const p = r.bridge.request(req({ canRemember: false }), new AbortController().signal);
    await settle(2);
    r.answer(r.lastRpcId(), { decision: 'approve_always' });
    expect(await p).toBe('approve');
    expect(r.audits.at(-1)).toMatchObject({ decision: 'approve' });
    const q = r.bridge.request(
      req({ id: 'call_2', canRemember: true }),
      new AbortController().signal,
    );
    await settle(2);
    r.answer(r.lastRpcId(), { decision: 'approve_always' });
    expect(await q).toBe('approve_always');
  });
});

describe('forged and stale answers', () => {
  it('an answer under any other id changes nothing', async () => {
    const r = rig();
    const p = r.bridge.request(req(), new AbortController().signal);
    await settle(2);
    const real = String(r.lastRpcId());
    const forged: unknown[] = [
      'ap_1',
      'approval',
      'ap_2',
      1,
      0,
      null,
      's:0000000000000000:1',
      `${real}x`,
      real.toUpperCase(),
    ];
    for (const id of forged) r.answer(id, { decision: 'approve' });
    await settle(2);
    expect(r.bridge.pendingCount).toBe(1);
    expect(r.audits).toHaveLength(0);
    r.answer(real, { decision: 'reject' });
    expect(await p).toBe('reject');
  });

  it("the answer to one session's approval cannot answer another session's", async () => {
    const a = rig({ session: sid(1) });
    const shared = a.peer;
    const outbox = new Outbox({
      peer: shared,
      maxQueueBytes: 100_000,
      maxDeltaBytes: 100,
      onOverflow: () => undefined,
    });
    const second = new ApprovalBridge({
      peer: shared,
      outbox,
      sessionId: sid(2),
      timeoutMs: 600_000,
      clock: a.clock,
      newApprovalId: () => 'bp_1',
      audit: () => undefined,
      currentTurn: () => 1,
    });
    const pa = a.bridge.request(req({ id: 'ca' }), new AbortController().signal);
    const pb = second.request(req({ id: 'cb' }), new AbortController().signal);
    await settle(2);
    const [ra, rb] = a.requests().map((m) => m['id']);
    expect(ra).not.toBe(rb);
    a.answer(rb, { decision: 'approve' });
    await settle(2);
    expect(a.bridge.pendingCount).toBe(1);
    expect(second.pendingCount).toBe(0);
    a.answer(ra, { decision: 'reject' });
    expect(await pa).toBe('reject');
    expect(await pb).toBe('approve');
  });

  it("the client's answer after the turn was aborted does not approve the next tool", async () => {
    const r = rig();
    const turn1 = new AbortController();
    const first = r.bridge.request(req({ id: 'call_1' }), turn1.signal);
    await settle(2);
    const stale = r.lastRpcId();
    turn1.abort();
    expect(await first).toBe('reject');
    const second = r.bridge.request(req({ id: 'call_2' }), new AbortController().signal);
    await settle(2);
    const fresh = r.lastRpcId();
    expect(fresh).not.toBe(stale);
    r.answer(stale, { decision: 'approve' }); // late, for the old tool
    await settle(2);
    expect(r.bridge.pendingCount).toBe(1);
    r.answer(fresh, { decision: 'reject' });
    expect(await second).toBe('reject');
  });

  it('approval ids are unique across sessions and not guessable', () => {
    const gen = makeApprovalIdGenerator();
    const other = makeApprovalIdGenerator();
    const ids = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      ids.add(gen());
      ids.add(other());
    }
    expect(ids.size).toBe(4000);
    for (const id of ids) expect(id).toMatch(/^ap_[0-9a-f]{16}_[0-9]+$/);
    // the random part is not a function of the counter
    const randoms = [...ids].map((id) => id.split('_')[1]);
    expect(new Set(randoms).size).toBeGreaterThan(3990);
  });
});

describe('everything else is a rejection, and the client is told', () => {
  it.each(['session_closed', 'shutdown', 'disconnected', 'interrupt', 'timeout'] as const)(
    'rejectAll(%s) rejects every pending approval and says why',
    async (reason) => {
      const r = rig();
      const a = r.bridge.request(req({ id: 'c1' }), new AbortController().signal);
      const b = r.bridge.request(req({ id: 'c2' }), new AbortController().signal);
      await settle(2);
      r.bridge.rejectAll(reason);
      expect(await Promise.all([a, b])).toEqual(['reject', 'reject']);
      await settle(2);
      expect(
        r.notes('approval.cancelled').map((m) => (m['params'] as { reason: string }).reason),
      ).toEqual([reason, reason]);
      expect(r.bridge.pendingCount).toBe(0);
    },
  );

  it("an interrupt (the turn's signal) rejects the pending approval and tells the client", async () => {
    const r = rig();
    const ac = new AbortController();
    const p = r.bridge.request(req(), ac.signal);
    await settle(2);
    ac.abort();
    expect(await p).toBe('reject');
    await settle(2);
    expect(r.notes('approval.cancelled')[0]!['params']).toMatchObject({
      approvalId: 'ap_1',
      reason: 'interrupt',
    });
  });

  it('after the session was closed no approval is ever asked: it is a rejection without a question', async () => {
    const r = rig();
    r.bridge.rejectAll('session_closed');
    expect(await r.bridge.request(req(), new AbortController().signal)).toBe('reject');
    expect(r.requests()).toHaveLength(0);
    // an interrupt is not the end of the session: the next turn can ask again
    const r2 = rig();
    r2.bridge.rejectAll('interrupt');
    const p = r2.bridge.request(req(), new AbortController().signal);
    await settle(2);
    expect(r2.requests()).toHaveLength(1);
    r2.answer(r2.lastRpcId(), { decision: 'approve' });
    expect(await p).toBe('approve');
  });

  it('a signal that is aborted already asks nothing', async () => {
    const r = rig();
    const ac = new AbortController();
    ac.abort();
    expect(await r.bridge.request(req(), ac.signal)).toBe('reject');
    expect(r.requests()).toHaveLength(0);
    expect(r.notes('approval.cancelled')).toHaveLength(0);
  });

  it('EOF with a pending approval rejects it (disconnected), the tool is not run, and the turn is told to stop', async () => {
    const r = rig();
    const p = r.bridge.request(req(), new AbortController().signal);
    await settle(2);
    r.peer.close('eof');
    expect(await p).toBe('reject');
    expect(r.disconnected).toHaveLength(1);
    expect(r.audits.at(-1)).toMatchObject({ decision: 'reject', cause: 'disconnected' });
    // and nothing can be asked on a closed connection
    expect(await r.bridge.request(req({ id: 'c2' }), new AbortController().signal)).toBe('reject');
  });

  it('more questions than the peer allows at once: the extra ones are not asked, and are not a "no" from the person', async () => {
    const r = rig();
    const asked = Array.from({ length: 12 }, (_, i) =>
      r.bridge.request(req({ id: `c${i}` }), new AbortController().signal),
    );
    const settled = Promise.allSettled(asked);
    await settle(3);
    expect(r.requests().length).toBeLessThanOrEqual(8);
    for (const m of r.requests()) r.answer(m['id'], { decision: 'approve' });
    const decided = await settled;
    expect(
      decided.filter((d) => d.status === 'fulfilled' && d.value === 'approve').length,
    ).toBeLessThanOrEqual(8);
    const refused = decided.filter((d) => d.status === 'rejected');
    expect(refused.length).toBeGreaterThanOrEqual(4);
    for (const d of refused) {
      expect((d as PromiseRejectedResult).reason).toBeInstanceOf(ApprovalUnavailableError);
    }
    expect(r.audits.filter((a) => a.cause === 'overloaded').length).toBe(refused.length);
  });

  it('an audit callback that throws does not change the answer', async () => {
    const r = rig();
    const bridge = new ApprovalBridge({
      peer: r.peer,
      outbox: r.outbox,
      sessionId: sid(1),
      timeoutMs: 1000,
      clock: r.clock,
      newApprovalId: () => 'ap_z',
      audit: () => {
        throw new Error('disk full');
      },
      currentTurn: () => 1,
    });
    const p = bridge.request(req(), new AbortController().signal);
    await settle(2);
    r.answer(r.lastRpcId(), { decision: 'reject' });
    expect(await p).toBe('reject');
  });
});

// ------------------------------------------------------------------------------------- review fixes (round 1)

const requested = (r: ReturnType<typeof rig>): Record<string, unknown> =>
  r.requests()[0]!['params'] as Record<string, unknown>;
const summaryOfRequest = (r: ReturnType<typeof rig>) =>
  requested(r)['summary'] as {
    summary: string;
    paths: string[];
    command?: string;
    diff?: string;
    previewIncomplete?: boolean;
  };

describe('what the loop shows is never more than the protocol carries: a valid question is ALWAYS asked', () => {
  const ask = async (summary: Req['summary'], over: Partial<Req> = {}) => {
    const r = rig();
    const p = r.bridge.request(req({ summary, ...over }), new AbortController().signal);
    await settle(2);
    return { r, p };
  };
  const finish = async ({ r, p }: Awaited<ReturnType<typeof ask>>) => {
    r.answer(r.lastRpcId(), { decision: 'reject' });
    await p;
  };

  it('51 paths: the first 50 are sent, the preview is marked incomplete, and the question is asked', async () => {
    const paths = Array.from({ length: MAX_ACTION_PATHS + 1 }, (_, i) => `f${i}.txt`);
    const x = await ask({ summary: 's', paths });
    expect(x.r.requests()).toHaveLength(1);
    const s = summaryOfRequest(x.r);
    expect(s.paths).toEqual(paths.slice(0, MAX_ACTION_PATHS));
    expect(s.previewIncomplete).toBe(true);
    expect(validate(SERVER_REQUESTS['approval.request'].params, requested(x.r)).ok).toBe(true);
    await finish(x);
  });

  it('a cut preview says how much is missing in the summary, cannot be remembered, and "always" is a plain approve', async () => {
    const paths = Array.from({ length: MAX_ACTION_PATHS + 3 }, (_, i) => `f${i}.txt`);
    const x = await ask({ summary: 'edit files', paths });
    expect(summaryOfRequest(x.r).summary).toBe('edit files [+3 more paths not shown]');
    expect(requested(x.r)['canRemember']).toBe(false);
    x.r.answer(x.r.lastRpcId(), { decision: 'approve_always' });
    expect(await x.p).toBe('approve');
    // the same text but whole can be remembered
    const y = await ask({ summary: 'edit files', paths: ['a'] });
    expect(requested(y.r)['canRemember']).toBe(true);
    y.r.answer(y.r.lastRpcId(), { decision: 'approve_always' });
    expect(await y.p).toBe('approve_always');
  });

  it('exactly 50 paths of exactly 1024 characters: nothing is cut, nothing is marked', async () => {
    const paths = Array.from({ length: MAX_ACTION_PATHS }, () => 'p'.repeat(MAX_ACTION_PATH_CHARS));
    const x = await ask({ summary: 's', paths });
    const s = summaryOfRequest(x.r);
    expect(s.paths).toEqual(paths);
    expect(s.previewIncomplete).toBeUndefined();
    await finish(x);
  });

  it('a 1025-character path is cut to 1024 with a visible marker, and the preview is incomplete', async () => {
    const x = await ask({ summary: 's', paths: ['p'.repeat(MAX_ACTION_PATH_CHARS + 1)] });
    expect(x.r.requests()).toHaveLength(1);
    const s = summaryOfRequest(x.r);
    expect([...s.paths[0]!].length).toBeLessThanOrEqual(MAX_ACTION_PATH_CHARS);
    expect(s.paths[0]).toMatch(/truncated/);
    expect(s.previewIncomplete).toBe(true);
    await finish(x);
  });

  it('a 64001-character command is cut with a visible marker; 64000 is sent whole', async () => {
    const whole = await ask({
      summary: 's',
      paths: [],
      command: 'x'.repeat(MAX_ACTION_COMMAND_CHARS),
    });
    expect(summaryOfRequest(whole.r).command).toBe('x'.repeat(MAX_ACTION_COMMAND_CHARS));
    expect(summaryOfRequest(whole.r).previewIncomplete).toBeUndefined();
    await finish(whole);
    const over = await ask({
      summary: 's',
      paths: [],
      command: 'x'.repeat(MAX_ACTION_COMMAND_CHARS + 1),
    });
    expect(over.r.requests()).toHaveLength(1);
    const s = summaryOfRequest(over.r);
    expect([...s.command!].length).toBeLessThanOrEqual(MAX_ACTION_COMMAND_CHARS);
    expect(s.command).toMatch(/truncated/);
    expect(s.previewIncomplete).toBe(true);
    await finish(over);
  });

  it("the loop's own cap (limit + its marker) is still a valid, marked question, and the marker stays visible", async () => {
    const capped = 'x'.repeat(MAX_ACTION_COMMAND_CHARS) + '\n[... 123 more characters not shown]';
    const x = await ask({ summary: 's', paths: [], command: capped });
    expect(x.r.requests()).toHaveLength(1);
    const s = summaryOfRequest(x.r);
    expect([...s.command!].length).toBeLessThanOrEqual(MAX_ACTION_COMMAND_CHARS);
    expect(s.command).toMatch(/truncated/);
    expect(s.previewIncomplete).toBe(true);
    await finish(x);
  });

  it('a summary and a reason over their limits are cut and marked too; a cut never splits a character', async () => {
    const x = await ask(
      { summary: '界'.repeat(MAX_ACTION_SUMMARY_CHARS + 5), paths: ['a'] },
      { reason: '😀'.repeat(MAX_REASON_CHARS + 5) },
    );
    expect(x.r.requests()).toHaveLength(1);
    const s = summaryOfRequest(x.r);
    expect([...s.summary].length).toBeLessThanOrEqual(MAX_ACTION_SUMMARY_CHARS);
    expect(s.previewIncomplete).toBe(true);
    const reason = requested(x.r)['reason'] as string;
    expect([...reason].length).toBeLessThanOrEqual(MAX_REASON_CHARS);
    expect(reason).toMatch(/truncated/);
    expect(reason).not.toMatch(/\uFFFD/);
    await finish(x);
  });

  it('an action that cannot be shown as a valid question is NOT a "no" from the person: the loop is told nobody was asked', async () => {
    const r = rig();
    const p = r.bridge.request(req({ hazards: -1 }), new AbortController().signal);
    await expect(p).rejects.toBeInstanceOf(ApprovalUnavailableError);
    expect(r.requests()).toHaveLength(0);
    expect(r.audits.at(-1)).toMatchObject({ decision: 'reject', cause: 'invalid_request' });
  });
});

describe('what is pinned', () => {
  it("canRemember is the loop's value, true and false", async () => {
    for (const can of [true, false]) {
      const r = rig();
      const p = r.bridge.request(req({ canRemember: can }), new AbortController().signal);
      await settle(2);
      expect(requested(r)['canRemember']).toBe(can);
      r.answer(r.lastRpcId(), { decision: 'reject' });
      await p;
    }
  });

  it('an approval id that is not made of safe characters (or is too long, or empty) asks nobody and says nobody could be asked', async () => {
    for (const bad of ['bad id', 'x'.repeat(65), '', 'ap/1', 'a\u0000b', 'é']) {
      const r = rig({ newApprovalId: () => bad });
      await expect(r.bridge.request(req(), new AbortController().signal)).rejects.toBeInstanceOf(
        ApprovalUnavailableError,
      );
      expect(r.requests()).toHaveLength(0);
      expect(r.audits.at(-1)).toMatchObject({ decision: 'reject', cause: 'unavailable' });
    }
    const throwing = rig({
      newApprovalId: () => {
        throw new Error('no entropy');
      },
    });
    await expect(
      throwing.bridge.request(req(), new AbortController().signal),
    ).rejects.toBeInstanceOf(ApprovalUnavailableError);
    // the longest allowed id is fine
    const ok = rig({ newApprovalId: () => 'a'.repeat(64) });
    const p = ok.bridge.request(req(), new AbortController().signal);
    await settle(2);
    expect(ok.requests()).toHaveLength(1);
    ok.answer(ok.lastRpcId(), { decision: 'reject' });
    await p;
  });
});

describe('the time a person has starts when the question is queued, not when it is sent', () => {
  it('an outbox that cannot drain does not hang the turn: the question times out unasked, and nothing is told about it', async () => {
    let room = false;
    const r = rig({ timeoutMs: 600_000, writable: () => room });
    r.outbox.push(sid(1), 'tool.proposed', { turn: 1, toolCallId: 'call_1' });
    const p = r.bridge.request(req(), new AbortController().signal);
    await settle(2);
    expect(r.requests()).toHaveLength(0);
    r.clock.advance(599_999);
    await settle(2);
    expect(r.bridge.pendingCount).toBe(1);
    r.clock.advance(1);
    expect(await p).toBe('reject');
    expect(r.audits.at(-1)).toMatchObject({ decision: 'reject', cause: 'timeout' });
    expect(r.requests()).toHaveLength(0);
    // the client was never asked, so it is not told that a question was withdrawn
    expect(r.notes('approval.cancelled')).toHaveLength(0);
    expect(r.bridge.pendingCount).toBe(0);
    expect(r.clock.timers).toBe(0);
    // and a client that wakes up later is not asked a question that is over
    room = true;
    r.outbox.flush();
    await settle(2);
    expect(r.requests()).toHaveLength(0);
  });

  it('the wait for the drain counts against the time: asked at 300 s, it ends at 600 s, not at 900 s', async () => {
    let room = false;
    const r = rig({ timeoutMs: 600_000, writable: () => room });
    r.outbox.push(sid(1), 'tool.proposed', { turn: 1, toolCallId: 'call_1' });
    const p = r.bridge.request(req(), new AbortController().signal);
    await settle(2);
    r.clock.advance(300_000);
    room = true;
    r.outbox.flush();
    await settle(3);
    expect(r.requests()).toHaveLength(1);
    let done = false;
    void p.then(() => (done = true));
    r.clock.advance(299_999);
    await settle(2);
    expect(done).toBe(false);
    r.clock.advance(1);
    expect(await p).toBe('reject');
    expect(r.audits.at(-1)).toMatchObject({ cause: 'timeout' });
    expect(r.notes('approval.cancelled')).toHaveLength(1);
    expect(r.clock.timers).toBe(0);
  });

  it('an answer in time leaves no timer behind', async () => {
    const r = rig();
    const p = r.bridge.request(req(), new AbortController().signal);
    await settle(2);
    r.answer(r.lastRpcId(), { decision: 'approve' });
    expect(await p).toBe('approve');
    expect(r.clock.timers).toBe(0);
  });
});
