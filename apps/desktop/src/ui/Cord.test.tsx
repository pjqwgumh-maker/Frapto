// SPDX-License-Identifier: Apache-2.0
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EntryStatus } from '../store/types';
import type { TurnStatus } from '../chat/turn';
import { Cord, cordShapeOf, type CordShape } from './Cord';

const ALL: (TurnStatus | EntryStatus)[] = [
  'idle',
  'waiting',
  'streaming',
  'pending',
  'complete',
  'partial',
  'stopped',
  'failed',
  'unknown',
];

/** What each status must look like. The four shapes are the plan's 実線 / 流れる点線 / 切れた線 / ？付きの破線. */
const SHAPE: Record<TurnStatus | EntryStatus, CordShape> = {
  idle: 'solid',
  complete: 'solid',
  waiting: 'flowing',
  streaming: 'flowing',
  pending: 'flowing',
  partial: 'cut',
  stopped: 'cut',
  failed: 'cut',
  unknown: 'unknown',
};

function stubMotion(reduce: boolean) {
  const listeners = new Set<() => void>();
  const mq = {
    matches: reduce,
    media: '(prefers-reduced-motion: reduce)',
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  };
  vi.stubGlobal('matchMedia', () => mq);
  return {
    set(next: boolean) {
      mq.matches = next;
      act(() => listeners.forEach((l) => l()));
    },
    listenerCount: () => listeners.size,
  };
}

afterEach(() => vi.unstubAllGlobals());

const root = (c: HTMLElement) => c.querySelector<HTMLElement>('.fd-cord')!;

describe('Cord', () => {
  it('Cord exposes a distinct data-shape for each of the four states', () => {
    const seen = new Set<string>();
    for (const state of ALL) {
      const { container, unmount } = render(<Cord state={state} label={`word ${state}`} />);
      expect(root(container).dataset['shape'], state).toBe(SHAPE[state]);
      expect(root(container).dataset['state'], state).toBe(state);
      expect(cordShapeOf(state)).toBe(SHAPE[state]);
      seen.add(root(container).dataset['shape']!);
      unmount();
    }
    expect([...seen].sort()).toEqual(['cut', 'flowing', 'solid', 'unknown']);
  });

  it('the four shapes are drawn differently, not only coloured differently', () => {
    const parts = (state: TurnStatus) => {
      const { container, unmount } = render(<Cord state={state} label="x" />);
      const p = [...container.querySelectorAll('svg [data-part]')]
        .map((e) => e.getAttribute('data-part'))
        .sort()
        .join(',');
      unmount();
      return p;
    };
    const drawn = [parts('complete'), parts('streaming'), parts('partial'), parts('unknown')];
    expect(new Set(drawn).size).toBe(4);
    expect(drawn[0]).toBe('wire,wire'); // two parallel wires: ║
    expect(drawn[1]).toBe('dots'); // dots that flow
    expect(drawn[2]).toContain('break'); // ╳ where it was cut
    expect(drawn[3]).toContain('query'); // ？ in a dashed line
  });

  it('the cut is measured from the bottom, so a tall entry does not get a gap that grows with it', () => {
    const { container } = render(<Cord state="partial" label="x" />);
    const wires = [...container.querySelectorAll('[data-part="wire"]')];
    expect(wires.map((w) => w.getAttribute('y2'))).toEqual(['100%', '100%']);
    const tail = container.querySelector('[data-part="tail"]')!;
    expect(tail.getAttribute('y')).toBe('100%');
    // Everything in the tail is at a fixed distance above the bottom (negative offsets, no percentages).
    expect(tail.querySelector('[data-part="break"]')!.getAttribute('y')).toMatch(/^-\d+$/);
    expect(tail.querySelector('[data-part="stub"]')!.getAttribute('y1')).toMatch(/^-\d+$/);
  });

  it('Cord always renders its label text', () => {
    for (const state of ALL) {
      const { container, unmount } = render(<Cord state={state} label={`the word for ${state}`} />);
      const word = screen.getByText(`the word for ${state}`);
      expect(container.contains(word)).toBe(true);
      // Visible: not the screen-reader-only class, not hidden from assistive technology.
      expect(word.closest('.fr-sr')).toBeNull();
      expect(word.closest('[aria-hidden="true"]')).toBeNull();
      unmount();
    }
  });

  it('the drawing is decoration for assistive technology; the word carries the meaning', () => {
    const { container } = render(<Cord state="partial" label="Cut off" />);
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('focusable')).toBe('false');
    expect(container.querySelector('[role="img"]')).toBeNull();
  });

  it('Cord animation is off under prefers-reduced-motion', () => {
    const m = stubMotion(true);
    const { container } = render(<Cord state="streaming" label="Answering" />);
    expect(root(container).dataset['motion']).toBe('reduce');
    m.set(false);
    expect(root(container).dataset['motion']).toBe('full');
    m.set(true);
    expect(root(container).dataset['motion']).toBe('reduce');
  });

  it('Cord animation is on when the person has no motion preference', () => {
    stubMotion(false);
    const { container } = render(<Cord state="streaming" label="Answering" />);
    expect(root(container).dataset['motion']).toBe('full');
  });

  it('an unknown preference (no matchMedia) is treated as reduced motion', () => {
    vi.stubGlobal('matchMedia', undefined);
    const { container } = render(<Cord state="streaming" label="Answering" />);
    expect(root(container).dataset['motion']).toBe('reduce');
  });

  it('stops listening for the preference when it unmounts', () => {
    const m = stubMotion(false);
    const { unmount } = render(<Cord state="complete" label="Done" />);
    expect(m.listenerCount()).toBeGreaterThan(0);
    unmount();
    expect(m.listenerCount()).toBe(0);
  });
});

