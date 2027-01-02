// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';

export interface Measure {
  /** The page or a region scrolls sideways (the screen must not, 900 to 1600 px). */
  hscroll: string[];
  /** Animations running right now (reduced motion must leave none). */
  running: string[];
}

/**
 * The first measurements of the screen, for the smoke test; Task 19 adds line length, the left edge of the
 * entries, the focus ring and contrast on top of this.
 */
export async function measure(page: Page): Promise<Measure> {
  return page.evaluate(() => {
    const out: Measure = { hscroll: [], running: [] };
    const de = document.documentElement;
    if (de.scrollWidth > de.clientWidth)
      out.hscroll.push(`html ${de.scrollWidth}>${de.clientWidth}`);
    for (const e of document.querySelectorAll('main, aside, nav, section, ul, ol, article')) {
      const cs = getComputedStyle(e);
      if (
        e.scrollWidth > e.clientWidth + 1 &&
        cs.overflowX !== 'visible' &&
        cs.overflowX !== 'hidden'
      ) {
        out.hscroll.push(
          `${e.tagName.toLowerCase()}.${String(e.className)} ${e.scrollWidth}>${e.clientWidth}`,
        );
      }
    }
    for (const a of document.getAnimations()) {
      if (a.playState === 'running') out.running.push(a.id || String(a.constructor.name));
    }
    return out;
  });
}

// ---------------------------------------------------------------------------------------------------------
// Task 19: what a machine can say about the look of the ledger (Design plan, "Machine checks").

/**
 * Waits for every animation that has an end (a dialog opening, a cord drawn once) to finish, so a colour
 * is read and a picture taken at rest and not halfway through a fade. An animation that never ends (the
 * dots running down a cord while an answer comes in) is not waited for. It waits on the browser's own
 * `finished` promises, not on a time.
 */
export async function atRest(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    );
  });
}

export interface DesignFacts {
  /** Every element with a box-shadow that is not `none`. The plan allows none. */
  shadows: string[];
  /** Every element whose background (or border image) holds a gradient. */
  gradients: string[];
  /** Every element with a corner rounder than 6px (a circle is measured by its real radius). */
  radii: string[];
  /** The left edge of the text column of every entry (px, rounded to a tenth), by role. */
  edges: { user: number[]; answer: number[] };
  /** The backgrounds of an entry, its margin, its column and its body, by role: no fill sets one role apart. */
  fills: { user: string[]; answer: string[] };
  /** The computed ink of the bodies, and what the two inks are (Bakelite, Operator ink). */
  ink: { user: string[]; answer: string[]; bakelite: string; operator: string };
  /** The Operator ink on anything that is not text the model wrote. */
  operatorElsewhere: string[];
  /** Text inside a model answer that is not in the Operator ink (the code block included). */
  modelTextOffInk: string[];
  /** `data-shape` of every cord on the screen with the drawing it is made of (`data-part`s, sorted). */
  cords: { shape: string; state: string; parts: string }[];
  /** The width of the margin column of the first entry (px). */
  marginWidth: number | undefined;
  /** The widest visual line of the prose of an entry: characters, and width units (full-width = 1, other = 0.5). */
  line: { chars: number; units: number; text: string };
}

const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;

