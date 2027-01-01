// SPDX-License-Identifier: Apache-2.0
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  IMMEDIATE,
  PRODUCTION_TIMING,
  TOPICS,
  __setAnnouncerForTest,
  compose,
  createAnnouncer,
  currentAnnouncer,
  useAnnounce,
  type Announcer,
  type Topic,
} from './announcer';

/** A clock and timers the test moves by hand. */
function manual() {
  let t = 1_000_000;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const delays: number[] = [];
  return {
    now: () => t,
    setTimer: (fn: () => void, ms: number) => {
      const timer = { at: t + ms, fn, live: true };
      delays.push(ms);
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    delays,
    advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const due = timers.filter((x) => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.live = false;
        t = due.at;
        due.fn();
      }
      t = end;
    },
  };
}

function make(o: Parameters<typeof createAnnouncer>[0] = {}) {
  const m = manual();
  const a = createAnnouncer({ now: m.now, setTimer: m.setTimer, ...o });
  return { a, m };
}

const regions = () => Array.from(document.querySelectorAll('[data-announcer]'));

describe('the announcer region', () => {
  it('is one polite status region in the body, kept audible behind a dialog, and removed with the announcer', () => {
    const shared = currentAnnouncer();
    shared.dispose();
    const { a } = make();
    const els = regions();
    expect(els).toHaveLength(1);
    const el = els[0]!;
    expect(el.parentElement).toBe(document.body);
    expect(el.getAttribute('role')).toBe('status');
    expect(el.getAttribute('aria-live')).toBe('polite');
    expect(el.getAttribute('aria-atomic')).toBe('true');
    expect(el.hasAttribute('data-fr-live')).toBe(true);
    a.dispose();
    expect(regions()).toHaveLength(0);
    __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  });

  it('swapping the shared announcer never leaves a second region behind', () => {
    __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
    expect(regions()).toHaveLength(1);
    __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
    expect(regions()).toHaveLength(1);
  });
});

describe('offers are spoken together, in a fixed order', () => {
  it('several topics offered in any order come out as one update in topic order', () => {
    const { a, m } = make();
    a.say('assistant', 'A reply arrived');
    a.say('failures', '1 failed');
    a.say('requests', 'New requests: 3');
    a.say('state', 'Live');
    expect(a.spoken()).toBe('');
    m.advance(PRODUCTION_TIMING.batchMs);
    expect(a.spoken()).toBe('Live. New requests: 3. 1 failed. A reply arrived.');
    expect(a.element!.getAttribute('data-count')).toBe('1');
    a.dispose();
  });

  it('the order is the same whatever the arrival order (every permutation of three topics)', () => {
    const out = new Set<string>();
    const picks: Topic[] = ['logs', 'requests', 'simulate'];
    const perms = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];
    for (const p of perms) {
      const { a, m } = make();
      for (const i of p) a.say(picks[i]!, `say ${picks[i]}`);
      m.advance(PRODUCTION_TIMING.batchMs);
      out.add(a.spoken());
      a.dispose();
    }
    expect([...out]).toEqual(['say requests. say logs. say simulate.']);
  });

  it('TOPICS is the reading order the tests above rely on', () => {
    expect([...TOPICS]).toEqual([
      'state',
      'requests',
      'failures',
      'feed',
      'logs',
      'simulate',
      'assistant',
    ]);
  });

  it('a topic offered twice before it is spoken is spoken once, as the later sentence', () => {
    const { a, m } = make();
    a.say('requests', 'New requests: 1');
    a.say('requests', 'New requests: 2');
    m.advance(300);
    expect(a.spoken()).toBe('New requests: 2.');
    a.dispose();
  });

  it('an empty offer withdraws the topic; nothing at all is not an update', () => {
    const { a, m } = make();
    a.say('requests', 'New requests: 1');
    a.say('requests', '');
    m.advance(5000);
    expect(a.spoken()).toBe('');
    expect(a.element!.getAttribute('data-count')).toBe('0');
    a.dispose();
  });

  it('the same sentence on two topics is spoken once', () => {
    const { a, m } = make();
    a.say('requests', 'Paused');
    a.say('logs', 'Paused');
    m.advance(300);
    expect(a.spoken()).toBe('Paused.');
    a.dispose();
  });

  it('closes each sentence the way its language does', () => {
    expect(compose(['Live', 'Paused.'])).toBe('Live. Paused.');
    expect(compose(['受信中', '一時停止中。'])).toBe('受信中。 一時停止中。');
    expect(compose(['Done?', 'Total: 3'])).toBe('Done? Total: 3.');
    expect(compose(['Reading:', 'Live'])).toBe('Reading: Live.');
  });
});

