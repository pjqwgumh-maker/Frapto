// SPDX-License-Identifier: Apache-2.0
//
// Seeded fuzz of request sequences over the real peer with a fake clock. Whatever the client sends, in whatever order:
// never more than 8 sessions, ids unique, no compose before initialize, every lock released after the end.
import { MAX_SESSIONS } from '@frapto/app-server-protocol';
import { describe, expect, it } from 'vitest';
import { makeRig, settle, sid } from './testkit.ts';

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

const METHODS_FUZZ = [
  'initialize',
  'session.start',
  'session.start',
  'session.start',
  'session.resume',
  'session.list',
  'session.close',
  'session.close',
  'session.send',
  'session.interrupt',
  'config.get',
  'trust.get',
  'nope',
];

describe('fuzz of request sequences', () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`seed ${seed}`, async () => {
      const rnd = rng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      const rig = makeRig({ discover: () => Promise.reject(new Error('no relay')) });
      try {
        const known: string[] = [];
        const pending: Promise<unknown>[] = [];
        let initializedAt = Infinity;
        let composesBeforeInit = 0;
        for (let step = 0; step < 120; step++) {
          const method = pick(METHODS_FUZZ);
          if (method === 'initialize' && step >= 1 && rnd() < 0.7) continue;
          const sessionId =
            known.length > 0 && rnd() < 0.7 ? pick(known) : sid(Math.floor(rnd() * 20));
          const params: unknown = (() => {
            switch (method) {
              case 'initialize':
                return {
                  protocolVersion: rnd() < 0.8 ? 1 : 2,
                  clientInfo: { name: 'f', version: '1' },
                };
              case 'session.start':
                return { cwd: rnd() < 0.9 ? rig.workspace : 'relative' };
              case 'session.resume':
                return { cwd: rig.workspace, sessionId: rnd() < 0.5 ? 'latest' : sessionId };
              case 'session.list':
              case 'trust.get':
                return { cwd: rig.workspace };
              case 'session.send':
                return { sessionId, text: 'x' };
              case 'config.get':
                return {};
              default:
                return { sessionId };
            }
          })();
          const before = rig.store.calls.length;
          const p = rig.call(method, params).then((r) => {
            if (method === 'initialize' && r.ok) initializedAt = Math.min(initializedAt, step);
            if ((method === 'session.start' || method === 'session.resume') && r.ok) {
              known.push(r.result!['sessionId'] as string);
            }
            return r;
          });
          pending.push(p);
          if (rnd() < 0.6) await settle(3);
          if (!rig.server.stats.initialized && rig.store.calls.length > before)
            composesBeforeInit++;
          const s = rig.server.stats;
          expect(s.sessions + s.starting).toBeLessThanOrEqual(MAX_SESSIONS);
          expect(rig.store.live().length).toBeLessThanOrEqual(MAX_SESSIONS);
          expect(rig.store.locks.size).toBeLessThanOrEqual(MAX_SESSIONS);
        }
        await Promise.all(pending);
        expect(composesBeforeInit).toBe(0);
        const ids = rig.store.live().map((r) => r.session!.id);
        expect(new Set(ids).size).toBe(ids.length);
        await rig.server.shutdown('eof');
        expect(rig.store.locks.size).toBe(0);
        expect(rig.store.live()).toHaveLength(0);
        expect(rig.store.built.every((r) => r.disposeCount === 1)).toBe(true);
        expect(rig.server.stats).toMatchObject({ sessions: 0, starting: 0 });
      } finally {
        rig.cleanup();
      }
    });
  }
});