export async function designFacts(page: Page): Promise<DesignFacts> {
  return page.evaluate((wideSource) => {
    const wide = new RegExp(wideSource);
    const sel = (e: Element): string => {
      const cls =
        typeof e.className === 'string' && e.className
          ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.')
          : '';
      return `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}${cls}`;
    };
    const visible = (e: Element) => {
      const r = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
    };
    const colorOf = (css: string): string => {
      const probe = document.createElement('i');
      probe.style.setProperty('color', css);
      document.body.appendChild(probe);
      const v = getComputedStyle(probe).color;
      probe.remove();
      return v;
    };
    const bakelite = colorOf('var(--bakelite)');
    const operator = colorOf('var(--operator)');

    const out = {
      shadows: [] as string[],
      gradients: [] as string[],
      radii: [] as string[],
      edges: { user: [] as number[], answer: [] as number[] },
      fills: { user: [] as string[], answer: [] as string[] },
      ink: { user: [] as string[], answer: [] as string[], bakelite, operator },
      operatorElsewhere: [] as string[],
      modelTextOffInk: [] as string[],
      cords: [] as { shape: string; state: string; parts: string }[],
      marginWidth: undefined as number | undefined,
      line: { chars: 0, units: 0, text: '' },
    };

    const inModelBody = (e: Element) =>
      e.closest('.fd-entry[data-role="answer"] > .fd-entry__col > .fd-entry__body') !== null;
    const ownText = (e: Element) =>
      Array.from(e.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? '').trim() !== '');

    for (const e of document.querySelectorAll('body *')) {
      if (!visible(e)) continue;
      const cs = getComputedStyle(e);
      if (cs.boxShadow !== 'none') out.shadows.push(`${sel(e)}: ${cs.boxShadow.slice(0, 50)}`);
      if (/gradient\(/.test(cs.backgroundImage) || /gradient\(/.test(cs.borderImageSource))
        out.gradients.push(`${sel(e)}: ${cs.backgroundImage.slice(0, 50)}`);
      const r = e.getBoundingClientRect();
      for (const corner of [
        cs.borderTopLeftRadius,
        cs.borderTopRightRadius,
        cs.borderBottomLeftRadius,
        cs.borderBottomRightRadius,
      ]) {
        const px = corner.endsWith('%')
          ? (parseFloat(corner) / 100) * Math.min(r.width, r.height)
          : parseFloat(corner);
        if (px > 6) {
          out.radii.push(`${sel(e)}: ${corner}`);
          break;
        }
      }
      if (e.closest('svg')) continue;
      if (!inModelBody(e)) {
        // Each way of drawing in a colour counts only when it is drawn (a border with a style, an outline
        // with a style, a background that is there): `currentcolor` of a hidden border is not a use.
        const drawn: [string, string, boolean][] = [
          ['color', cs.color, ownText(e)],
          ['background', cs.backgroundColor, true],
          [
            'top border',
            cs.borderTopColor,
            cs.borderTopStyle !== 'none' && parseFloat(cs.borderTopWidth) > 0,
          ],
          [
            'right border',
            cs.borderRightColor,
            cs.borderRightStyle !== 'none' && parseFloat(cs.borderRightWidth) > 0,
          ],
          [
            'bottom border',
            cs.borderBottomColor,
            cs.borderBottomStyle !== 'none' && parseFloat(cs.borderBottomWidth) > 0,
          ],
          [
            'left border',
            cs.borderLeftColor,
            cs.borderLeftStyle !== 'none' && parseFloat(cs.borderLeftWidth) > 0,
          ],
          [
            'outline',
            cs.outlineColor,
            cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0,
          ],
        ];
        for (const [what, colour, on] of drawn)
          if (on && colour === operator) out.operatorElsewhere.push(`${sel(e)}: ${what}`);
      } else if (ownText(e) && cs.color !== operator) {
        out.modelTextOffInk.push(`${sel(e)}: ${cs.color}`);
      }
    }

    for (const a of document.querySelectorAll<HTMLElement>('article.fd-entry')) {
      const role = a.getAttribute('data-role') === 'user' ? 'user' : 'answer';
      const body = a.querySelector<HTMLElement>('.fd-entry__body');
      const col = a.querySelector<HTMLElement>('.fd-entry__col');
      const margin = a.querySelector<HTMLElement>('.fd-entry__margin');
      if (body) {
        // Where the text starts: the box, less the padding and border in front of it.
        const bs = getComputedStyle(body);
        const textLeft =
          body.getBoundingClientRect().left +
          parseFloat(bs.paddingLeft) +
          parseFloat(bs.borderLeftWidth);
        out.edges[role].push(Math.round(textLeft * 10) / 10);
        out.ink[role].push(getComputedStyle(body).color);
      }
      for (const x of [a, margin, col, body])
        if (x) out.fills[role].push(getComputedStyle(x).backgroundColor);
      if (margin && out.marginWidth === undefined)
        out.marginWidth = Math.round(margin.getBoundingClientRect().width * 10) / 10;
    }
    for (const c of document.querySelectorAll<HTMLElement>('.fd-cord[data-shape]')) {
      const parts = [
        ...new Set([...c.querySelectorAll('[data-part]')].map((p) => p.getAttribute('data-part'))),
      ]
        .sort()
        .join('+');
      out.cords.push({
        shape: c.getAttribute('data-shape') ?? '',
        state: c.getAttribute('data-state') ?? '',
        parts,
      });
    }

    // The widest visual line of the prose (code blocks scroll in their own box and are left out).
    const range = document.createRange();
    for (const body of document.querySelectorAll('.fd-entry__body')) {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      const lines: { top: number; text: string }[] = [];
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const node = n as Text;
        if (node.parentElement?.closest('pre')) continue;
        const text = node.textContent ?? '';
        for (let i = 0; i < text.length; i++) {
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const rect = range.getClientRects()[0];
          if (!rect || rect.width === 0) continue;
          const last = lines[lines.length - 1];
          if (last && Math.abs(last.top - rect.top) < 4) last.text += text[i];
          else lines.push({ top: rect.top, text: text[i]! });
        }
      }
      for (const l of lines) {
        const t = l.text.trim();
        const units = [...t].reduce((s, ch) => s + (wide.test(ch) ? 1 : 0.5), 0);
        const chars = [...t].length;
        const isJa = document.documentElement.lang === 'ja';
        if (isJa ? units > out.line.units : chars > out.line.chars)
          out.line = { chars, units, text: t.slice(0, 60) };
      }
    }
    return out;
  }, WIDE.source);
}

