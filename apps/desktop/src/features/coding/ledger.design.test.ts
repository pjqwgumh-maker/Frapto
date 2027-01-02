// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals, checked on the ledger stylesheet and sources (Phase 4b T15).
import { describe, expect, it } from 'vitest';
import css from './ledger.css?raw';

const sources = import.meta.glob(['./Ledger.tsx', './ToolEntry.tsx', './ledgerModel.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('ledger design refusals', () => {
  it('finds its stylesheet and its sources', () => {
    expect(css).toContain('.fd-work');
    expect(Object.keys(sources)).toHaveLength(3);
  });
  it('no shadow, gradient, capitals, card, bubble or radius above 6px', () => {
    const code = strip(css);
    expect(code).not.toMatch(/box-shadow|drop-shadow|text-shadow/i);
    expect(code).not.toMatch(/gradient\s*\(/i);
    expect(code).not.toMatch(/text-transform\s*:\s*(uppercase|capitalize)/i);
    expect(code).not.toMatch(/\.(avatar|bubble|chip|badge|card)\b/i);
    for (const m of code.matchAll(/border-radius\s*:\s*([^;}]+)/gi))
      expect(m[1], 'a radius other than the ledger one').toMatch(/^(var\(--radius\)|[0-6]px|0)$/);
  });
  it('nothing is centred or right aligned by text-align', () => {
    expect(strip(css)).not.toMatch(/text-align\s*:\s*(center|right|end)/i);
  });
  it('the operator ink is the model box only', () => {
    const code = strip(css);
    expect((code.match(/--operator/g) ?? []).length).toBe(1);
    expect(code).toMatch(/\.fd-work__model-t[^{]*\{[^}]*color:\s*var\(--operator\)/);
  });
  it('Mono is asked for by class on paths, commands and output only', () => {
    const code = strip(sources['./ToolEntry.tsx'] ?? '');
    const uses = [...code.matchAll(/className="([^"]*fr-mono[^"]*)"/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/fd-work__(out-line|path|cmd)/);
    expect(strip(css)).not.toMatch(/--font-mono/);
  });
  it('forced colours keep the rules and the fold', () => {
    expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*\.fd-work__fold/);
  });
  it('no inline style, no live region, no HTML injection, no link, no field, no auto-approval', () => {
    for (const [file, text] of Object.entries(sources)) {
      const code = strip(text);
      expect(code, file).not.toMatch(/\bstyle=\{|aria-live|role="(status|alert|log)"/);
      expect(code, file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|\beval\(|new Function/);
      expect(code, file).not.toMatch(/\bhref=|<a\b|<input|<textarea|<select|contentEditable/i);
      expect(code, file).not.toMatch(
        /\.decide\(|autoApprove|approveAll|['"]force['"]|restoreOutsidePaths/,
      );
    }
  });
});
