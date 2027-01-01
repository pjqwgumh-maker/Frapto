// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWindowedRows, type WindowedRows } from './useWindowedRows';

/** The page, as jsdom cannot lay it out: scroll position, viewport, where the list starts. */
const page = { scrollY: 0, innerHeight: 500, listPageTop: 0, cssRowH: '50px' as string };
let observers: { cb: () => void; disconnect: ReturnType<typeof vi.fn> }[] = [];

function Probe(p: {
  count: number;
  focusIndex?: number;
  overscan?: number;
  rowH?: number;
  out: { w: WindowedRows; renders: number };
}) {
  const w = useWindowedRows({
    count: p.count,
    rowH: p.rowH ?? 40,
    ...(p.overscan !== undefined ? { overscan: p.overscan } : {}),
    ...(p.focusIndex !== undefined ? { focusIndex: p.focusIndex } : {}),
  });
  p.out.w = w;
  p.out.renders++;
  return p.count > 0 ? <ol ref={w.containerRef} data-testid="list" /> : null;
}

const mount = (p: Omit<Parameters<typeof Probe>[0], 'out'>) => {
  const out = { w: undefined as unknown as WindowedRows, renders: 0 };
  const view = render(<Probe {...p} out={out} />);
  return {
    out,
    view,
    update: (q: Partial<Omit<Parameters<typeof Probe>[0], 'out'>>) =>
      view.rerender(<Probe {...p} {...q} out={out} />),
  };
};
const scrollTo = (y: number) => {
  page.scrollY = y;
  fireEvent.scroll(window);
};
const range = (w: WindowedRows) => [w.start, w.end];

beforeEach(() => {
  page.scrollY = 0;
  page.innerHeight = 500;
  page.listPageTop = 0;
  page.cssRowH = '50px';
  observers = [];
  Object.defineProperty(window, 'scrollY', { get: () => page.scrollY, configurable: true });
  Object.defineProperty(window, 'innerHeight', { get: () => page.innerHeight, configurable: true });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ top: page.listPageTop - page.scrollY }) as DOMRect,
  );
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
    const cs = real(el, pseudo);
    return new Proxy(cs, {
      get: (t, k) =>
        k === 'getPropertyValue'
          ? (n: string) => (n === '--log-row-h' ? page.cssRowH : t.getPropertyValue(n))
          : Reflect.get(t, k) instanceof Function
            ? (Reflect.get(t, k) as (...a: unknown[]) => unknown).bind(t)
            : Reflect.get(t, k),
    });
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      disconnect = vi.fn();
      constructor(cb: () => void) {
        observers.push({ cb, disconnect: this.disconnect });
      }
      observe() {}
      unobserve() {}
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).scrollY;
  delete (window as unknown as Record<string, unknown>).innerHeight;
});

