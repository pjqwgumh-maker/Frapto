// SPDX-License-Identifier: Apache-2.0
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

// Every test starts from a fresh shared announcer that speaks at the end of the current task.
beforeEach(() => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
});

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
    currentAnnouncer().dispose();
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
  });

  it('swapping the shared announcer never leaves a second region behind (one region for the whole app)', () => {
    expect(regions()).toHaveLength(1);
    __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
    expect(regions()).toHaveLength(1);
    __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
    expect(regions()).toHaveLength(1);
  });

  it('importing the module in the app makes exactly one region, whoever asks to speak', async () => {
    vi.resetModules();
    document.querySelectorAll('[data-announcer]').forEach((e) => e.remove());
    const fresh = await import('./announcer');
    expect(regions()).toHaveLength(1);
    expect(fresh.currentAnnouncer().element).toBe(regions()[0]);
    fresh.currentAnnouncer().dispose();
  });

  it('is a child of the body, never inside #root (an open dialog makes #root inert)', () => {
    const root = document.createElement('div');
    root.id = 'root';
    document.body.appendChild(root);
    try {
      const a = createAnnouncer(IMMEDIATE);
      expect(a.element!.parentElement).toBe(document.body);
      expect(root.contains(a.element!)).toBe(false);
      a.dispose();
    } finally {
      root.remove();
    }
  });

  it('makes no region without a document', () => {
    const a = createAnnouncer({ ...IMMEDIATE, doc: undefined });
    expect(a.element).toBeUndefined();
    a.say('state', 'x');
    a.flush();
    expect(a.spoken()).toBe('x.');
    a.dispose();
  });
});

describe('offers are spoken together, in a fixed order', () => {
  it('several topics offered in any order come out as one update in topic order', () => {
    const { a, m } = make();
    a.say('list', 'Conversation deleted');
    a.say('turn', 'Answer complete');
    a.say('state', 'Connected to Relay');
    expect(a.spoken()).toBe('');
    m.advance(PRODUCTION_TIMING.batchMs);
    expect(a.spoken()).toBe('Connected to Relay. Answer complete. Conversation deleted.');
    expect(a.element!.getAttribute('data-count')).toBe('1');
    a.dispose();
  });

  it('the order is the same whatever the arrival order (every permutation of the three topics)', () => {
    const out = new Set<string>();
    const picks: Topic[] = ['list', 'state', 'turn'];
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
    expect([...out]).toEqual(['say state. say turn. say list.']);
  });

  it('TOPICS is the reading order the tests above rely on', () => {
    expect([...TOPICS]).toEqual([
      'state',
      'work',
      'turn',
      'compose',
      'approval',
      'mode',
      'undo',
      'list',
    ]);
  });

  it('a topic offered twice before it is spoken is spoken once, as the later sentence (bursts coalesce by topic)', () => {
    const { a, m } = make();
    for (let i = 1; i <= 50; i++) a.say('turn', `Answering: ${i} lines`);
    m.advance(300);
    expect(a.spoken()).toBe('Answering: 50 lines.');
    expect(a.element!.getAttribute('data-count')).toBe('1');
    a.dispose();
  });

  it('an empty offer withdraws the topic; nothing at all is not an update', () => {
    const { a, m } = make();
    a.say('turn', 'Answering');
    a.say('turn', '');
    m.advance(5000);
    expect(a.spoken()).toBe('');
    expect(a.element!.getAttribute('data-count')).toBe('0');
    a.dispose();
  });

  it('the same sentence on two topics is spoken once', () => {
    const { a, m } = make();
    a.say('state', 'Paused');
    a.say('list', 'Paused');
    m.advance(300);
    expect(a.spoken()).toBe('Paused.');
    a.dispose();
  });

  it('closes each sentence the way its language does', () => {
    expect(compose(['Live', 'Paused.'])).toBe('Live. Paused.');
    expect(compose(['応答中', '完了。'])).toBe('応答中。 完了。');
    expect(compose(['Done?', 'Total: 3'])).toBe('Done? Total: 3.');
    expect(compose(['Reading:', 'Live'])).toBe('Reading: Live.');
    expect(compose(['結果不明！'])).toBe('結果不明！');
  });
});