describe('Cord, the states of a piece of work', () => {
  const NEW = ['approving', 'rejected'] as const;

  it('approving is held at a gate and rejected is turned back; neither is one of the four old drawings', () => {
    expect(cordShapeOf('approving')).toBe('held');
    expect(cordShapeOf('rejected')).toBe('returned');
    const parts = (state: 'approving' | 'rejected' | 'complete' | 'partial') => {
      const { container, unmount } = render(<Cord state={state} label="x" />);
      const p = [...container.querySelectorAll('svg [data-part]')]
        .map((e) => e.getAttribute('data-part'))
        .sort()
        .join(',');
      unmount();
      return p;
    };
    expect(parts('approving')).toContain('gate');
    expect(parts('rejected')).toContain('turn');
    const all = [parts('complete'), parts('partial'), parts('approving'), parts('rejected')];
    expect(new Set(all).size).toBe(4);
  });

  it('each new state has its word on screen and a drawing that is hidden from assistive technology', () => {
    for (const state of NEW) {
      const { container, unmount } = render(<Cord state={state} label={`the word for ${state}`} />);
      const word = screen.getByText(`the word for ${state}`);
      expect(container.contains(word)).toBe(true);
      expect(word.closest('.fr-sr')).toBeNull();
      expect(container.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true');
      expect(root(container).dataset['state']).toBe(state);
      unmount();
    }
  });

  it('the old four keep their drawing', () => {
    const shapes = (['complete', 'streaming', 'partial', 'unknown'] as const).map(cordShapeOf);
    expect(shapes).toEqual(['solid', 'flowing', 'cut', 'unknown']);
  });

  it('a state it does not know is drawn as unknown, never as complete', () => {
    for (const bad of ['', 'done', '__proto__', 'constructor', undefined]) {
      const { container, unmount } = render(
        <Cord state={bad as unknown as 'complete'} label="x" />,
      );
      expect(root(container).dataset['shape'], String(bad)).toBe('unknown');
      unmount();
    }
  });

  it('the gate and the turn are measured from the bottom, like the cut', () => {
    const { container } = render(<Cord state="approving" label="x" />);
    expect(container.querySelector('[data-part="gate"]')!.getAttribute('y')).toBe('100%');
    const { container: c2 } = render(<Cord state="rejected" label="x" />);
    expect(c2.querySelector('[data-part="turn"]')!.getAttribute('y')).toBe('100%');
  });
});
