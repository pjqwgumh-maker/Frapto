// SPDX-License-Identifier: Apache-2.0
// The approval controller: a request waits for a person; everything else is a "no". Time is a clock that moves by hand.
import { describe, expect, it, vi } from 'vitest';
import { MAX_PENDING_SERVER_REQUESTS } from '@frapto/app-server-protocol';
import type { ApprovalDecision } from '@frapto/app-server-client';
import { createApprovalController, type ApprovalAudit } from './controller';
import { HandClock, SID, SID_2, req } from './testkit';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
function setup(o: Parameters<typeof createApprovalController>[0] = {}) {
  const clock = new HandClock();
  const audit: ApprovalAudit[] = [];
  const asked: string[] = [];
  const cancelled: string[] = [];
  const ctl = createApprovalController({
    clock,
    audit: (a) => audit.push(a),
    asked: (r) => asked.push(r.approvalId),
    cancelled: (s, id) => cancelled.push(`${s}/${id}`),
    ...o,
  });
  return { clock, audit, asked, cancelled, ctl };
}
/** Settled value of a promise, or `'waiting'`. */
async function state(p: Promise<ApprovalDecision>): Promise<ApprovalDecision | 'waiting'> {
  let v: ApprovalDecision | 'waiting' = 'waiting';
  void p.then((d) => (v = d));
  await flush();
  return v;
}
const sig = (): AbortController => new AbortController();

describe('a request waits for a person', () => {
  it("is not settled until decide is called, then resolves with the person's word", async () => {
    const { ctl } = setup();
    const p = ctl.onApprovalRequest(req(), sig().signal);
    expect(await state(p)).toBe('waiting');
    expect(ctl.pending()).toHaveLength(1);
    ctl.decide('a:0123456789abcdef:1', 'approve');
    expect(await p).toBe('approve');
    expect(ctl.pending()).toEqual([]);
  });
  it('decide(reject) resolves reject', async () => {
    const { ctl } = setup();
    const p = ctl.onApprovalRequest(req(), sig().signal);
    ctl.decide('a:0123456789abcdef:1', 'reject');
    expect(await p).toBe('reject');
  });
  it('pending lists what the person saw, in arrival order, with the deadline', async () => {
    const { ctl, clock } = setup();
    clock.t = 1000;
    void ctl.onApprovalRequest(req({ approvalId: 'a:1', timeoutMs: 5000 }), sig().signal);
    void ctl.onApprovalRequest(
      req({ approvalId: 'a:2', toolCallId: 'call_2', sessionId: SID_2 }),
      sig().signal,
    );
    const p = ctl.pending();
    expect(p.map((x) => x.approvalId)).toEqual(['a:1', 'a:2']);
    expect(p[0]).toMatchObject({ sessionId: SID, toolCallId: 'call_1', deadline: 6000 });
    expect(p[1]).toMatchObject({ sessionId: SID_2, toolCallId: 'call_2' });
    expect(p[0]!.req.tool).toBe('write_file');
    ctl.rejectAll('cancelled');
  });
  it('informs the screen-state hook and the audit without any text of the request', async () => {
    const { ctl, asked, audit } = setup();
    const p = ctl.onApprovalRequest(req(), sig().signal);
    expect(asked).toEqual(['a:0123456789abcdef:1']);
    ctl.decide('a:0123456789abcdef:1', 'approve');
    await p;
    expect(audit).toEqual([
      {
        sessionId: SID,
        approvalId: 'a:0123456789abcdef:1',
        toolCallId: 'call_1',
        tool: 'write_file',
        decision: 'approve',
        cause: 'person',
      },
    ]);
  });
});

