// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals, checked on the undo stylesheet and sources (Phase 4b T18).
import { describe, expect, it } from 'vitest';
import css from './undo.css?raw';

const sources = import.meta.glob(['./UndoPanel.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const model = import.meta.glob(['../../coding/undoModel.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('undo design refusals', () => {
  it('finds its stylesheet and its sources', () => {
    expect(css).toContain('.fd-undo');
    expect(Object.keys(sources)).toHaveLength(1);
    expect(Object.keys(model)).toHaveLength(1);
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
  it('forced colours keep the edges', () => {
    expect(css).toMatch(/@media \(forced-colors: active\)/);
    expect(css).toMatch(/dashed/);
  });
  it('no inline style, live region, HTML injection, link, field or auto-approval', () => {
    for (const [file, text] of Object.entries(sources)) {
      const code = strip(text);
      expect(code, file).not.toMatch(/\bstyle=\{|aria-live|role="(status|alert|log)"/);
      expect(code, file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|\beval\(|new Function/);
      expect(code, file).not.toMatch(/\bhref=|<a\b|<input|<textarea|<select|contentEditable/i);
      expect(code, file).not.toMatch(/\.decide\(|autoApprove|approveAll|confirmAll|selectAll/);
    }
  });
  it('the panel and the model have no force, overwrite or outside-restore request', () => {
    for (const [file, text] of [...Object.entries(sources), ...Object.entries(model)]) {
      const code = strip(text);
      expect(code, file).not.toMatch(
        /force\s*:\s*true|restoreOutsidePaths\s*:\s*\[|forceRequest|outsideRequest/,
      );
    }
  });
});
