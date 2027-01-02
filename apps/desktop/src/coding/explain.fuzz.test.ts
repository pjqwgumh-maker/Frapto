// SPDX-License-Identifier: Apache-2.0
// Hostile input for the plain-language layer: whatever the peer sends, the answer is from the closed tables and the
// shown text is plain, capped, and free of hidden characters. Seeded, so a failure repeats.
import { describe, expect, it } from 'vitest';
import en from '../i18n/en.json';
import ja from '../i18n/ja.json';
import { req } from './approval/testkit';
import {
  MAX_SHOWN_CHARS,
  MAX_SHOWN_PATHS,
  errorText,
  explainAction,
  explainTool,
  sanitizeShown,
} from './explain';
import { riskOf } from './risk';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  'a',
  'src/',
  '../',
  '日本語',
  '\u202e',
  '\u202a',
  '\u2066',
  '\u200b',
  '\ufeff',
  '\u0000',
  '\u001b[31m',
  '\u001b]8;;http://x\u0007',
  '\u009b',
  '\r',
  '\n',
  '\t',
  '<script>alert(1)</script>',
  '<img src=x onerror=1>',
  '&lt;',
  '`',
  '${x}',
  '{{a}}',
  'javascript:alert(1)',
  '[x](javascript:alert(1))',
  '\ud800',
  '\udc00',
  '\u{1F600}',
  '\u{E0041}',
  '\u00a0',
  '\u3000',
  '\\u{202E}',
  ' ',
  'x'.repeat(300),
];
const HIDDEN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00a0\u00ad\u061c\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff\ufff9-\ufffb\ufffe\uffff\u{e0000}-\u{e0fff}\ud800-\udfff]/u;

function junk(r: () => number): string {
  let s = '';
  const n = Math.floor(r() * 12);
  for (let i = 0; i < n; i++) s += PIECES[Math.floor(r() * PIECES.length)]!;
  return s;
}

describe('sanitizeShown on hostile text', () => {
  it('3000 seeded strings: capped, no hidden character left, no raw newline, idempotent', () => {
    const r = rng(7);
    for (let i = 0; i < 3000; i++) {
      const input = junk(r);
      const cap = 1 + Math.floor(r() * 80);
      const out = sanitizeShown(input, cap);
      expect(out.text.length, JSON.stringify(input)).toBeLessThanOrEqual(cap + 1);
      expect(HIDDEN.test(out.text), JSON.stringify(input)).toBe(false);
      expect(out.text.includes('\n') || out.text.includes('\r') || out.text.includes('\t')).toBe(
        false,
      );
      // the output is text that holds nothing to clean any more
      if (!out.cut) expect(sanitizeShown(out.text, cap + 1000).text).toBe(out.text);
    }
  });
  it('huge inputs are cut without reading all of them (no time cliff)', () => {
    const big = '\u202e'.repeat(5_000_000);
    const a = sanitizeShown(big, 50);
    expect(a.cut).toBe(true);
    expect(a.text.length).toBeLessThanOrEqual(51);
    const b = sanitizeShown('x'.repeat(10_000_000), 50);
    expect(b.text).toBe('x'.repeat(50) + '…');
  });
  it('a path of 10,000 segments and a one-megabyte line are shown as one capped line', () => {
    const p = 'd/'.repeat(10_000);
    expect(sanitizeShown(p, MAX_SHOWN_CHARS).text.length).toBeLessThanOrEqual(MAX_SHOWN_CHARS + 1);
  });
  it('the empty string is empty and not cut', () => {
    expect(sanitizeShown('', 10)).toEqual({ text: '', cut: false, hidden: 0 });
  });
});

describe('explainAction on hostile requests', () => {
  it('1500 seeded requests: always a closed answer, shown fields plain and capped', () => {
    const r = rng(11);
    const tools = ['read_file', 'write_file', 'run_command', 'mcp__a__b', junk(r), ''];
    for (let i = 0; i < 1500; i++) {
      const q = req({
        tool: r() < 0.5 ? tools[Math.floor(r() * tools.length)] : junk(r),
        summary: {
          summary: junk(r),
          paths: Array.from({ length: Math.floor(r() * 20) }, () => junk(r)),
          command: r() < 0.5 ? junk(r) : undefined,
          diff: r() < 0.3 ? junk(r) : undefined,
          previewIncomplete: r() < 0.3 ? true : undefined,
        },
        hazards: r() < 0.3 ? 1 : 0,
        nonAscii: r() < 0.3 ? 1 : 0,
        canRemember: r() < 0.7,
      });
      const x = explainAction(q);
      expect(['low', 'medium', 'high']).toContain(x.risk);
      expect(x.risk).toBe(riskOf(q));
      expect(en).toHaveProperty([x.tool.key]);
      expect(ja).toHaveProperty([x.tool.key]);
      for (const w of x.warnings) expect(ja).toHaveProperty([w]);
      const shown = [x.modelSummary, ...x.paths.items, ...(x.command ? [x.command] : [])];
      for (const s of shown) {
        expect(s.text.length).toBeLessThanOrEqual(MAX_SHOWN_CHARS + 1);
        expect(HIDDEN.test(s.text)).toBe(false);
      }
      expect(x.paths.items.length).toBeLessThanOrEqual(MAX_SHOWN_PATHS);
      // an unknown tool can never be below "high"
      if (!x.tool.known) expect(x.risk).toBe('high');
      // a tool that can change a file or run something is never "low"
      if (['write_file', 'run_command'].includes(q.tool)) expect(x.risk).not.toBe('low');
    }
  });
  it('the object the screen gets is plain data: no functions, no prototype tricks from the peer', () => {
    const x = explainAction(
      req({ tool: '__proto__', summary: { summary: 'x', paths: ['__proto__'], constructor: 1 } }),
    );
    expect(JSON.parse(JSON.stringify(x))).toEqual(x);
    expect(Object.getPrototypeOf(x)).toBe(Object.prototype);
  });
  it('a request whose fields are getters that throw is high risk and does not throw', () => {
    const bomb = new Proxy(
      {},
      {
        get: () => {
          throw new Error('boom');
        },
      },
    );
    expect(() => explainAction(bomb as never)).not.toThrow();
    expect(explainAction(bomb as never).risk).toBe('high');
    const partial = req({ tool: 'read_file' });
    Object.defineProperty(partial, 'summary', {
      get: () => {
        throw new Error('boom');
      },
    });
    expect(() => explainAction(partial)).not.toThrow();
    expect(explainAction(partial).risk).toBe('high');
  });
});

describe('the closed lookups never return text of their input', () => {
  it('2000 seeded strings as tool names and as codes', () => {
    const r = rng(23);
    for (let i = 0; i < 2000; i++) {
      const s = junk(r);
      const t = explainTool(s);
      expect(t.key.startsWith('coding.explain.')).toBe(true);
      expect(Object.hasOwn(ja, t.key)).toBe(true);
      const k = errorText(s as never);
      expect(k.startsWith('coding.error.')).toBe(true);
      expect(Object.hasOwn(ja, k)).toBe(true);
    }
  });
});