describe('everything that is not a person is a rejection', () => {
  it('times out as reject at timeoutMs, never before', async () => {
    const { ctl, clock, audit, cancelled } = setup();
    const p = ctl.onApprovalRequest(req({ timeoutMs: 3000 }), sig().signal);
    clock.advance(2999);
    expect(await state(p)).toBe('waiting');
    clock.advance(1);
    expect(await p).toBe('reject');
    expect(audit[0]).toMatchObject({ decision: 'reject', cause: 'timeout' });
    expect(cancelled).toEqual([`${SID}/a:0123456789abcdef:1`]);
    expect(ctl.pending()).toEqual([]);
  });
  it('a timeout longer than the protocol default is cut to it', async () => {
    const { ctl, clock } = setup();
    const p = ctl.onApprovalRequest(req({ timeoutMs: 2 ** 31 - 1 }), sig().signal);
    expect(ctl.pending()[0]!.deadline).toBe(600_000);
    clock.advance(600_000);
    expect(await p).toBe('reject');
  });
  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, '100', undefined, null])(
    'timeoutMs %s is not a deadline: rejected at once, nothing waits',
    async (t) => {
      const { ctl } = setup();
      const p = ctl.onApprovalRequest(req({ timeoutMs: t }), sig().signal);
      expect(await state(p)).toBe('reject');
      expect(ctl.pending()).toEqual([]);
    },
  );
  it('signal abort rejects, and tells the state hook', async () => {
    const { ctl, cancelled, audit } = setup();
    const ac = sig();
    const p = ctl.onApprovalRequest(req(), ac.signal);
    ac.abort();
    expect(await p).toBe('reject');
    expect(cancelled).toHaveLength(1);
    expect(audit[0]!.cause).toBe('aborted');
  });
  it('a signal that is already aborted rejects without waiting', async () => {
    const { ctl } = setup();
    const ac = sig();
    ac.abort();
    expect(await state(ctl.onApprovalRequest(req(), ac.signal))).toBe('reject');
    expect(ctl.pending()).toEqual([]);
  });
  it('decide after an abort does nothing', async () => {
    const { ctl } = setup();
    const ac = sig();
    const p = ctl.onApprovalRequest(req(), ac.signal);
    ac.abort();
    ctl.decide('a:0123456789abcdef:1', 'approve');
    expect(await p).toBe('reject');
  });
  it('rejectAll rejects every one, with the reason in the audit', async () => {
    const { ctl, audit } = setup();
    const ps = [1, 2, 3].map((n) =>
      ctl.onApprovalRequest(req({ approvalId: `a:${n}` }), sig().signal),
    );
    ctl.rejectAll('disconnected');
    expect(await Promise.all(ps)).toEqual(['reject', 'reject', 'reject']);
    expect(audit.map((a) => a.cause)).toEqual(['disconnected', 'disconnected', 'disconnected']);
    expect(ctl.pending()).toEqual([]);
  });
  it('cancel rejects one only', async () => {
    const { ctl } = setup();
    const a = ctl.onApprovalRequest(req({ approvalId: 'a:1' }), sig().signal);
    const b = ctl.onApprovalRequest(req({ approvalId: 'a:2' }), sig().signal);
    ctl.cancel('a:1', 'interrupt');
    expect(await a).toBe('reject');
    expect(await state(b)).toBe('waiting');
    ctl.rejectAll('cancelled');
  });
  it('a late decide after cancel / timeout / close never approves', async () => {
    const { ctl, clock } = setup();
    const a = ctl.onApprovalRequest(req({ approvalId: 'a:1' }), sig().signal);
    const b = ctl.onApprovalRequest(req({ approvalId: 'a:2', timeoutMs: 10 }), sig().signal);
    const c = ctl.onApprovalRequest(req({ approvalId: 'a:3' }), sig().signal);
    ctl.cancel('a:1', 'session_closed');
    clock.advance(10);
    ctl.rejectAll('shutdown');
    for (const id of ['a:1', 'a:2', 'a:3']) ctl.decide(id, 'approve');
    expect(await Promise.all([a, b, c])).toEqual(['reject', 'reject', 'reject']);
  });
});

describe('a clock that cannot cancel a timer', () => {
  it('a timer that fires after the answer changes nothing and is not recorded again', async () => {
    const clock = new HandClock();
    clock.clearTimeout = () => undefined; // a poor clock: the timer stays
    const { ctl, audit, cancelled } = setup({ clock });
    const p = ctl.onApprovalRequest(req({ timeoutMs: 10 }), sig().signal);
    ctl.decide('a:0123456789abcdef:1', 'approve');
    clock.advance(10);
    expect(await p).toBe('approve');
    expect(audit).toHaveLength(1);
    expect(cancelled).toEqual([]);
  });
});

