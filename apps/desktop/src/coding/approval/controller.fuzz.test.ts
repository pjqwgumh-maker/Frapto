// SPDX-License-Identifier: Apache-2.0
// Random orders of everything that can happen to an approval (asks, answers, cancels, aborts, timeouts, a screen that
// breaks, races between a click and an abort), against an independent model of what may be approved. The one
// invariant that matters: a request resolves `approve`/`approve_always` only when a person's decide for that exact
// request reached it while it was waiting (and "always" only when it could be offered). Every request resolves once.
import type { ApprovalDecision } from '@frapto/app-server-client';
import { MAX_PENDING_SERVER_REQUESTS } from '@frapto/app-server-protocol';
import { describe, expect, it } from 'vitest';
import { createApprovalController, type ApprovalAudit } from './controller';
import { canOfferAlways } from './rules';
import { HandClock, SID, SID_2, req } from './testkit';

/** A small, fixed-seed generator (mulberry32). */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

const IDS = ['a:1', 'a:2', 'a:3', 'a:4', 'a:5', 'a:6', 'a:7', 'a:8', 'a:9', 'a:10', 'a:11', 'a:12'];
const WORDS = ['approve', 'approve_always', 'reject', 'Approve', '', 'yes', undefined, 7];
const CAUSES = [
  'cancelled',
  'interrupt',
  'session_closed',
  'shutdown',
  'disconnected',
  'unmounted',
  'ui_error',
] as const;

interface Ask {
  id: string;
  seq: number;
  always: boolean;
  deadline: number;
  ac: AbortController;
  settled?: ApprovalDecision;
  expected?: ApprovalDecision;
  count: number;
}

function run(seed: number, steps: number): () => void {
  const r = prng(seed);
  const clock = new HandClock();
  const audit: ApprovalAudit[] = [];
  let broken = false; // the "screen" throws on change
  const ctl = createApprovalController({ clock, audit: (a) => audit.push(a) });
  ctl.subscribe(() => {
    if (broken) throw new Error('screen');
  });
  /** What the model believes is waiting. */
  const model = new Map<string, Ask>();
  const all: Ask[] = [];
  const everEnded = new Set<string>();
  let overflows = 0;
  let seq = 0;

  const end = (a: Ask, d: ApprovalDecision): void => {
    a.expected = d;
    model.delete(a.id);
    everEnded.add(a.id);
  };

  for (let i = 0; i < steps; i++) {
    const op = r();
    if (op < 0.3) {
      // ask
      const id = pick(r, IDS);
      const canRemember = r() < 0.7;
      const hazards = r() < 0.15 ? 1 : 0;
      const timeoutMs = pick(r, [5, 50, 500, 5_000, 2 ** 31 - 1, 0, -1]);
      const session = r() < 0.5 ? SID : SID_2;
      const ac = new AbortController();
      if (r() < 0.05) ac.abort();
      const rq = req({ approvalId: id, sessionId: session, canRemember, hazards, timeoutMs });
      const a: Ask = {
        id,
        seq: ++seq,
        always: canOfferAlways(rq),
        deadline: clock.now() + Math.min(Math.max(timeoutMs, 0), 600_000),
        ac,
        count: 0,
      };
      // model: the decision of turning away
      const valid = timeoutMs > 0;
      const dup = model.has(id) || everEnded.has(id);
      const full = model.size >= MAX_PENDING_SERVER_REQUESTS;
      broken = r() < 0.1;
      const p = ctl.onApprovalRequest(rq, ac.signal);
      void p.then((d) => {
        a.settled = d;
        a.count++;
      });
      all.push(a);
      if (!valid || dup) a.expected = 'reject';
      else if (full) {
        a.expected = 'reject';
        overflows++;
      } else if (ac.signal.aborted || broken) {
        a.expected = 'reject';
        // a screen that broke ended an entry that had been made (the id is remembered); an abort before waiting made none
        if (broken && !ac.signal.aborted) everEnded.add(id);
      } else {
        model.set(id, a);
      }
      broken = false;
      // a request the model turned away must not be in the controller's table
      if (a.expected !== undefined)
        expect(
          ctl.pending().some((x) => x.req === rq),
          `seed ${seed} step ${i} valid=${valid} dup=${dup} full=${full} broken=${broken} ab=${ac.signal.aborted}`,
        ).toBe(false);
    } else if (op < 0.55) {
      // a person's answer (maybe for an unknown id, maybe the wrong session)
      const id = pick(r, IDS);
      const word = pick(r, WORDS);
      const wrongSession = r() < 0.1;
      ctl.decide(id, word as ApprovalDecision, wrongSession ? 's_zzzzzzzzzzzzzzzz' : undefined);
      const a = model.get(id);
      if (a !== undefined && !wrongSession) {
        if (word === 'approve') end(a, 'approve');
        else if (word === 'approve_always') end(a, a.always ? 'approve_always' : 'reject');
        else end(a, 'reject');
      }
    } else if (op < 0.65) {
      // the request is aborted (interrupt from the server): races with a click in the same tick
      const a = pick(r, all);
      if (a === undefined) continue;
      const live = model.get(a.id); // whoever waits under that id (maybe not `a`: a repeat was turned away)
      if (r() < 0.5) {
        ctl.decide(a.id, 'approve');
        a.ac.abort();
        if (live !== undefined) end(live, 'approve');
      } else {
        a.ac.abort();
        ctl.decide(a.id, 'approve');
        if (live === a) end(a, 'reject');
        else if (live !== undefined) end(live, 'approve');
      }
    } else if (op < 0.75) {
      const id = pick(r, IDS);
      ctl.cancel(id, pick(r, CAUSES));
      const a = model.get(id);
      if (a !== undefined) end(a, 'reject');
    } else if (op < 0.8) {
      ctl.rejectAll(pick(r, CAUSES));
      for (const a of [...model.values()]) end(a, 'reject');
    } else if (op < 0.95) {
      const ms = pick(r, [1, 7, 49, 450, 4_500, 100_000]);
      clock.advance(ms);
      for (const a of [...model.values()]) if (a.deadline <= clock.now()) end(a, 'reject');
    } else {
      // the screen breaks for a moment while something is answered
      broken = true;
      const id = pick(r, IDS);
      ctl.decide(id, 'approve');
      const a = model.get(id);
      if (a !== undefined) end(a, 'approve');
      broken = false;
    }
    // invariants after every step
    expect(ctl.pending().length).toBeLessThanOrEqual(MAX_PENDING_SERVER_REQUESTS);
    expect(
      ctl
        .pending()
        .map((x) => x.approvalId)
        .sort(),
    ).toEqual([...model.keys()].sort());
  }
  ctl.rejectAll('unmounted');
  for (const a of [...model.values()]) end(a, 'reject');
  expect(ctl.overflowCount()).toBe(overflows);
  for (const a of all) expect(a.expected, `seed ${seed} ask #${a.seq} ${a.id}`).toBeDefined();
  // the promises settle later; this is checked then
  return () => {
    for (const a of all) {
      expect(a.count, `seed ${seed} ask #${a.seq} resolved once`).toBe(1);
      expect(a.settled, `seed ${seed} ask #${a.seq} ${a.id}`).toBe(a.expected);
    }
    // the audit: an approving decision only ever has a person as its cause
    for (const row of audit) if (row.decision !== 'reject') expect(row.cause).toBe('person');
    expect(audit.length).toBe(all.length);
  };
}

