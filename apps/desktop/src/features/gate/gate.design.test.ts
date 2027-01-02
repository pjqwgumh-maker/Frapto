// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals, checked on the gate's own stylesheet and sources (the ledger's are in
// src/ui/design.test.ts, which reads only src/ui).
import { describe, expect, it } from 'vitest';
import css from './gate.css?raw';

const sources = import.meta.glob(['./*.tsx', '!./*.test.tsx', '!./testkit.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('gate design refusals', () => {
  it('finds its stylesheet and its screens', () => {
    expect(css).toContain('.fd-gate');
    expect(Object.keys(sources).sort()).toEqual(
      expect.arrayContaining(['./AuthFailed.tsx', './GateFrame.tsx', './RelayMissing.tsx']),
    );
  });

  it('no shadow, gradient, capitals, card, bubble or radius above 6px', () => {
    const code = strip(css);
    expect(code).not.toMatch(/box-shadow|drop-shadow|text-shadow/i);
    expect(code).not.toMatch(/gradient\s*\(/i);
    expect(code).not.toMatch(/text-transform\s*:\s*(uppercase|capitalize)/i);
    expect(code).not.toMatch(/\.(avatar|bubble|chip|badge|card)\b/i);
    for (const m of code.matchAll(/border-radius\s*:\s*([^;}]+)/gi))
      expect(m[1], 'a radius other than the ledger one').toMatch(/^var\(--radius\)$/);
  });

  it('everything is left aligned: nothing is centred or right aligned by text-align', () => {
    expect(strip(css)).not.toMatch(/text-align\s*:\s*(center|right|end)/i);
  });

  it('no inline style and no role that would make a second live region', () => {
    for (const [file, text] of Object.entries(sources)) {
      expect(strip(text), file).not.toMatch(/\bstyle=\{|aria-live|role="(status|alert|log)"/);
    }
  });

  it('the page is one column: the margin column then one text column, with the ledger widths', () => {
    expect(css).toMatch(/grid-template-columns:\s*var\(--margin-col\)\s+minmax\(0,\s*1fr\)/);
    expect(css).toMatch(/max-inline-size:\s*var\(--measure-en\)/);
    expect(css).toMatch(/max-inline-size:\s*var\(--measure-ja\)/);
  });

  it('the command to type is kept in one piece, not broken at its hyphen', () => {
    expect(strip(css)).toMatch(/\.fd-gate__command\s*\{[^}]*white-space:\s*nowrap/);
    expect(sources['./RelayMissing.tsx']).toContain('fd-gate__command');
  });
});
