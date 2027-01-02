// SPDX-License-Identifier: Apache-2.0
//
// Test helpers for the design primitives: a small CSS reader (rules with their @-rule context and their
// declarations) and the WCAG contrast arithmetic. The design checks read the real stylesheets as text, so
// a rule that breaks the design plan (a shadow, a gradient, a bubble, Operator ink on the wrong text) fails
// a test without a browser.

export interface CssRule {
  selector: string;
  /** Enclosing at-rules, outermost first, e.g. `@media (prefers-reduced-motion: reduce)`. */
  at: string[];
  decls: { prop: string; value: string }[];
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function declsOf(body: string): CssRule['decls'] {
  const out: CssRule['decls'] = [];
  for (const part of body.split(';')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    const prop = part.slice(0, i).trim().toLowerCase();
    const value = part
      .slice(i + 1)
      .trim()
      .replace(/\s+/g, ' ');
    if (prop) out.push({ prop, value });
  }
  return out;
}

/** Every style rule of `css`, nested ones (inside @media, @supports, @keyframes) flattened with their context. */
export function parseCss(css: string, at: string[] = []): CssRule[] {
  const text = stripComments(css);
  const rules: CssRule[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{', i);
    if (open < 0) break;
    const head = text.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === '{') depth++;
      else if (text[j] === '}') depth--;
      j++;
    }
    const body = text.slice(open + 1, j - 1);
    if (head.startsWith('@')) {
      if (/^@(media|supports|layer|container|keyframes)/.test(head)) {
        rules.push(...parseCss(body, [...at, head.replace(/\s+/g, ' ')]));
      } else if (!/^@(import|charset|namespace)/.test(head)) {
        rules.push({ selector: head, at, decls: declsOf(body) });
      }
    } else if (head) {
      rules.push({ selector: head.replace(/\s+/g, ' '), at, decls: declsOf(body) });
    }
    i = j;
  }
  return rules;
}

export function declarations(rules: CssRule[], selector: string): CssRule['decls'] {
  return rules.filter((r) => r.selector === selector).flatMap((r) => r.decls);
}

/** The value of a custom property in the first rule with exactly this selector, e.g. (':root', '--bakelite'). */
export function customProperty(
  rules: CssRule[],
  selector: string,
  name: string,
): string | undefined {
  return declarations(rules, selector).find((d) => d.prop === name)?.value;
}

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`not a #rrggbb colour: ${hex}`);
  const n = parseInt(m[1]!, 16);
  return (
    0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255)
  );
}

/** WCAG 2 contrast ratio of two #rrggbb colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}