describe('decide', () => {
  it('an unknown approvalId does nothing', async () => {
    const { ctl } = setup();
    const p = ctl.onApprovalRequest(req(), sig().signal);
    ctl.decide('a:other', 'approve');
    ctl.decide('', 'approve');
    expect(await state(p)).toBe('waiting');
    expect(ctl.pending()).toHaveLength(1);
    ctl.rejectAll('cancelled');
  });
  it('only the first decide counts (double click, held key)', async () => {
    const { ctl, audit } = setup();
    const p = ctl.onApprovalRequest(req(), sig().signal);
    ctl.decide('a:0123456789abcdef:1', 'reject');
    ctl.decide('a:0123456789abcdef:1', 'approve');
    ctl.decide('a:0123456789abcdef:1', 'approve');
    expect(await p).toBe('reject');
    expect(audit).toHaveLength(1);
  });
  it('approve then reject: still approve, once', async () => {
    const { ctl, audit } = setup();
    const p = ctl.onApprovalRequest(req(), sig().signal);
    ctl.decide('a:0123456789abcdef:1', 'approve');
    ctl.decide('a:0123456789abcdef:1', 'reject');
    expect(await p).toBe('approve');
    expect(audit).toHaveLength(1);
  });
  it("names the session it was shown for: another session's click does not decide", async () => {
    const { ctl } = setup();
    const p = ctl.onApprovalRequest(req(), sig().signal);
    ctl.decide('a:0123456789abcdef:1', 'approve', SID_2);
    expect(await state(p)).toBe('waiting');
    ctl.decide('a:0123456789abcdef:1', 'approve', SID);
    expect(await p).toBe('approve');
  });
  it.each([
    'Approve',
    'approve ',
    'yes',
    'auto',
    '',
    'approve_all',
    undefined,
    null,
    1,
    {},
    ['approve'],
  ])('a word that is not one of the three (%j) rejects and never approves', async (w) => {
    const { ctl, audit } = setup();
    const p = ctl.onApprovalRequest(req(), sig().signal);
    ctl.decide('a:0123456789abcdef:1', w as never);
    expect(await p).toBe('reject');
    expect(audit[0]!.cause).toBe('invalid_decision');
  });
  it('a throwing subscriber cannot take an answer back: the answer is given first', async () => {
    const { ctl } = setup();
    const p = ctl.onApprovalRequest(req(), sig().signal);
    ctl.subscribe(() => {
      throw new Error('ui');
    });
    ctl.decide('a:0123456789abcdef:1', 'approve');
    expect(await p).toBe('approve');
  });
});

describe('approve_always', () => {
  it('is granted only when the request could be offered it', async () => {
    const { ctl } = setup();
    const p = ctl.onApprovalRequest(req(), sig().signal);
    ctl.decide('a:0123456789abcdef:1', 'approve_always');
    expect(await p).toBe('approve_always');
  });
  it.each([
    ['canRemember false', { canRemember: false }],
    ['hazards', { hazards: 2 }],
    ['non-ASCII', { nonAscii: 1 }],
    ['incomplete preview', { summary: { summary: 's', paths: [], previewIncomplete: true } }],
    ['mcp tool', { tool: 'mcp__x__y', canRemember: true }],
  ])('%s: "always" is a rejection, not an approve', async (_n, over) => {
    const { ctl, audit } = setup();
    const p = ctl.onApprovalRequest(req(over), sig().signal);
    ctl.decide('a:0123456789abcdef:1', 'approve_always');
    expect(await p).toBe('reject');
    expect(audit[0]!.cause).toBe('not_offered');
  });
  it('the same request still takes a plain approve from the person', async () => {
    const { ctl } = setup();
    const p = ctl.onApprovalRequest(req({ canRemember: false }), sig().signal);
    ctl.decide('a:0123456789abcdef:1', 'approve');
    expect(await p).toBe('approve');
  });
});

