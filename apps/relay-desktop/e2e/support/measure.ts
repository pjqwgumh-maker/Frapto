// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';

export interface Measure {
  /** The page or a region scrolls sideways. */
  hscroll: string[];
  /** Text cut off by its own box (overflow hidden/ellipsis with more content than room). */
  clipped: string[];
  /** Two boxes of the same kind that cover each other. */
  overlap: string[];
  /** Animations that are running right now (reduced motion must leave none). */
  running: string[];
  /**
   * The generic looks the Phase 2b design plan refuses (upper-case labels, drop shadows, gradient
   * washes, round bubbles, big numerals) and the Operator ink used for anything but model text.
   */
  defaults: string[];
  counts: Record<string, number>;
}

/**
 * Where scrolling or clipping is the design: the config editor and the log lists scroll inside
 * their own box. Anything else that clips text is a defect.
 */
const CLIP_OK = ['.cm-scroller', '.cm-editor', '.cm-content', '.cm-gutters'];
/** Boxes that must not cover each other (siblings of one kind). */
const KINDS = [
  '.pb-jack',
  '.pb-inlet',
  '.log-row',
  '.dash-keys tr',
  '.keys > li, .keys-row',
  '.providers li',
  '.rack-item, nav[aria-label] a',
  '.fr-empty > *',
];