/**
 * The rules of the Design plan as sentences, for the facts above. `lang` is the page's language (the
 * length of a line is judged in characters for English and in full-width units for Japanese).
 */
export function designViolations(
  f: DesignFacts,
  lang: 'en' | 'ja',
  marginExpected: number,
): string[] {
  const v: string[] = [];
  for (const s of f.shadows) v.push(`box-shadow: ${s}`);
  for (const s of f.gradients) v.push(`gradient: ${s}`);
  for (const s of f.radii) v.push(`corner over 6px: ${s}`);
  const lefts = [...new Set([...f.edges.user, ...f.edges.answer])];
  if (lefts.length > 1) v.push(`entries do not start at one left edge: ${lefts.join(', ')}`);
  const fills = [...new Set([...f.fills.user, ...f.fills.answer])];
  if (fills.length > 1)
    v.push(`user and answer entries are filled differently: ${fills.join(' | ')}`);
  for (const c of new Set(f.ink.user))
    if (c !== f.ink.bakelite) v.push(`user body ink ${c} is not Bakelite`);
  for (const c of new Set(f.ink.answer))
    if (c !== f.ink.operator) v.push(`answer body ink ${c} is not the Operator ink`);
  if (f.ink.bakelite === f.ink.operator)
    v.push('Bakelite and the Operator ink are the same colour');
  for (const s of f.operatorElsewhere) v.push(`Operator ink outside the model's text: ${s}`);
  for (const s of f.modelTextOffInk) v.push(`model text not in the Operator ink: ${s}`);
  const byShape = new Map<string, Set<string>>();
  for (const c of f.cords) byShape.set(c.shape, (byShape.get(c.shape) ?? new Set()).add(c.parts));
  for (const [shape, parts] of byShape)
    if (parts.size > 1)
      v.push(`cord shape ${shape} is drawn ${parts.size} ways: ${[...parts].join(' / ')}`);
  const drawings = new Map<string, string>();
  for (const [shape, parts] of byShape) {
    const p = [...parts][0]!;
    const other = drawings.get(p);
    if (other) v.push(`cord shapes ${other} and ${shape} look the same (${p})`);
    drawings.set(p, shape);
  }
  if (f.marginWidth !== undefined && Math.abs(f.marginWidth - marginExpected) > 1)
    v.push(`margin column is ${f.marginWidth}px, expected ${marginExpected}px`);
  if (lang === 'en' && f.line.chars > 68)
    v.push(`a line of ${f.line.chars} characters: "${f.line.text}"`);
  if (lang === 'ja' && f.line.units > 34)
    v.push(`a line of ${f.line.units} full-width units: "${f.line.text}"`);
  return v;
}

