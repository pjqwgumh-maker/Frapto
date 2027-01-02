// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals, checked on the diff display stylesheet and sources (Phase 4b T17).
import { describe, expect, it } from 'vitest';
import css from './diff.css?raw';

const sources = import.meta.glob(['./DiffView.tsx', './ChangeRail.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('diff display design refusals', () => {
  it('finds its stylesheet and its sources', () => {
    expect(css).toContain('.fd-diff');
    expect(css).toContain('.fd-rail');
    expect(Object.keys(sources)).toHaveLength(2);
  });
  it('no shadow, gradient, capitals, card, bubble or radius above 6px', () => {
    const code = strip(css);
    expect(code).not.toMatch(/box-shadow|drop-shadow|text-shadow/i);
    expect(code).not.toMatch(/gradient\s*\(/i);
    expect(code).not.toMatch(/text-transform\s*:\s*(uppercase|capitalize)/i);
    expect(code).not.toMatch(/\.(avatar|bubble|chip|badge|card)\b/i);
    for (const m of code.matchAll(/border-radius\s*:\s*([^;}]+)/gi))
      expect(m[1]).toMatch(/^(var\(--radius\)|[0-6]px|0)$/);
  });
  it('nothing is centred or right aligned by text-align', () => {
    expect(strip(css)).not.toMatch(/text-align\s*:\s*(center|right|end)/i);
  });
  it('the flag has a dashed edge and forced colours keep it', () => {
    expect(css).toMatch(/\.fd-diff__flag[^{]*\{[^}]*dashed/);
    expect(css).toMatch(/@media \(forced-colors: active\)/);
  });
  it('Mono is asked for by class on paths only', () => {
    for (const [file, text] of Object.entries(sources)) {
      const uses = [...strip(text).matchAll(/className="([^"]*fr-mono[^"]*)"/g)].map((m) => m[1]);
      for (const u of uses) expect(u, file).toMatch(/__(path|file-path|name)|path/);
    }
    expect(strip(css)).not.toMatch(/--font-mono/);
  });
  it('no inline style, live region, HTML injection, link, field or auto-approval', () => {
    for (const [file, text] of Object.entries(sources)) {
      const code = strip(text);
      expect(code, file).not.toMatch(/\bstyle=\{|aria-live|role="(status|alert|log)"/);
      expect(code, file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|\beval\(|new Function/);
      expect(code, file).not.toMatch(/\bhref=|<a\b|<input|<textarea|<select|contentEditable/i);
      expect(code, file).not.toMatch(/\.decide\(|autoApprove|approveAll/);
    }
  });
});
