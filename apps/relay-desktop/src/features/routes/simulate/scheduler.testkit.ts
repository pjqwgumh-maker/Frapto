// SPDX-License-Identifier: Apache-2.0
import type { Scheduler } from './scheduler';

/**
 * A scheduler the test moves by hand: nothing runs until `tick()`. It has no clock, so a test never
 * waits for real time.
 */
export class ManualScheduler implements Scheduler {
  private next = 1;
  private readonly jobs = new Map<number, { ms: number; fn: () => void }>();
  /** Every delay that was asked for, in order. */
  readonly delays: number[] = [];

  after(ms: number, fn: () => void): () => void {
    const id = this.next++;
    this.delays.push(ms);
    this.jobs.set(id, { ms, fn });
    return () => {
      this.jobs.delete(id);
    };
  }

  /** Timers that are waiting. */
  get pending(): number {
    return this.jobs.size;
  }

  /** Runs the oldest waiting timer. False when none was waiting. */
  tick(): boolean {
    const first = this.jobs.keys().next();
    if (first.done) return false;
    const job = this.jobs.get(first.value);
    this.jobs.delete(first.value);
    job?.fn();
    return true;
  }
}
