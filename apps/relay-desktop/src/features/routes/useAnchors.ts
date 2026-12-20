// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import type { Anchor } from './layout';

export interface Anchors {
  inlets: Anchor[];
  jacks: Anchor[];
}

const none: Anchors = { inlets: [], jacks: [] };
const round = (n: number) => Math.round(n * 10) / 10;

/**
 * Reads where every socket is, relative to `root`, after layout. Re-reads when
 * the layout may have moved (`key` changes, the root or a row resizes, fonts
 * arrive), coalesced to one read per animation frame.
 */
export function useAnchors(root: RefObject<HTMLElement | null>, key: string): Anchors {
  const [anchors, setAnchors] = useState<Anchors>(none);

  const measure = useCallback(() => {
    const el = root.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    const read = (attr: string): Anchor[] =>
      [...el.querySelectorAll(`[${attr}]`)].map((s) => {
        const r = s.getBoundingClientRect();
        return {
          id: s.getAttribute(attr) ?? '',
          x: round(r.left + r.width / 2 - box.left),
          y: round(r.top + r.height / 2 - box.top),
        };
      });
    const next = { inlets: read('data-inlet-socket'), jacks: read('data-jack-socket') };
    setAnchors((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, [root]);

  useLayoutEffect(measure, [measure, key]);

  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(schedule);
      ro.observe(el);
      el.querySelectorAll('.pb-inlet, .pb-jack').forEach((n) => ro?.observe(n));
    }
    window.addEventListener('resize', schedule);
    void document.fonts?.ready.then(schedule);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [root, measure, key]);

  return anchors;
}