describe('timing', () => {
  it('waits the batch window, then no more than one update per gap', () => {
    const { a, m } = make();
    a.say('requests', 'one');
    m.advance(299);
    expect(a.spoken()).toBe('');
    m.advance(1);
    expect(a.spoken()).toBe('one.');
    a.say('failures', 'two'); // 0ms after the update
    m.advance(300);
    expect(a.spoken()).toBe('one.'); // the batch is over but the gap is not
    m.advance(PRODUCTION_TIMING.gapMs - 300);
    expect(a.spoken()).toBe('two.');
    a.dispose();
  });

  it('empties the region after the quiet period, so old text is not left to be browsed', () => {
    const { a, m } = make();
    a.say('requests', 'one');
    m.advance(300);
    m.advance(PRODUCTION_TIMING.clearMs - 1);
    expect(a.spoken()).toBe('one.');
    m.advance(1);
    expect(a.spoken()).toBe('');
    expect(a.element!.textContent).toBe('');
    a.dispose();
  });

  it('a later update restarts the quiet period', () => {
    const { a, m } = make();
    a.say('requests', 'one');
    m.advance(300);
    m.advance(PRODUCTION_TIMING.clearMs - 100);
    a.say('requests', 'two');
    m.advance(300);
    expect(a.spoken()).toBe('two.');
    m.advance(PRODUCTION_TIMING.clearMs - 1);
    expect(a.spoken()).toBe('two.');
    m.advance(1);
    expect(a.spoken()).toBe('');
    a.dispose();
  });

  it('the same text again is a new update: the region gets a new child each time', () => {
    const { a, m } = make();
    a.say('requests', 'New requests: 2');
    m.advance(300);
    const first = a.element!.firstElementChild;
    a.say('requests', '');
    m.advance(PRODUCTION_TIMING.gapMs);
    a.say('requests', 'New requests: 2');
    m.advance(300);
    const second = a.element!.firstElementChild;
    expect(second).not.toBe(first);
    expect(a.element!.textContent).toBe('New requests: 2.');
    expect(a.element!.getAttribute('data-count')).toBe('2');
    a.dispose();
  });

  it('the app runs with the production timing: 300 ms batch, 1 s gap, 6 s before it empties', () => {
    expect(PRODUCTION_TIMING).toEqual({ batchMs: 300, gapMs: 1000, clearMs: 6000 });
    const m = manual();
    const a = createAnnouncer({ now: m.now, setTimer: m.setTimer }); // no timing given: the defaults
    a.say('requests', 'x');
    expect(m.delays).toEqual([300]);
    m.advance(300);
    expect(m.delays).toEqual([300, 6000]);
    a.say('requests', 'y');
    expect(m.delays[2]).toBe(1000);
    a.dispose();
  });

  it('flush() speaks what is due at once and dispose() cancels what is waiting', () => {
    const { a, m } = make();
    a.say('logs', 'now');
    a.flush();
    expect(a.spoken()).toBe('now.');
    a.say('logs', 'never');
    a.dispose();
    m.advance(10_000);
    expect(a.spoken()).toBe('now.');
  });
});