describe('useWindowedRows', () => {
  it('starts from what is on the page: the visible rows and the overscan below', () => {
    const { out } = mount({ count: 2000, overscan: 5 });
    expect(range(out.w)).toEqual([0, 15]);
    expect(out.w.padBottom).toBe(1985 * 50); // 50px rows (--log-row-h), not the 40px fallback
  });

  it('follows the scroll position', () => {
    const { out } = mount({ count: 2000, overscan: 5 });
    act(() => scrollTo(10_000));
    expect(range(out.w)).toEqual([195, 215]);
    act(() => scrollTo(0));
    expect(range(out.w)).toEqual([0, 15]);
  });

  it('says which rows the reader sees, and the row height and viewport it used', () => {
    page.scrollY = 400;
    const { out } = mount({ count: 200 });
    // 50px rows (--log-row-h), 500px tall: rows 8 up to 17
    expect([out.w.first, out.w.last]).toEqual([8, 18]);
    expect(out.w.rowH).toBe(50);
    expect(out.w.viewH).toBe(500);
    act(() => scrollTo(2000));
    expect([out.w.first, out.w.last]).toEqual([40, 50]);
  });

  it('does not render again while the window does not change (a pixel of scroll)', () => {
    const { out } = mount({ count: 2000, overscan: 5 });
    act(() => scrollTo(10_001)); // a sliver of row 210 shows: the window is [195, 216)
    const n = out.renders;
    for (const y of [10_010, 10_024, 10_049]) act(() => scrollTo(y));
    expect(out.renders).toBe(n);
    expect(range(out.w)).toEqual([195, 216]);
    act(() => scrollTo(10_051)); // row 200 has left: the window moves
    expect(out.renders).toBe(n + 1);
    expect(range(out.w)).toEqual([196, 217]);
  });

  it('counts where the list starts: content above it shifts the window', () => {
    page.listPageTop = 1000;
    const { out } = mount({ count: 2000, overscan: 0 });
    expect(out.w.end).toBe(0); // the list is below the fold
    act(() => scrollTo(1500)); // 500px into the list
    expect(range(out.w)).toEqual([10, 20]);
  });

  it('widens when the viewport grows', () => {
    const { out } = mount({ count: 2000, overscan: 0 });
    expect(out.w.end).toBe(10);
    page.innerHeight = 1000;
    act(() => void fireEvent(window, new Event('resize')));
    expect(out.w.end).toBe(20);
  });

  it('never holds more rows than the hard cap, even on an enormous viewport', () => {
    page.innerHeight = 50_000_000;
    const { out } = mount({ count: 100_000, overscan: 10_000 });
    expect(out.w.end - out.w.start).toBeLessThanOrEqual(120);
  });

  it('reads the row height from --log-row-h and reads it again when the list is resized', () => {
    page.cssRowH = '72px';
    const { out } = mount({ count: 2000, overscan: 0 });
    expect(out.w.padBottom).toBe((2000 - 7) * 72);
    expect(out.w.end).toBe(7); // ceil(500 / 72)
    page.cssRowH = '50px'; // the container crossed its breakpoint
    act(() => observers.forEach((o) => o.cb()));
    expect(out.w.padBottom).toBe((2000 - 10) * 50);
    expect(out.w.end).toBe(10);
  });

  it('the pads follow a row height change even when the same rows stay in view', () => {
    page.innerHeight = 25;
    const { out } = mount({ count: 2000, overscan: 0 });
    act(() => scrollTo(1010)); // rows 20..20 at 50px, and at 50.5px alike
    const before = [out.w.start, out.w.end, out.w.padTop];
    expect(before).toEqual([20, 21, 1000]);
    page.cssRowH = '50.5px';
    act(() => observers.forEach((o) => o.cb()));
    expect([out.w.start, out.w.end]).toEqual([20, 21]);
    expect(out.w.padTop).toBe(20 * 50.5);
    expect(out.w.padBottom).toBe((2000 - 21) * 50.5);
  });

  it('uses the given height when the variable is missing or not a length', () => {
    for (const v of ['', 'auto', '-3px', '3rem']) {
      page.cssRowH = v;
      const { out, view } = mount({ count: 2000, overscan: 0, rowH: 40 });
      expect(out.w.padBottom).toBe((2000 - out.w.end) * 40);
      view.unmount();
    }
  });

  it('follows a list that moved without a scroll (a banner above it), on the next measure', () => {
    const { out } = mount({ count: 2000, overscan: 0 });
    page.listPageTop = 100;
    act(() => observers.forEach((o) => o.cb()));
    expect(range(out.w)).toEqual([0, 8]); // 400px of the list are in view
  });

  it('follows a list that moved because the page re-rendered (no scroll, no resize)', () => {
    const { out, update } = mount({ count: 2000, overscan: 0 });
    expect(range(out.w)).toEqual([0, 10]);
    page.listPageTop = 100; // a banner appeared above it
    update({ count: 2000 });
    expect(range(out.w)).toEqual([0, 8]);
  });

  it('renders a pinned row outside the window, and only while it is outside', () => {
    const { out, update } = mount({ count: 2000, overscan: 5, focusIndex: 1500 });
    expect(out.w.pin).toBe(1500);
    expect(range(out.w)).toEqual([0, 15]);
    act(() => scrollTo(75_000)); // row 1500 is now the first visible one
    expect(out.w.pin).toBeNull();
    update({ focusIndex: 3 });
    expect(out.w.pin).toBe(3);
  });

  it('follows the count without a scroll: the list shrinks under the window', () => {
    const { out, update } = mount({ count: 2000, overscan: 5 });
    act(() => scrollTo(10_000));
    update({ count: 5 });
    expect(range(out.w)).toEqual([5, 5]); // scrolled past the end: nothing, not negative
    expect(out.w.padBottom).toBe(0);
    act(() => scrollTo(0));
    expect(range(out.w)).toEqual([0, 5]);
  });

  it('watches a list that appears after the first render (rows arrive later)', () => {
    const { update } = mount({ count: 0 });
    expect(observers).toHaveLength(0);
    update({ count: 50 });
    expect(observers.length).toBeGreaterThan(0);
    const before = observers.length;
    update({ count: 60 }); // still there: not watched again
    expect(observers).toHaveLength(before);
  });

  it('works where there is no ResizeObserver', () => {
    vi.unstubAllGlobals();
    const { out } = mount({ count: 2000, overscan: 5 });
    act(() => scrollTo(10_000));
    expect(range(out.w)).toEqual([195, 215]);
  });

  it('lets go of every listener on unmount, and ignores the page afterwards', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const { view, out } = mount({ count: 2000, overscan: 5 });
    const added = add.mock.calls.map((c) => c[0]).filter((t) => t === 'scroll' || t === 'resize');
    expect(added.sort()).toEqual(['resize', 'scroll']);
    view.unmount();
    const removed = remove.mock.calls
      .map((c) => c[0])
      .filter((t) => t === 'scroll' || t === 'resize');
    expect(removed.sort()).toEqual(['resize', 'scroll']);
    expect(observers.every((o) => o.disconnect.mock.calls.length === 1)).toBe(true);
    const n = out.renders;
    expect(() => scrollTo(5000)).not.toThrow();
    act(() => observers.forEach((o) => o.cb()));
    expect(out.renders).toBe(n);
  });
});
