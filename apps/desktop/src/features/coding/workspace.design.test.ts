// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals, checked on the workspace entry's own stylesheet and sources.
import { describe, expect, it } from 'vitest';
import css from './workspace.css?raw';

const sources = import.meta.glob(
  ['./WorkspaceGate.tsx', './TrustNote.tsx', './FolderLine.tsx', './useWorkspaces.ts'],
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>;

const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('workspace entry design refusals', () => {
  it('finds its stylesheet and its sources', () => {
    expect(css).toContain('.fd-ws');
    expect(Object.keys(sources).sort()).toEqual([
      './FolderLine.tsx',
      './TrustNote.tsx',
      './WorkspaceGate.tsx',
      './useWorkspaces.ts',
    ]);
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
  it("the operator ink is not used here (it is for the model's words only)", () => {
    expect(strip(css)).not.toMatch(/--operator/);
  });
  it('Mono is used for paths only, and the path wraps instead of widening the page', () => {
    const code = strip(css);
    expect(code).toMatch(/\.fd-ws__path[^{]*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(code).toMatch(/\.fd-ws__path[^{]*\{[^}]*font-family:\s*var\(--font-mono\)/);
    expect((code.match(/--font-mono/g) ?? []).length).toBe(1);
  });
  it('forced colours keep the row edges and the state shapes', () => {
    expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*\.fd-ws__row/);
    expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*\.fd-trust__shape/);
  });
  it('no inline style, no live region, no HTML injection, no link, no field', () => {
    for (const [file, text] of Object.entries(sources)) {
      const code = strip(text);
      expect(code, file).not.toMatch(/\bstyle=\{|aria-live|role="(status|alert|log)"/);
      expect(code, file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|\beval\(|new Function/);
      expect(code, file).not.toMatch(/\bhref=|<a\b|<input|<textarea|<select|contentEditable/i);
      expect(code, file).not.toMatch(/trust\.grant|trustGrant|grantTrust|['"]node:|child_process/);
    }
  });
});
