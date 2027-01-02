// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals, checked on the chat screen's own stylesheet and sources, and the layout rules
// the screen depends on (the ledger needs a definite height; the index folds at 900px).
import { describe, expect, it } from 'vitest';
import css from './chat.css?raw';
import screen from './ChatScreen.tsx?raw';

const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('chat screen design refusals', () => {
  it('no shadow, gradient, capitals, card, bubble or radius', () => {
    const code = strip(css);
    expect(code).not.toMatch(/box-shadow|drop-shadow|text-shadow/i);
    expect(code).not.toMatch(/gradient\s*\(/i);
    expect(code).not.toMatch(/text-transform\s*:\s*(uppercase|capitalize)/i);
    expect(code).not.toMatch(/\.(avatar|bubble|chip|badge|card)\b/i);
    expect(code).not.toMatch(/border-radius/i);
    expect(code).not.toMatch(/text-align\s*:\s*(center|right|end)/i);
  });

  it('the page is as tall as the window and only the ledger scrolls', () => {
    expect(css).toMatch(/\.fd-chat\s*\{[^}]*block-size:\s*100dvh/);
    // A definite height for the ledger: it takes what is left and can shrink to nothing.
    expect(css).toMatch(/\.fd-chat__ledger\s*\{[^}]*flex:\s*1 1 0[^}]*min-block-size:\s*0/);
  });

  it('the index is its own column above 900px and folds above the ledger at 900px or less', () => {
    expect(css).toMatch(/grid-template-columns:\s*var\(--index-col\)\s+minmax\(0,\s*1fr\)/);
    expect(css).toMatch(/@media \(max-width:\s*900px\)/);
  });

  it('no inline style, and no live region of its own (the announcer and the Banner are the only ones)', () => {
    const code = strip(screen);
    expect(code).not.toMatch(/\bstyle=\{|aria-live|role="(status|alert|log)"/);
  });
});