export async function measure(page: Page): Promise<Measure> {
  return page.evaluate(
    ({ clipOk, kinds }) => {
      const sel = (e: Element): string => {
        const id = e.id ? `#${e.id}` : '';
        const cls =
          typeof e.className === 'string' && e.className
            ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.')
            : '';
        return `${e.tagName.toLowerCase()}${id}${cls}`;
      };
      const visible = (e: Element) => {
        const r = e.getBoundingClientRect();
        const cs = getComputedStyle(e);
        return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
      };
      const out = {
        hscroll: [] as string[],
        clipped: [] as string[],
        overlap: [] as string[],
        running: [] as string[],
        defaults: [] as string[],
        counts: {} as Record<string, number>,
      };
      const de = document.documentElement;
      if (de.scrollWidth > de.clientWidth)
        out.hscroll.push(`html ${de.scrollWidth}>${de.clientWidth}`);
      if (document.body.scrollWidth > document.body.clientWidth)
        out.hscroll.push(`body ${document.body.scrollWidth}>${document.body.clientWidth}`);
      for (const e of document.querySelectorAll(
        'main, aside, nav, [role="dialog"], section, table, ul, ol',
      )) {
        if (!visible(e)) continue;
        const cs = getComputedStyle(e);
        if (
          e.scrollWidth > e.clientWidth + 1 &&
          cs.overflowX !== 'visible' &&
          cs.overflowX !== 'hidden'
        ) {
          // an intentional scroller is only OK when it is named in clipOk
          if (!clipOk.some((c) => e.matches(c)))
            out.hscroll.push(`${sel(e)} ${e.scrollWidth}>${e.clientWidth}`);
        }
        if (e.scrollWidth > e.clientWidth + 1 && cs.overflowX === 'hidden')
          out.hscroll.push(`${sel(e)} (hidden) ${e.scrollWidth}>${e.clientWidth}`);
      }
      for (const e of document.querySelectorAll('body *')) {
        if (!visible(e) || clipOk.some((c) => e.closest(c))) continue;
        // visually hidden text (screen-reader only) is a 1px clip box on purpose
        if (e.clientWidth <= 2 && e.clientHeight <= 2) continue;
        if (e.closest('svg')) continue;
        const cs = getComputedStyle(e);
        const own = Array.from(e.childNodes).some(
          (n) => n.nodeType === 3 && (n.textContent ?? '').trim() !== '',
        );
        if (!own) continue;
        const cut = cs.overflowX !== 'visible' && e.scrollWidth > e.clientWidth + 1;
        const cutY =
          cs.overflowY !== 'visible' &&
          cs.overflowY !== 'auto' &&
          cs.overflowY !== 'scroll' &&
          e.scrollHeight > e.clientHeight + 2;
        // A name cut with an ellipsis that carries its full text as `title` is the design.
        const full = e.getAttribute('title');
        if ((cut || cutY) && full !== null && full.trim() === (e.textContent ?? '').trim()) {
          out.counts['truncated-with-title'] = (out.counts['truncated-with-title'] ?? 0) + 1;
          continue;
        }
        if (cut || cutY)
          out.clipped.push(
            `${sel(e)} "${(e.textContent ?? '').trim().slice(0, 40)}" ${e.scrollWidth}x${e.scrollHeight}>${e.clientWidth}x${e.clientHeight}`,
          );
      }
      for (const k of kinds) {
        const els = Array.from(document.querySelectorAll(k)).filter(visible);
        out.counts[k] = els.length;
        const rs = els.slice(0, 80).map((e) => ({ e, r: e.getBoundingClientRect() }));
        for (let i = 0; i < rs.length; i++) {
          for (let j = i + 1; j < rs.length; j++) {
            const a = rs[i]!.r;
            const b = rs[j]!.r;
            if (rs[i]!.e.contains(rs[j]!.e) || rs[j]!.e.contains(rs[i]!.e)) continue;
            const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (w > 1 && h > 1)
              out.overlap.push(
                `${k}: ${sel(rs[i]!.e)} x ${sel(rs[j]!.e)} (${Math.round(w)}x${Math.round(h)})`,
              );
          }
        }
      }
      // layout regions: rack, main and the assistant frame sit side by side or the assistant floats (<=900)
      const region = (q: string) => document.querySelector(q);
      const nav = region('nav[aria-label]');
      const main = region('main');
      if (nav && main && visible(nav) && visible(main)) {
        const a = nav.getBoundingClientRect();
        const b = main.getBoundingClientRect();
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        if (w > 1) out.overlap.push(`rack x main (${Math.round(w)}px)`);
      }
      // The looks the Phase 2b plan names as defaults to avoid, and where the Operator ink may appear.
      {
        const probe = document.createElement('i');
        probe.style.setProperty('color', 'var(--operator)');
        document.body.appendChild(probe);
        const ink = getComputedStyle(probe).color;
        probe.remove();
        const modelText = '.fr-slip, .fr-provenance';
        const FONT_MAX = 28;
        for (const e of document.querySelectorAll('body *')) {
          if (!visible(e) || e.closest('svg') || e.closest('.cm-editor')) continue;
          const cs = getComputedStyle(e);
          const own = Array.from(e.childNodes).some(
            (n) => n.nodeType === 3 && (n.textContent ?? '').trim() !== '',
          );
          const r = e.getBoundingClientRect();
          if (cs.textTransform !== 'none' && own)
            out.defaults.push(`${sel(e)}: text-transform ${cs.textTransform}`);
          if (cs.boxShadow !== 'none' && !/inset/.test(cs.boxShadow))
            out.defaults.push(`${sel(e)}: drop shadow ${cs.boxShadow.slice(0, 40)}`);
          if (/(linear|conic)-gradient/.test(cs.backgroundImage))
            out.defaults.push(`${sel(e)}: gradient wash`);
          const rad = parseFloat(cs.borderTopLeftRadius);
          const round = rad >= Math.min(r.width, r.height) / 2 - 0.5; // a lamp or a pill-less dot
          if (rad > 6 && !round) out.defaults.push(`${sel(e)}: bubble corner ${rad}px`);
          if (own && parseFloat(cs.fontSize) > FONT_MAX)
            out.defaults.push(`${sel(e)}: ${cs.fontSize} type`);
          if (e.closest(modelText)) continue;
          for (const prop of [
            'color',
            'backgroundColor',
            'borderTopColor',
            'borderLeftColor',
            'outlineColor',
          ] as const) {
            if (cs[prop] === ink && (prop === 'color' ? own : true))
              out.defaults.push(`${sel(e)}: Operator ink in ${prop}`);
          }
        }
      }
      for (const a of document.getAnimations()) {
        if (a.playState === 'running') {
          const t = (a.effect as KeyframeEffect | null)?.target;
          out.running.push(
            `${t ? sel(t) : '?'} ${(a as CSSAnimation).animationName ?? (a as CSSTransition).transitionProperty ?? ''}`,
          );
        }
      }
      return out;
    },
    { clipOk: CLIP_OK, kinds: KINDS },
  );
}