describe('timing (by a manual clock, never the wall clock)', () => {
  it('waits the batch window, then no more than one update per gap', () => {
    const { a, m } = make();
    a.say('turn', 'one');
    m.advance(299);
    expect(a.spoken()).toBe('');
    m.advance(1);
    expect(a.spoken()).toBe('one.');
    a.say('list', 'two'); // 0ms after the update
    m.advance(300);
    expect(a.spoken()).toBe('one.'); // the batch is over but the gap is not
    m.advance(PRODUCTION_TIMING.gapMs - 300);
    expect(a.spoken()).toBe('two.');
    a.dispose();
  });

  it('offers made while one update is waiting share its timer (a burst is one timer, one update)', () => {
    const { a, m } = make();
    a.say('state', 'one');
    a.say('turn', 'two');
    a.say('list', 'three');
    a.say('turn', 'two again');
    expect(m.delays).toEqual([PRODUCTION_TIMING.batchMs]); // one timer, not one per offer
    m.advance(PRODUCTION_TIMING.batchMs);
    expect(a.spoken()).toBe('one. two again. three.');
    expect(m.delays).toHaveLength(2); // the second is the quiet-period timer, started by the update
    a.dispose();
  });

  it('empties the region after the quiet period, so old text is not left to be browsed', () => {
    const { a, m } = make();
    a.say('turn', 'one');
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
    a.say('turn', 'one');
    m.advance(300);
    m.advance(PRODUCTION_TIMING.clearMs - 100);
    a.say('turn', 'two');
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
    a.say('turn', 'Answer complete');
    m.advance(300);
    const first = a.element!.firstElementChild;
    a.say('turn', '');
    m.advance(PRODUCTION_TIMING.gapMs);
    a.say('turn', 'Answer complete');
    m.advance(300);
    const second = a.element!.firstElementChild;
    expect(second).not.toBe(first);
    expect(a.element!.textContent).toBe('Answer complete.');
    expect(a.element!.getAttribute('data-count')).toBe('2');
    a.dispose();
  });

  it('the app runs with the production timing: 300 ms batch, 1 s gap, 6 s before it empties', () => {
    expect(PRODUCTION_TIMING).toEqual({ batchMs: 300, gapMs: 1000, clearMs: 6000 });
    expect(IMMEDIATE).toEqual({ batchMs: 0, gapMs: 0, clearMs: 0 });
    const m = manual();
    const a = createAnnouncer({ now: m.now, setTimer: m.setTimer }); // no timing given: the defaults
    a.say('turn', 'x');
    expect(m.delays).toEqual([300]);
    m.advance(300);
    expect(m.delays).toEqual([300, 6000]);
    a.say('turn', 'y');
    expect(m.delays[2]).toBe(1000);
    a.dispose();
  });

  it('flush() speaks what is due at once and dispose() cancels what is waiting', () => {
    const { a, m } = make();
    a.say('list', 'now');
    a.flush();
    expect(a.spoken()).toBe('now.');
    a.say('list', 'never');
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
          <Says topic="list" text="Conversation deleted" />
          <Says topic="turn" text="Answer complete" />
        </>,
      );
    });
    expect(a.spoken()).toBe('Answer complete. Conversation deleted.');
    expect(a.element!.getAttribute('data-count')).toBe('1');
    expect(regions()).toHaveLength(1);
  });

  it('a component that unmounts before the update withdraws its offer', async () => {
    const { unmount } = render(<Says topic="list" text="gone" />);
    unmount();
    await act(async () => {});
    expect(a.spoken()).toBe('');
  });

  it('a changed text replaces the offer', async () => {
    const { rerender } = render(<Says topic="list" text="one" />);
    rerender(<Says topic="list" text="two" />);
    await act(async () => {});
    expect(a.spoken()).toBe('two.');
  });

  it('the same sentence with a new nonce is said again (a second answer that reads like the first)', async () => {
    function Again(p: { n: number }) {
      useAnnounce('turn', 'Answer complete', p.n);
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
    expect(a.spoken()).toBe('Answer complete.');
  });

  it('nothing renders in the component tree: the words live only in the one region', async () => {
    const { container } = render(<Says topic="list" text="hello" />);
    await act(async () => {});
    expect(container.textContent).toBe('');
    expect(document.body.textContent).toContain('hello');
  });
});

describe('withdrawing what was said', () => {
  it('empties the region once every topic of the update has withdrawn, and not before', () => {
    const { a, m } = make();
    a.say('turn', 'Answer complete');
    a.say('list', 'Conversation deleted');
    m.advance(300);
    expect(a.spoken()).toBe('Answer complete. Conversation deleted.');
    a.say('turn', '');
    expect(a.spoken()).toBe('Answer complete. Conversation deleted.'); // one is still so: no second reading
    a.say('list', '');
    expect(a.spoken()).toBe('');
    expect(a.element!.textContent).toBe('');
    a.dispose();
  });

  it('withdrawing something that was never said changes nothing', () => {
    const { a, m } = make();
    a.say('turn', 'one');
    m.advance(300);
    a.say('list', '');
    expect(a.spoken()).toBe('one.');
    a.dispose();
  });
});

describe('what the app runs with', () => {
  it('batches, spaces and clears offers like PRODUCTION_TIMING, not at once', async () => {
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const fresh = await import('./announcer');
      const a = fresh.currentAnnouncer();
      a.say('turn', 'Answering');
      await vi.advanceTimersByTimeAsync(0);
      expect(a.spoken(), 'offers are gathered first').toBe('');
      await vi.advanceTimersByTimeAsync(PRODUCTION_TIMING.batchMs);
      expect(a.spoken()).toBe('Answering.');
      a.say('list', 'Conversation deleted');
      await vi.advanceTimersByTimeAsync(PRODUCTION_TIMING.batchMs);
      expect(a.spoken(), 'the next update waits for the gap').toBe('Answering.');
      await vi.advanceTimersByTimeAsync(PRODUCTION_TIMING.gapMs);
      expect(a.spoken()).toBe('Conversation deleted.');
      await vi.advanceTimersByTimeAsync(PRODUCTION_TIMING.clearMs);
      expect(a.spoken(), 'stale text is not left to be browsed').toBe('');
      a.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
