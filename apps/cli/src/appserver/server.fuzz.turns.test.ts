// SPDX-License-Identifier: Apache-2.0
//
// Seeded fuzz of whole sessions (2 to 8 at a time) through the real peer and the real loop, with a fake clock: sends,
// interrupts, answers (good, bad and forged), timeouts, closes and the end of the connection, interleaved. Whatever the
// order, these hold: at most one running turn per session; every turn that started ends with exactly one
// turn.completed; nothing follows session.closed; seq runs 1, 2, 3 ... per session; no tool ran without an approval a
// person gave; every question is answered, rejected or withdrawn by the end; no lock and no runtime is left.
import { RPC_ERRORS } from '@frapto/app-server-protocol';
import type { ChatEvent } from '@frapto/relay-client';
import { describe, expect, it } from 'vitest';
import { makeRig, settle, type Rig } from './testkit.ts';
import {
  approvalRequests,
  call,
  doneEv,
  makeTool,
  notes,
  reply,
  scenario,
  text,
  toolCalls,
} from './turnkit.ts';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('fuzz of sessions: turns, approvals, interrupts, closes, disconnects', () => {
  for (const seed of [11, 12, 13, 14, 15, 16, 17, 18]) {
    it(`seed ${seed}`, async () => {
      const rnd = rng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      const wanted = 2 + Math.floor(rnd() * 7);
      const t = makeTool('write_file', { kind: 'write' });
      const rig: Rig = makeRig({
        maxSessions: 8,
        discover: () => Promise.reject(new Error('no relay')),
      });
      try {
        let serial = 0;
        rig.store.scenario = (req) => {
          const mine = ++serial;
          const sc = scenario(
            [
              (_req, signal): AsyncIterable<ChatEvent> =>
                (async function* () {
                  const r = rnd();
                  if (r < 0.45) {
                    yield* toolCalls([
                      call('write_file', { n: mine }, `c${Math.floor(rnd() * 1e6)}`),
                    ]);
                  } else if (r < 0.85) {
                    yield text(`answer ${mine}`);
                    yield doneEv({ usage: { promptTokens: 3, completionTokens: 2 } });
                  } else {
                    await new Promise<void>((_, rej) =>
                      signal.addEventListener(
                        'abort',
                        () => rej(new DOMException('a', 'AbortError')),
                        { once: true },
                      ),
                    );
                  }
                })(),
            ],
            [t],
          );
          return sc.make(req);
        };
        await rig.init();
        const ids: string[] = [];
        let approvedByPerson = 0;
        let sentAnswers = 0;
        const answered = new Set<unknown>();
        const startOne = async (): Promise<void> => {
          const r = await rig.call('session.start', { cwd: rig.project(`p${ids.length}`) });
          if (r.ok) ids.push(r.result!['sessionId'] as string);
        };
        for (let i = 0; i < wanted; i++) await startOne();
        const closedByMe = new Set<string>();
        const results: { ok: boolean; code?: number }[] = [];
        for (let step = 0; step < 160; step++) {
          const r = rnd();
          if (r < 0.34 && ids.length > 0) {
            const x = await rig.call('session.send', { sessionId: pick(ids), text: `go ${step}` });
            results.push({ ok: x.ok, ...(x.error ? { code: x.error.code } : {}) });
          } else if (r < 0.44 && ids.length > 0) {
            await rig.call('session.interrupt', { sessionId: pick(ids) });
          } else if (r < 0.7) {
            const open = approvalRequests(rig).filter((q) => !answered.has(q['id']));
            if (open.length > 0) {
              const q = pick(open) as { id: unknown };
              answered.add(q.id);
              const how = rnd();
              if (how < 0.4) {
                reply(rig, q.id, { decision: 'approve' });
                approvedByPerson++;
              } else if (how < 0.55) {
                reply(rig, q.id, { decision: 'approve_always' });
                approvedByPerson++;
              } else if (how < 0.75) reply(rig, q.id, { decision: 'reject' });
              else if (how < 0.85) reply(rig, q.id, { decision: 'yes please' });
              else reply(rig, 'forged-' + String(rnd()), { decision: 'approve' });
              sentAnswers++;
            }
          } else if (r < 0.76) {
            rig.clock.advance(Math.floor(rnd() * 700_000));
          } else if (r < 0.8 && ids.length > 0) {
            const id = pick(ids);
            closedByMe.add(id);
            await rig.call('session.close', { sessionId: id });
          } else if (r < 0.84 && ids.length < 8) {
            await startOne();
          }
          await settle(2);
        }
        await rig.server.shutdown(rnd() < 0.5 ? 'eof' : 'client');
        await settle(5);

        // never an internal error, whatever came in
        expect(results.filter((x) => x.code === RPC_ERRORS.internal)).toEqual([]);
        // every runtime disposed once; no lock left
        expect(rig.store.built.map((x) => x.disposeCount)).toEqual(rig.store.built.map(() => 1));
        expect(rig.store.locks.size).toBe(0);
        // per session
        for (const id of ids) {
          const all = notes(rig, id);
          let running = 0;
          let closed = false;
          let seq = 0;
          for (const n of all) {
            expect(closed, `${id}: nothing after session.closed (${String(n['method'])})`).toBe(
              false,
            );
            expect(n['seq']).toBe(++seq);
            if (n['method'] === 'turn.started') {
              running++;
              expect(running, `${id}: one running turn at most`).toBeLessThanOrEqual(1);
            }
            if (n['method'] === 'turn.completed') {
              running--;
              expect(running, `${id}: turn.completed without a turn`).toBeGreaterThanOrEqual(0);
            }
            if (n['method'] === 'session.closed') {
              closed = true;
              expect(running, `${id}: the turn ended before the session closed`).toBe(0);
            }
          }
          expect(running).toBe(0);
          expect(closed, `${id} was told it was closed`).toBe(true);
          expect(all.filter((n) => n['method'] === 'session.closed')).toHaveLength(1);
          const started = all.filter((n) => n['method'] === 'turn.started').length;
          expect(all.filter((n) => n['method'] === 'turn.completed')).toHaveLength(started);
        }
        // a tool never ran without a person's approval
        expect(t.runs).toBeLessThanOrEqual(approvedByPerson);
        // nothing is left waiting
        expect(rig.peer.stats.inflight).toBe(0);
        expect(rig.peer.stats.pending, 'every question was answered, rejected or withdrawn').toBe(
          0,
        );
        void sentAnswers;
      } finally {
        rig.cleanup();
      }
    });
  }
});
