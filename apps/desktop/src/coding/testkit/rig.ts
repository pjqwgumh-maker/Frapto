// SPDX-License-Identifier: Apache-2.0
// Test support for session.test.ts and reducer.fuzz.test.ts: the REAL AppServerClient and the real controller over the
// fake app-server (testkit), with the approval hooks wired the way the approval controller will wire them. Time is a
// clock that moves only by hand, and waiting is microtask turns, so nothing here reads a wall clock or sleeps.
import {
  AppServerClient,
  type ApprovalDecision,
  type ApprovalRequest,
  type ProtocolError,
} from '@frapto/app-server-client';
import type { PeerClock } from '@frapto/app-server-protocol';
import { createCodingController, type CodingController, type CodingSessionDeps } from '../session';
import type { CodingState } from '../reducer';
import { createFakeServer, type FakeServer } from './fakeServer';
import { CWD, type ServerScript } from './script';

export async function until(cond: () => boolean, what = 'condition'): Promise<void> {
  for (let i = 0; i < 50_000; i++) {
    if (cond()) return;
    await Promise.resolve();
  }
  throw new Error(`never became true: ${what}`);
}
export async function flush(rounds = 200): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/** A clock that moves only when told. */
export class ManualClock implements PeerClock {
  now = 0;
  #next = 1;
  readonly #timers = new Map<number, { at: number; cb: () => void }>();
  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.#next++;
    this.#timers.set(id, { at: this.now + ms, cb });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.#timers.delete(h as number);
  }
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let best: [number, { at: number; cb: () => void }] | undefined;
      for (const timer of this.#timers)
        if (timer[1].at <= target && (best === undefined || timer[1].at < best[1].at)) best = timer;
      if (best === undefined) break;
      this.#timers.delete(best[0]);
      this.now = best[1].at;
      best[1].cb();
    }
    this.now = target;
  }
}

export type Decide = ApprovalDecision | 'hold';

export interface Rig {
  fake: FakeServer;
  client: AppServerClient;
  ctl: CodingController;
  clock: ManualClock;
  asked: ApprovalRequest[];
  reported: ProtocolError[];
  /** Every state the controller went through, in order (the subscription sees each change). */
  states: CodingState[];
  answer: { next: Decide };
}

const live: Rig[] = [];
export function closeRigs(): void {
  const broken: string[][] = [];
  for (const r of live.splice(0)) {
    r.ctl.dispose();
    r.client.close();
    broken.push([...r.fake.violations]);
  }
  // every scenario must be valid protocol: what the client is tested with is the fake's own output (a test that breaks a
  // rule on purpose checks the verdict and clears it)
  const bad = broken.flat();
  if (bad.length > 0) throw new Error(`the fake broke the protocol itself: ${bad.join('; ')}`);
}

export async function connectRig(
  script: ServerScript = {},
  decide: Decide = 'reject',
  over: Partial<CodingSessionDeps> = {},
): Promise<Rig> {
  const clock = new ManualClock();
  const fake = createFakeServer(script, { clock });
  const asked: ApprovalRequest[] = [];
  const reported: ProtocolError[] = [];
  const answer = { next: decide };
  const box: { ctl?: CodingController } = {};
  const client = await AppServerClient.connect(fake.transport, {
    clientInfo: { name: 'coding-test', version: '1' },
    onApprovalRequest: (req, signal) => {
      asked.push(req);
      box.ctl?.approvalAsked({
        sessionId: req.sessionId,
        turn: req.turn,
        toolCallId: req.toolCallId,
        approvalId: req.approvalId,
      });
      signal.addEventListener(
        'abort',
        () => box.ctl?.approvalCancelled(req.sessionId, req.approvalId),
        { once: true },
      );
      // a pending answer never settles on its own: the test decides (or the turn is interrupted)
      if (answer.next === 'hold') return new Promise<never>(() => undefined);
      return Promise.resolve(answer.next);
    },
    onProtocolError: (e) => {
      reported.push(e);
      box.ctl?.protocolError(e);
    },
    clock,
  });
  const ctl = createCodingController({ client, workspace: CWD, ...over });
  box.ctl = ctl;
  const states: CodingState[] = [ctl.getState()];
  ctl.subscribe(() => void states.push(ctl.getState()));
  const rig: Rig = { fake, client, ctl, clock, asked, reported, states, answer };
  live.push(rig);
  return rig;
}
