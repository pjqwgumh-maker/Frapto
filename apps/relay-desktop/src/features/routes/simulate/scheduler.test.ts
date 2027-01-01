// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTimeoutScheduler } from './scheduler';
import { ManualScheduler } from './scheduler.testkit';

afterEach(() => vi.useRealTimers());

describe('createTimeoutScheduler', () => {
  it('runs the function once after the delay, and not before', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    createTimeoutScheduler().after(300, fn);
    vi.advanceTimersByTime(299);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('the returned function cancels the timer, and twice is harmless', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const cancel = createTimeoutScheduler().after(300, fn);
    cancel();
    cancel();
    vi.advanceTimersByTime(1000);
    expect(fn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('ManualScheduler', () => {
  it('runs timers oldest first, one per tick, and forgets a cancelled one', () => {
    const s = new ManualScheduler();
    const out: number[] = [];
    s.after(10, () => out.push(1));
    const cancel = s.after(10, () => out.push(2));
    s.after(10, () => out.push(3));
    cancel();
    expect(s.pending).toBe(2);
    expect(s.tick()).toBe(true);
    expect(s.tick()).toBe(true);
    expect(s.tick()).toBe(false);
    expect(out).toEqual([1, 3]);
  });
});
