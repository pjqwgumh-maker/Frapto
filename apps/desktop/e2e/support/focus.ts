// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';

/**
 * Walking the page with the Tab key, and what the keyboard sees at each stop: what has focus, how wide the ring
 * is, what colour it is and what it is drawn on. Colours are parsed here (the page gives the computed strings).
 */

export interface Stop {
  /** A number the page gives each element the first time it is met (an expando, not an attribute). */
  key: number;
  tag: string;
  role: string;
  name: string;
  /** Inside an open `dialog`. */
  inDialog: boolean;
  ring: { kind: 'outline' | 'shadow' | 'none'; width: number; colour: string; backdrop: string };
}

export interface Focusable {
  key: number;
  tag: string;
  name: string;
}

export type Rgb = [number, number, number];

/** Reads `rgb()`, `rgba()` and `color(srgb r g b / a)` (what `color-mix` computes to) into 0..255 and alpha. */
export function parseColour(s: string): { rgb: Rgb; a: number } {
  const m = /^(rgba?|color)\((.*)\)$/.exec(s.trim());
  if (!m) throw new Error(`cannot read the colour ${JSON.stringify(s)}`);
  const body = m[2]!.replace(/^srgb\s+/, '');
  const [main, alpha] = body.split('/').map((x) => x.trim());
  const parts = main!
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  let a = alpha === undefined ? 1 : Number(alpha);
  if (alpha?.endsWith('%')) a = parseFloat(alpha) / 100;
  if (parts.length === 4 && alpha === undefined) a = parts[3]!;
  const unit = m[1] === 'color' ? 255 : 1;
  const rgb = parts.slice(0, 3).map((v) => v * unit) as Rgb;
  return { rgb, a };
}

const lin = (v: number) => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
export const luminance = ([r, g, b]: Rgb) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);

/** WCAG contrast ratio between two opaque colours. */
export function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const PICK = `
  const w = window;
  w.__keys ??= new WeakMap();
  w.__next ??= 0;
  const keyOf = (el) => {
    if (!w.__keys.has(el)) w.__keys.set(el, ++w.__next);
    return w.__keys.get(el);
  };
`;

/** The controls a person could reach with the keyboard: visible, not inert, not disabled, tabindex not -1. */
export async function focusables(page: Page): Promise<Focusable[]> {
  return page.evaluate(`(() => {
    ${PICK}
    const sel = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex], [contenteditable="true"]';
    const out = [];
    for (const el of document.querySelectorAll(sel)) {
      if (el.disabled) continue;
      const ti = el.getAttribute('tabindex');
      if (ti !== null && Number(ti) < 0) continue;
      if (el.closest('[inert]') || el.closest('[hidden]')) continue;
      if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true })) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      out.push({ key: keyOf(el), tag: el.tagName.toLowerCase(), name: (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().slice(0, 40) });
    }
    return out;
  })()`) as Promise<Focusable[]>;
}

/** What has focus now, with the ring it is drawn with. `undefined` when nothing (the body) has it. */
export async function stop(page: Page): Promise<Stop | undefined> {
  const raw = (await page.evaluate(`(() => {
    ${PICK}
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) return null;
    const cs = getComputedStyle(el);
    const solid = (c) => { const m = /(?:rgba?|color)\\([^)]*\\)/.exec(c); return m ? m[0] : ''; };
    const opaque = (c) => {
      const m = /^(?:rgba?|color)\\((.*)\\)$/.exec(c.trim());
      if (!m) return false;
      const body = m[1].replace(/^srgb\\s+/, '');
      const [main, alpha] = body.split('/').map((x) => x.trim());
      const n = main.split(/[\\s,]+/).filter(Boolean);
      if (alpha !== undefined) return parseFloat(alpha) / (alpha.endsWith('%') ? 100 : 1) >= 0.99;
      return n.length < 4 || Number(n[3]) >= 0.99;
    };
    const backdropFrom = (start) => {
      for (let e = start; e; e = e.parentElement) {
        const bg = getComputedStyle(e).backgroundColor;
        if (opaque(bg)) return bg;
      }
      return 'rgb(255, 255, 255)';
    };
    let ring = { kind: 'none', width: 0, colour: '', backdrop: '' };
    const ow = parseFloat(cs.outlineWidth);
    if (cs.outlineStyle !== 'none' && ow > 0) {
      const off = parseFloat(cs.outlineOffset);
      ring = { kind: 'outline', width: ow, colour: cs.outlineColor, backdrop: backdropFrom(off < 0 ? el : el.parentElement) };
    } else if (cs.boxShadow !== 'none') {
      const first = cs.boxShadow.split(/,(?![^(]*\\))/)[0];
      const lens = first.replace(/(?:rgba?|color)\\([^)]*\\)/, '').trim().split(/\\s+/).map(parseFloat);
      ring = { kind: 'shadow', width: lens[3] ?? lens[2] ?? 0, colour: solid(first), backdrop: backdropFrom(el.parentElement) };
    }
    const name = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.getAttribute('aria-labelledby') || '').trim().slice(0, 40);
    return { key: keyOf(el), tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || '', name, inDialog: !!el.closest('dialog, [role="dialog"]'), ring };
  })()`)) as Stop | null;
  return raw ?? undefined;
}

/** The way forward (or back) from the top of the page: every stop until the walk leaves the page or comes round. */
export async function tabOrder(
  page: Page,
  o: { back?: boolean; limit?: number } = {},
): Promise<Stop[]> {
  const stops: Stop[] = [];
  // Back to the top: the browser starts Tab from where focus last was, so the body is made the starting point.
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    const b = document.body;
    const had = b.getAttribute('tabindex');
    b.setAttribute('tabindex', '-1');
    b.focus();
    b.blur();
    if (had === null) b.removeAttribute('tabindex');
    else b.setAttribute('tabindex', had);
  });
  const limit = o.limit ?? 120;
  if (o.back) {
    // Backwards starts at the end: the last control Tab reaches (found by walking forward) is focused first.
    const fwd = await tabOrder(page, { limit });
    const last = fwd.at(-1);
    if (!last) return [];
    await page.evaluate((k) => {
      const w = window as unknown as { __keys: WeakMap<Element, number> };
      for (const el of document.querySelectorAll<HTMLElement>('*'))
        if (w.__keys.get(el) === k) el.focus();
    }, last.key);
    const first = await stop(page);
    if (first) stops.push(first);
  }
  for (let i = 0; i < limit; i++) {
    await page.keyboard.press(o.back ? 'Shift+Tab' : 'Tab');
    const s = await stop(page);
    if (!s) break; // focus left the page (to the browser) or returned to the body
    if (stops.some((x) => x.key === s.key)) break; // round again
    stops.push(s);
  }
  return stops;
}

/** The sentence for a stop whose ring is too thin or too faint, or '' when it is fine. */
export function ringFault(s: Stop, minWidth = 2, minContrast = 3): string {
  const who = `${s.tag}${s.role ? `[${s.role}]` : ''} "${s.name}"`;
  if (s.ring.kind === 'none') return `${who}: no focus ring`;
  if (s.ring.width < minWidth) return `${who}: ring is ${s.ring.width}px`;
  const c = parseColour(s.ring.colour);
  const bg = parseColour(s.ring.backdrop);
  const r = contrast(c.rgb, bg.rgb);
  return r < minContrast ? `${who}: ring contrast ${r.toFixed(2)}:1 on ${s.ring.backdrop}` : '';
}
