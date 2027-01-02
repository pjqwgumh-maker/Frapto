// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals and the safety rules of the request field and the mode picker, checked on their stylesheets and sources
// (Phase 4b T19).
import { describe, expect, it } from 'vitest';
import codingCss from './composer.coding.css?raw';
import modeCss from './mode.css?raw';

const sources = import.meta.glob(['./Composer.tsx', './ModePicker.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const logic = import.meta.glob(['../../coding/draftText.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('composer and mode design refusals', () => {
  it('finds its stylesheets and sources', () => {
    expect(codingCss).toContain('.fd-ccomp__mode');
    expect(modeCss).toContain('.fd-mode');
    expect(Object.keys(sources).sort()).toEqual(['./Composer.tsx', './ModePicker.tsx']);
    expect(Object.keys(logic)).toHaveLength(1);
  });
  for (const [name, css] of [
    ['composer.coding.css', codingCss],
    ['mode.css', modeCss],
  ] as const) {
    it(`${name}: no shadow, gradient, capitals, card, bubble, animation or radius above the ledger one`, () => {
      const code = strip(css);
      expect(code).not.toMatch(/box-shadow|drop-shadow|text-shadow/i);
      expect(code).not.toMatch(/gradient\s*\(/i);
      expect(code).not.toMatch(/text-transform\s*:\s*(uppercase|capitalize)/i);
      expect(code).not.toMatch(/\.(avatar|bubble|chip|badge|card)\b/i);
      expect(code).not.toMatch(/\banimation\b|@keyframes|\btransition\b/i);
      for (const m of code.matchAll(/border-radius\s*:\s*([^;}]+)/gi))
        expect(m[1]).toMatch(/^(var\(--radius\)|[0-6]px|0)$/);
    });
    it(`${name}: left aligned, and the forced-colours edges are kept`, () => {
      expect(strip(css)).not.toMatch(/text-align\s*:\s*(center|right|end)/i);
      expect(css).toMatch(/@media \(forced-colors: active\)/);
    });
  }
  it('no inline style, HTML injection, link, storage, network or auto-approval in the sources', () => {
    for (const [file, text] of [...Object.entries(sources), ...Object.entries(logic)]) {
      const code = strip(text);
      expect(code, file).not.toMatch(
        /\bstyle=\{|dangerouslySetInnerHTML|innerHTML|\beval\(|new Function/,
      );
      expect(code, file).not.toMatch(/\bhref=|<a\b|<select\b/i);
      expect(code, file).not.toMatch(
        /localStorage|sessionStorage|indexedDB|document\.cookie|fetch\(|invoke\(/,
      );
      expect(code, file).not.toMatch(/\.decide\(|autoApprove|approveAll|confirmAll/);
    }
  });
  it('there is no path to the strongest mode or to trust in the page code (strings and keys)', () => {
    for (const [file, text] of Object.entries(sources)) {
      const code = strip(text);
      expect(code, file).not.toMatch(/full[-_ ]?auto|trust\.grant|trustGrant|confirmFullAuto/i);
    }
  });
  it('ModePicker offers exactly the two selectable modes', () => {
    const code = strip(sources['./ModePicker.tsx']!);
    expect(code).toMatch(
      /SELECTABLE_MODES: readonly SelectableMode\[\] = \['suggest', 'auto-edit'\]/,
    );
  });
});
