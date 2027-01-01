// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, type RefObject } from 'react';
import { readRowH, visibleRange, windowOf, type RowWindow } from './window';

export type WindowedRows = RowWindow & {
  containerRef: RefObject<HTMLOListElement | null>;
  /** The rows on screen, [first, last): where the reader is (the window adds overscan). */
  first: number;
  last: number;
  /** The height of a row and of the viewport, px, as last read. */
  rowH: number;
  viewH: number;
};

interface Metrics {
  top: number;
  viewH: number;
  listTop: number;
  rowH: number;
}

const DEFAULT_OVERSCAN = 8;

/** The pin follows from the window and the focus index, which do not change in a refresh. */
const same = (a: WindowedRows | null, b: WindowedRows): boolean =>
  a !== null &&
  a.start === b.start &&
  a.end === b.end &&
  a.padTop === b.padTop &&
  a.padBottom === b.padBottom &&
  a.first === b.first &&
  a.last === b.last &&
  a.rowH === b.rowH &&
  a.viewH === b.viewH;

/**
 * Which rows of a long, fixed-row-height list to render. The page itself scrolls (there is
 * no inner scroller), so the window is read from `scrollY`, the viewport and where the list
 * sits. It re-renders only when the window changes, not on every pixel of scroll, and it
 * never asks for more than the hard cap in `windowOf`.
 *
 * `focusIndex` is a row that must stay rendered wherever it is (it has focus, or it is the
 * keyboard's next stop): the list reports it as `pin` while it is outside the window.
 */
export function useWindowedRows(p: {
  count: number;
  /** Used when the list has no `--log-row-h` (or a value that is not a length). */
  rowH: number;
  overscan?: number;
  focusIndex?: number | undefined;
}): WindowedRows {
  const containerRef = useRef<HTMLOListElement | null>(null);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const overscan = p.overscan ?? DEFAULT_OVERSCAN;

  const metrics = useRef<Metrics | null>(null);
  metrics.current ??= {
    top: 0,
    viewH: typeof window === 'undefined' ? 0 : window.innerHeight,
    listTop: 0,
    rowH: p.rowH,
  };
  const latest = useRef({ count: p.count, overscan, focusIndex: p.focusIndex, fallback: p.rowH });
  latest.current = { count: p.count, overscan, focusIndex: p.focusIndex, fallback: p.rowH };
  const shown = useRef<WindowedRows | null>(null);

  const compute = (m: Metrics): Omit<WindowedRows, 'containerRef'> => {
    const l = latest.current;
    const on = { count: l.count, rowH: m.rowH, top: m.top, viewH: m.viewH, listTop: m.listTop };
    const v = visibleRange(on);
    return {
      ...windowOf({ ...on, overscan: l.overscan, pinned: l.focusIndex }),
      first: v.first,
      last: v.last,
      rowH: m.rowH,
      viewH: m.viewH,
    };
  };

  /** Read the page, and render again only if that changes which rows are shown. */
  const refresh = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const top = window.scrollY ?? 0;
    const next: Metrics = {
      top,
      viewH: window.innerHeight || 0,
      listTop: el.getBoundingClientRect().top + top,
      rowH: readRowH(
        window.getComputedStyle(el).getPropertyValue('--log-row-h'),
        latest.current.fallback,
      ),
    };
    metrics.current = next;
    const w = compute(next);
    if (!same(shown.current, { ...w, containerRef })) bump();
  }, []);

  const w = compute(metrics.current);
  shown.current = { ...w, containerRef };

  // After every commit: the list may have moved (a banner above it), the count changed.
  useLayoutEffect(() => {
    refresh();
  });

  // The list element exists only while there are rows: watch it from the moment it does.
  const hasList = p.count > 0;
  useEffect(() => {
    window.addEventListener('scroll', refresh, { passive: true });
    window.addEventListener('resize', refresh);
    const el = containerRef.current;
    let ro: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(refresh);
      ro.observe(el);
    }
    return () => {
      window.removeEventListener('scroll', refresh);
      window.removeEventListener('resize', refresh);
      ro?.disconnect();
    };
  }, [refresh, hasList]);

  return { ...w, containerRef };
}