describe('random orders of asks, answers, cancels, aborts, timeouts and a breaking screen', () => {
  it('300 seeded runs: approved only by a person who reached a waiting request; every request resolves once', async () => {
    const checks: Array<() => void> = [];
    for (let seed = 1; seed <= 300; seed++) checks.push(run(seed, 120));
    for (let i = 0; i < 40; i++) await Promise.resolve();
    for (const f of checks) f();
  });

  it('no run without a person can approve: any mix of everything but decide resolves only rejects', async () => {
    const results: ApprovalDecision[] = [];
    for (let seed = 1000; seed < 1100; seed++) {
      const r = prng(seed);
      const clock = new HandClock();
      const ctl = createApprovalController({ clock });
      const acs: AbortController[] = [];
      for (let i = 0; i < 40; i++) {
        const op = r();
        if (op < 0.5) {
          const ac = new AbortController();
          acs.push(ac);
          void ctl
            .onApprovalRequest(
              req({ approvalId: `a:${seed}:${i}`, timeoutMs: pick(r, [1, 100, 10_000]) }),
              ac.signal,
            )
            .then((d) => results.push(d));
        } else if (op < 0.65 && acs.length) pick(r, acs).abort();
        else if (op < 0.75) ctl.rejectAll(pick(r, CAUSES));
        else if (op < 0.85 && ctl.pending().length)
          ctl.cancel(pick(r, ctl.pending()).approvalId, 'interrupt');
        else clock.advance(pick(r, [1, 50, 5_000, 700_000]));
      }
      clock.advance(1_000_000);
    }
    for (let i = 0; i < 40; i++) await Promise.resolve();
    expect(results.length).toBeGreaterThan(1000);
    expect(results.every((d) => d === 'reject')).toBe(true);
  });
});
