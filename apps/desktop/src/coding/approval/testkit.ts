// SPDX-License-Identifier: Apache-2.0
// Test support for the approval controller tests: a request in the protocol's shape and a clock that moves by hand.
import type { ApprovalRequest } from '@frapto/app-server-client';
import type { ApprovalClock } from './controller';

export const SID = 's_abcdefghijklmnop';
export const SID_2 = 's_bbbbbbbbbbbbbbbb';

export function req(over: Record<string, unknown> = {}): ApprovalRequest {
  return {
    sessionId: SID,
    approvalId: 'a:0123456789abcdef:1',
    toolCallId: 'call_1',
    turn: 1,
    tool: 'write_file',
    summary: { summary: 'Write a file', paths: ['src/a.ts'], previewIncomplete: false },
    reason: 'This change writes a file.',
    canRemember: true,
    hazards: 0,
    nonAscii: 0,
    timeoutMs: 600_000,
    ...over,
  } as ApprovalRequest;
}

export class HandClock implements ApprovalClock {
  t = 0;
  #n = 1;
  readonly timers = new Map<number, { at: number; cb: () => void }>();
  now(): number {
    return this.t;
  }
  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.#n++;
    this.timers.set(id, { at: this.t + ms, cb });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.timers.delete(h as number);
  }
  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      let best: [number, { at: number; cb: () => void }] | undefined;
      for (const e of this.timers)
        if (e[1].at <= target && (best === undefined || e[1].at < best[1].at)) best = e;
      if (best === undefined) break;
      this.timers.delete(best[0]);
      this.t = best[1].at;
      best[1].cb();
    }
    this.t = target;
  }
}