describe('useAnnounce', () => {
  let a: Announcer;
  beforeEach(() => {
    a = createAnnouncer(IMMEDIATE);
    __setAnnouncerForTest(a);
  });
  afterEach(() => a.dispose());

  function Says(p: { topic: Topic; text: string }) {
    useAnnounce(p.topic, p.text);
    return null;
  }

  it('two components offering in one commit are one update, in topic order, not render order', async () => {
    await act(async () => {
      render(
        <>
          <Says topic="failures" text="1 failed" />
          <Says topic="requests" text="New requests: 3" />
        </>,
      );
    });
    expect(a.spoken()).toBe('New requests: 3. 1 failed.');
    expect(a.element!.getAttribute('data-count')).toBe('1');
  });

  it('a component that unmounts before the update withdraws its offer', async () => {
    const { unmount } = render(<Says topic="logs" text="gone" />);
    unmount();
    await act(async () => {});
    expect(a.spoken()).toBe('');
  });

  it('a changed text replaces the offer', async () => {
    const { rerender } = render(<Says topic="logs" text="one" />);
    rerender(<Says topic="logs" text="two" />);
    await act(async () => {});
    expect(a.spoken()).toBe('two.');
  });

  it('the same sentence with a new nonce is said again (a second reply that reads like the first)', async () => {
    function Again(p: { n: number }) {
      useAnnounce('assistant', 'A reply arrived', p.n);
      return null;
    }
    const { rerender } = render(<Again n={1} />);
    await act(async () => {});
    expect(a.element!.getAttribute('data-count')).toBe('1');
    rerender(<Again n={1} />);
    await act(async () => {});
    expect(a.element!.getAttribute('data-count')).toBe('1'); // unchanged: nothing said twice
    rerender(<Again n={2} />);
    await act(async () => {});
    expect(a.element!.getAttribute('data-count')).toBe('2');
    expect(a.spoken()).toBe('A reply arrived.');
  });

  it('nothing renders in the component tree: the words live only in the one region', async () => {
    const { container } = render(<Says topic="logs" text="hello" />);
    await act(async () => {});
    expect(container.textContent).toBe('');
    expect(document.body.textContent).toContain('hello');
  });
});

describe('withdrawing what was said', () => {
  it('empties the region once every topic of the update has withdrawn, and not before', () => {
    const { a, m } = make();
    a.say('requests', 'New requests: 2');
    a.say('failures', '1 failed');
    m.advance(300);
    expect(a.spoken()).toBe('New requests: 2. 1 failed.');
    a.say('requests', '');
    expect(a.spoken()).toBe('New requests: 2. 1 failed.'); // one is still so: no second reading of it
    a.say('failures', '');
    expect(a.spoken()).toBe('');
    expect(a.element!.textContent).toBe('');
    a.dispose();
  });

  it('withdrawing something that was never said changes nothing', () => {
    const { a, m } = make();
    a.say('requests', 'one');
    m.advance(300);
    a.say('logs', '');
    expect(a.spoken()).toBe('one.');
    a.dispose();
  });
});

describe('what the app runs with', () => {
  it('batches, spaces and clears offers like PRODUCTION_TIMING, not at once', async () => {
    const { vi } = await import('vitest');
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const fresh = await import('./announcer');
      const a = fresh.currentAnnouncer();
      a.say('requests', 'New requests: 2');
      await vi.advanceTimersByTimeAsync(0);
      expect(a.spoken(), 'offers are gathered first').toBe('');
      await vi.advanceTimersByTimeAsync(PRODUCTION_TIMING.batchMs);
      expect(a.spoken()).toBe('New requests: 2.');
      a.say('simulate', 'good/m is tried first');
      await vi.advanceTimersByTimeAsync(PRODUCTION_TIMING.batchMs);
      expect(a.spoken(), 'the next update waits for the gap').toBe('New requests: 2.');
      await vi.advanceTimersByTimeAsync(PRODUCTION_TIMING.gapMs);
      expect(a.spoken()).toBe('good/m is tried first.');
      await vi.advanceTimersByTimeAsync(PRODUCTION_TIMING.clearMs);
      expect(a.spoken(), 'stale text is not left to be browsed').toBe('');
      a.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
