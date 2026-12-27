// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { systemClock } from './clock.js';
import { fakeClock } from './clock.testkit.js';

describe('fakeClock', () => {
  it('fakeClock advances timers deterministically and never calls a cancelled timer', async () => {
    const c = fakeClock(1000);
    const seen: string[] = [];
    c.setTimeout(() => seen.push('b'), 20);
    c.setTimeout(() => seen.push('a'), 10);
    const dead = c.setTimeout(() => seen.push('dead'), 15);
    dead.cancel();
    dead.cancel(); // twice is harmless
    // a timer set by a timer that is due inside the same advance fires in that advance, in time order
    c.setTimeout(() => {
      seen.push('c');
      c.setTimeout(() => seen.push('c2'), 5);
    }, 12);
    expect(c.now()).toBe(1000);
    await c.advance(9);
    expect(seen).toEqual([]);
    expect(c.now()).toBe(1009);
    await c.advance(30);
    expect(seen).toEqual(['a', 'c', 'c2', 'b']);
    expect(c.now()).toBe(1039);
  });

  it('a timer sees the time it was due, not the end of the advance', async () => {
    const c = fakeClock(0);
    const at: number[] = [];
    c.setTimeout(() => at.push(c.now()), 7);
    c.setTimeout(() => at.push(c.now()), 3);
    await c.advance(100);
    expect(at).toEqual([3, 7]);
    expect(c.now()).toBe(100);
  });

  it('sleep resolves once the time has passed and rejects with AbortError on abort', async () => {
    const c = fakeClock();
    let done = false;
    const p = c.sleep(50).then(() => (done = true));
    await c.advance(49);
    expect(done).toBe(false);
    await c.advance(1);
    await p;
    expect(done).toBe(true);

    const ac = new AbortController();
    const q = c.sleep(1_000, ac.signal);
    const caught = q.then(
      () => 'resolved',
      (e: unknown) => (e as Error).name,
    );
    ac.abort();
    expect(await caught).toBe('AbortError');
    // the aborted sleep left no timer behind: advancing past it changes nothing
    await c.advance(2_000);

    const gone = new AbortController();
    gone.abort();
    await expect(c.sleep(5, gone.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('systemClock', () => {
  afterEach(() => vi.useRealTimers());

  it('systemClock.sleep rejects when the signal aborts', async () => {
    const ac = new AbortController();
    const p = systemClock.sleep(60_000, ac.signal);
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    const done = new AbortController();
    done.abort();
    await expect(systemClock.sleep(60_000, done.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('systemClock timers run, can be cancelled and never fire at once for a huge delay', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const cancelled = vi.fn();
    const huge = vi.fn();
    systemClock.setTimeout(fn, 100);
    systemClock.setTimeout(cancelled, 100).cancel();
    systemClock.setTimeout(huge, 2 ** 40); // a bare setTimeout would fire this after 1 ms
    expect(systemClock.now()).toBe(Date.now());
    vi.advanceTimersByTime(99);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(cancelled).not.toHaveBeenCalled();
    expect(huge).not.toHaveBeenCalled();
  });

  it('a real timer does not keep the process alive', async () => {
    const t = process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
    const h = systemClock.setTimeout(() => undefined, 60_000);
    // unref'd timers are not listed as active resources that keep the loop alive
    expect(process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length).toBe(t);
    h.cancel();
  });
});
