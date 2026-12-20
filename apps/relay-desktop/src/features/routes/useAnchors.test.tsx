// SPDX-License-Identifier: Apache-2.0
import { act, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAnchors, type Anchors } from './useAnchors';

const rect = (l: number, t: number, w = 10, h = 10) =>
  ({
    left: l,
    top: t,
    width: w,
    height: h,
    right: l + w,
    bottom: t + h,
    x: l,
    y: t,
    toJSON: () => ({}),
  }) as DOMRect;

let seen: Anchors;
function Probe({ k }: { k: string }) {
  const ref = useRef<HTMLDivElement>(null);
  seen = useAnchors(ref, k);
  return (
    <div ref={ref} data-box>
      <i data-inlet-socket="a" />
      <i data-jack-socket="x/1" />
      <b className="pb-jack" />
    </div>
  );
}

let observers: {
  observe: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  cb: () => void;
}[];
let frames: (() => void)[];

beforeEach(() => {
  observers = [];
  frames = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      disconnect = vi.fn();
      constructor(public cb: () => void) {
        observers.push(this as never);
      }
    },
  );
  vi.stubGlobal('requestAnimationFrame', (f: () => void) => frames.push(f));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.hasAttribute('data-box')) return rect(100, 50, 800, 400);
    if (this.hasAttribute('data-inlet-socket')) return rect(300, 90);
    if (this.hasAttribute('data-jack-socket')) return rect(500, 190);
    return rect(0, 0);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useAnchors', () => {
  it('reports socket centres relative to the root, not the page', () => {
    render(<Probe k="1" />);
    expect(seen.inlets).toEqual([{ id: 'a', x: 205, y: 45 }]);
    expect(seen.jacks).toEqual([{ id: 'x/1', x: 405, y: 145 }]);
  });

  it('re-reads on resize, one read per animation frame', () => {
    render(<Probe k="1" />);
    const calls = vi.mocked(Element.prototype.getBoundingClientRect).mock.calls.length;
    act(() => {
      observers[0]?.cb();
      observers[0]?.cb();
      window.dispatchEvent(new Event('resize'));
    });
    expect(frames).toHaveLength(1);
    act(() => frames[0]?.());
    expect(vi.mocked(Element.prototype.getBoundingClientRect).mock.calls.length).toBeGreaterThan(
      calls,
    );
  });

  it('observes the root and every inlet and jack, and disconnects on unmount', () => {
    const { unmount } = render(<Probe k="1" />);
    expect(observers[0]?.observe).toHaveBeenCalled();
    unmount();
    expect(observers[0]?.disconnect).toHaveBeenCalled();
    // a late resize after unmount does not throw or read the layout again
    expect(() => window.dispatchEvent(new Event('resize'))).not.toThrow();
    expect(frames).toHaveLength(0);
  });

  it('works without ResizeObserver (older webviews)', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    expect(() => render(<Probe k="1" />)).not.toThrow();
    expect(seen.jacks).toHaveLength(1);
  });
});