describe('limits and bad requests', () => {
  it('the ninth is answered reject at once (not queued), the rest keep waiting, and the count is kept', async () => {
    const { ctl, audit } = setup();
    const first = Array.from({ length: MAX_PENDING_SERVER_REQUESTS }, (_, i) =>
      ctl.onApprovalRequest(req({ approvalId: `a:${i}` }), sig().signal),
    );
    expect(ctl.pending()).toHaveLength(8);
    const ninth = ctl.onApprovalRequest(req({ approvalId: 'a:9' }), sig().signal);
    expect(await state(ninth)).toBe('reject');
    expect(ctl.pending()).toHaveLength(8);
    expect(ctl.overflowCount()).toBe(1);
    expect(audit.at(-1)).toMatchObject({
      approvalId: 'a:9',
      cause: 'overflow',
      decision: 'reject',
    });
    // a place frees up: the next request is taken
    ctl.decide('a:0', 'reject');
    void ctl.onApprovalRequest(req({ approvalId: 'a:10' }), sig().signal);
    expect(ctl.pending()).toHaveLength(8);
    expect(ctl.overflowCount()).toBe(1);
    ctl.rejectAll('cancelled');
    await Promise.all(first);
  });
  it('the same approvalId while it waits: the second is rejected, the first is untouched', async () => {
    const { ctl } = setup();
    const a = ctl.onApprovalRequest(req(), sig().signal);
    const b = ctl.onApprovalRequest(req({ toolCallId: 'call_x' }), sig().signal);
    expect(await state(b)).toBe('reject');
    expect(ctl.pending()).toHaveLength(1);
    expect(ctl.pending()[0]!.toolCallId).toBe('call_1');
    ctl.decide('a:0123456789abcdef:1', 'approve');
    expect(await a).toBe('approve');
  });
  it('an id that already ended is not asked again: a late click for the old card cannot decide the new one', async () => {
    const { ctl } = setup();
    const a = ctl.onApprovalRequest(req(), sig().signal);
    ctl.cancel('a:0123456789abcdef:1', 'interrupt');
    await a;
    const again = ctl.onApprovalRequest(req(), sig().signal);
    expect(await state(again)).toBe('reject');
    expect(ctl.pending()).toEqual([]);
  });
  it.each([
    ['no approvalId', { approvalId: undefined }],
    ['empty approvalId', { approvalId: '' }],
    ['no sessionId', { sessionId: undefined }],
    ['numeric approvalId', { approvalId: 5 }],
  ])('a malformed request (%s) is rejected and nothing waits', async (_n, over) => {
    const { ctl } = setup();
    expect(await state(ctl.onApprovalRequest(req(over), sig().signal))).toBe('reject');
    expect(ctl.pending()).toEqual([]);
  });
  it.each([undefined, null, 'x', 5])('a non-request (%j) is rejected', async (v) => {
    const { ctl } = setup();
    expect(await state(ctl.onApprovalRequest(v as never, sig().signal))).toBe('reject');
  });
  it('a missing signal cannot make it approve; it still waits for a person and times out', async () => {
    const { ctl, clock } = setup();
    const p = ctl.onApprovalRequest(req({ timeoutMs: 10 }), undefined as never);
    clock.advance(10);
    expect(await p).toBe('reject');
  });
});

describe('a broken screen never approves', () => {
  it('a subscriber that throws when the request arrives: rejected at once (the card may not exist)', async () => {
    const { ctl, audit } = setup();
    ctl.subscribe(() => {
      throw new Error('render failed');
    });
    const p = ctl.onApprovalRequest(req(), sig().signal);
    expect(await state(p)).toBe('reject');
    expect(ctl.pending()).toEqual([]);
    expect(audit[0]!.cause).toBe('ui_error');
  });
  it('an asked hook that throws: rejected', async () => {
    const { ctl } = setup({
      asked: () => {
        throw new Error('x');
      },
    });
    expect(await state(ctl.onApprovalRequest(req(), sig().signal))).toBe('reject');
    expect(ctl.pending()).toEqual([]);
  });
  it('a cancelled hook or audit that throws does not stop the rejection', async () => {
    const { ctl, clock } = setup({
      cancelled: () => {
        throw new Error('x');
      },
      audit: () => {
        throw new Error('y');
      },
    });
    const p = ctl.onApprovalRequest(req({ timeoutMs: 5 }), sig().signal);
    clock.advance(5);
    expect(await p).toBe('reject');
    expect(ctl.pending()).toEqual([]);
  });
  it('a subscriber that throws on a later change does not stop other subscribers or the decision', async () => {
    const { ctl } = setup();
    const p = ctl.onApprovalRequest(req(), sig().signal);
    const seen = vi.fn();
    const off = ctl.subscribe(() => {
      throw new Error('ui');
    });
    ctl.subscribe(seen);
    ctl.rejectAll('unmounted');
    expect(await p).toBe('reject');
    expect(seen).toHaveBeenCalled();
    off();
  });
  it('an unsubscribed listener is not called', () => {
    const { ctl } = setup();
    const f = vi.fn();
    const off = ctl.subscribe(f);
    off();
    void ctl.onApprovalRequest(req(), sig().signal);
    expect(f).not.toHaveBeenCalled();
    ctl.rejectAll('cancelled');
  });
  it('by default (no UI attached at all) a request is never approved: it waits and then times out as reject', async () => {
    const { ctl, clock } = setup();
    const p = ctl.onApprovalRequest(req({ timeoutMs: 1000 }), sig().signal);
    clock.advance(1000);
    expect(await p).toBe('reject');
  });
});

describe('source guard', () => {
  it('the controller has exactly one place that produces an approving word', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const text = readFileSync(join(process.cwd(), 'src/coding/approval/controller.ts'), 'utf8');
    const code = text
      .split('\n')
      .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
      .join('\n');
    const hits = code.match(/'approve'|'approve_always'/g) ?? [];
    // `'approve'` once and `'approve_always'` once: both inside decide's single mapping expression
    expect(hits.sort()).toEqual(["'approve'", "'approve_always'"].sort());
  });
});