// ---------------------------------------------------------------------------------------------------------
// Lines of prose (Japanese wrapping)

export interface ProseLine {
  /** The block the line belongs to (a paragraph, a list item, a note). */
  block: string;
  /** Lines in that block, and this line's place in it (0 = first). */
  of: number;
  at: number;
  /** Full-width characters count 1, the others 0.5. */
  units: number;
  text: string;
}

export interface Prose {
  lines: ProseLine[];
  /** Blocks that wrap more than once and end on a line of fewer than `scrap` units. */
  scraps: string[];
  /** Lines that start with a character that must not start a line (closing marks, 、。). */
  badStarts: string[];
  /** Elements whose text runs past their own box sideways (a code block scrolls by design and is left out). */
  overflow: string[];
}

/**
 * The visual lines of every piece of text the ledger shows: what people and the model wrote, and the app's own
 * notes. Found by asking the browser where each character was laid out.
 */
export async function proseLines(page: Page, scrap = 6): Promise<Prose> {
  return page.evaluate(
    ([wideSource, min]) => {
      const wide = new RegExp(wideSource as string);
      const out: Prose = { lines: [], scraps: [], badStarts: [], overflow: [] };
      const BLOCK =
        'p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, .fd-note, .fd-ledger__empty';
      const range = document.createRange();
      const roots = document.querySelectorAll(
        '.fd-entry__body, .fd-note, .fd-ledger__empty, .fd-ledger__trim',
      );
      const seen = new Set<Element>();
      const perBlock = new Map<Element, { top: number; text: string }[]>();
      for (const root of roots) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const node = n as Text;
          const parent = node.parentElement;
          if (!parent || parent.closest('pre, .fd-codeblock')) continue;
          const block = parent.closest(BLOCK) ?? root;
          const lines = perBlock.get(block) ?? [];
          perBlock.set(block, lines);
          const text = node.textContent ?? '';
          for (let i = 0; i < text.length; i++) {
            range.setStart(node, i);
            range.setEnd(node, i + 1);
            const rect = range.getClientRects()[0];
            if (!rect || rect.width === 0) continue;
            const last = lines[lines.length - 1];
            if (last && Math.abs(last.top - rect.top) < 4) last.text += text[i];
            else lines.push({ top: rect.top, text: text[i]! });
          }
        }
      }
      const units = (t: string) => [...t].reduce((s, ch) => s + (wide.test(ch) ? 1 : 0.5), 0);
      const NOT_AT_START =
        /^[、。，．,.!?！？：；)\]）】」』〉》〕ー々ゝゞ゛゜ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ]/;
      for (const [block, lines] of perBlock) {
        const name = `${block.tagName.toLowerCase()}${block.className ? '.' + String(block.className).split(' ')[0] : ''}`;
        lines.forEach((l, at) => {
          const t = l.text.trim();
          if (t === '') return;
          out.lines.push({
            block: name,
            of: lines.length,
            at,
            units: units(t),
            text: t.slice(0, 50),
          });
          if (at > 0 && NOT_AT_START.test(t)) out.badStarts.push(`${name}: "${t.slice(0, 20)}"`);
        });
        // A scrap is judged in Japanese text only: an English word or a version number cannot be split.
        if (lines.length > 1 && lines.some((l) => [...l.text].some((ch) => wide.test(ch)))) {
          const t = lines[lines.length - 1]!.text.trim();
          if (units(t) < (min as number)) out.scraps.push(`${name}: "${t}"`);
        }
        seen.add(block);
      }
      for (const e of document.querySelectorAll('.fd-entry__body, .fd-entry__body *, .fd-note')) {
        if (e.closest('pre, .fd-codeblock') || e.tagName === 'PRE') continue;
        if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline')
          out.overflow.push(`${e.tagName.toLowerCase()} ${e.scrollWidth}>${e.clientWidth}`);
      }
      return out;
    },
    [WIDE.source, scrap] as const,
  );
}
