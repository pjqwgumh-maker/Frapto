// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals, checked on the past-conversation stylesheet and sources.
import { describe, expect, it } from 'vitest';
import css from './sessions.css?raw';

const sources = import.meta.glob(
  [
    './SessionIndex.tsx',
    './useSessionList.ts',
    './PastExchanges.tsx',
    './WorkspacePanel.tsx',
    './useFolderTrust.ts',
  ],
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>;

const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('past conversations design refusals', () => {
  it('finds its stylesheet and its sources', () => {
    expect(css).toContain('.fd-ix');
    expect(Object.keys(sources)).toHaveLength(5);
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
  it('the operator ink is the model text only; Mono is tool output only', () => {
    const code = strip(css);
    expect((code.match(/--operator/g) ?? []).length).toBe(1);
    expect(code).toMatch(/\.fd-past__text[^{]*\{[^}]*color:\s*var\(--operator\)/);
    expect((code.match(/--font-mono/g) ?? []).length).toBe(1);
  });
  it('forced colours keep the stub edges and the result marks', () => {
    expect(css).toMatch(/@media \(forced-colors: active\)[\s\S]*\.fd-ix__item/);
  });
  it('no inline style, no live region, no HTML injection, no link, no field, no trust grant', () => {
    for (const [file, text] of Object.entries(sources)) {
      const code = strip(text);
      expect(code, file).not.toMatch(/\bstyle=\{|aria-live|role="(status|alert|log)"/);
      expect(code, file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|\beval\(|new Function/);
      expect(code, file).not.toMatch(/\bhref=|<a\b|<input|<textarea|<select|contentEditable/i);
      expect(code, file).not.toMatch(/trust\.grant|trustGrant|grantTrust|['"]node:|child_process/);
    }
  });
});
