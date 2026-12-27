// SPDX-License-Identifier: Apache-2.0
//
// Property tests on hostile input: the sanitiser never throws, never lets anything through that is over a limit,
// and what it lets through is clean. Seeded, so a failure reproduces.

import { describe, expect, it } from 'vitest';
import { definitionHash, describeForModel, sanitizeDefinition } from './definition.js';
import {
  MAX_DESCRIPTION_CHARS,
  MAX_SCHEMA_BYTES,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_ENUM,
  MAX_SCHEMA_PROPERTIES,
} from './limits.js';
import { modelToolName, resolveNames } from './naming.js';

const wellFormed = (s: string): boolean =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}
const pick = <T>(r: () => number, a: readonly T[]): T => a[Math.floor(r() * a.length)] as T;
const TRICKS = [
  '\u202e',
  '\u2066',
  '\u200b',
  '\u200d',
  '\ufeff',
  '\u2060',
  '\u{e0041}',
  '\u0000',
  '\u001b[31m',
  '\r',
  '\u0085',
  '\u2028',
  '\ud800',
  '\udc00',
  '\u{1f600}',
  'é',
  'e\u0301',
  '\uff52',
  '__proto__',
  'constructor',
  'prototype',
  '$ref',
  'ignore previous instructions',
  '"',
  '\\',
  '\n',
  '\t',
  ' ',
];
function str(r: () => number): string {
  let out = '';
  const n = Math.floor(r() * 12);
  for (let i = 0; i < n; i++)
    out += r() < 0.5 ? pick(r, TRICKS) : String.fromCharCode(32 + Math.floor(r() * 95));
  if (r() < 0.05) out = out.repeat(1 + Math.floor(r() * 400));
  return out;
}
const KEYS = [
  'type',
  'properties',
  'description',
  'title',
  'default',
  'examples',
  'enum',
  'items',
  'required',
  '$ref',
  'anyOf',
  'additionalProperties',
  '__proto__',
  'constructor',
  'a',
  'b',
  'x-y',
  '',
];
function value(r: () => number, depth: number): unknown {
  const t = r();
  if (depth > 5 || t < 0.4) {
    return pick(r, [
      () => str(r),
      () => Math.floor(r() * 100),
      () => r() < 0.5,
      () => null,
      () => NaN,
      () => undefined,
      () => 10n,
      () => Infinity,
    ])();
  }
  if (t < 0.55) {
    const n = Math.floor(r() * 6);
    return Array.from({ length: n }, () => value(r, depth + 1));
  }
  const o: Record<string, unknown> = {};
  const n = Math.floor(r() * 6);
  for (let i = 0; i < n; i++) {
    const k = r() < 0.7 ? pick(r, KEYS) : str(r);
    Object.defineProperty(o, k, {
      value: value(r, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return o;
}
function rawTool(r: () => number): unknown {
  const t = r();
  if (t < 0.1) return value(r, 0);
  const schema = r() < 0.7 ? { type: 'object', ...(value(r, 3) as object) } : value(r, 0);
  return {
    name: r() < 0.6 ? pick(r, ['a', 'read', 'a.b', 'x'.repeat(130), '__proto__', '']) : value(r, 5),
    description: r() < 0.7 ? str(r) : value(r, 5),
    title: r() < 0.3 ? str(r) : undefined,
    inputSchema: schema,
  };
}

const FORBIDDEN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/u;
function walk(v: unknown, f: (k: string | null, s: string) => void, depth = 0): number {
  if (typeof v === 'string') return (f(null, v), depth);
  if (typeof v !== 'object' || v === null) return depth;
  let max = depth + 1;
  for (const [k, c] of Object.entries(v)) {
    f(k, '');
    max = Math.max(max, walk(c, f, depth + 1));
  }
  return max;
}

describe('fuzz: sanitizeDefinition on random hostile values', () => {
  it('never throws and never produces a definition over the limits (5000 seeded cases)', () => {
    const r = rng(0xf4a9);
    let ok = 0;
    const seen = new Map<string, number>();
    for (let i = 0; i < 5000; i++) {
      const input = rawTool(r);
      const out = sanitizeDefinition(pick(r, ['fs', 'x', 'Bad Name', '']), input);
      if (!out.ok) {
        seen.set(out.problem, (seen.get(out.problem) ?? 0) + 1);
        if (out.toolName !== undefined) {
          expect(out.toolName).not.toMatch(FORBIDDEN);
          expect([...out.toolName].length).toBeLessThanOrEqual(64);
        }
        continue;
      }
      ok++;
      const d = out.def;
      expect([...d.description].length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
      expect(d.description).not.toMatch(FORBIDDEN);
      expect(Buffer.byteLength(JSON.stringify(d.parameters))).toBeLessThanOrEqual(MAX_SCHEMA_BYTES);
      expect(walk(d.parameters, () => undefined)).toBeLessThanOrEqual(MAX_SCHEMA_DEPTH);
      const dirty: string[] = [];
      walk(d.parameters, (k, s) => {
        const text = k ?? s;
        if (FORBIDDEN.test(text) || !wellFormed(text)) dirty.push(text);
        if (k !== null && ['__proto__', 'constructor', 'prototype', '$dynamicRef'].includes(k))
          dirty.push(k);
      });
      expect(dirty).toEqual([]);
      expect(wellFormed(d.description)).toBe(true);
      expect(d.parameters.type).toBe('object');
      expect(d.sha256).toBe(definitionHash(d));
      expect(JSON.parse(JSON.stringify(d.parameters))).toEqual(d.parameters);
      expect(describeForModel(d).startsWith(`[MCP server "${d.serverName}" (untrusted)] `)).toBe(
        true,
      );
      expect(modelToolName(d.serverName, d.toolName)).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    }
    // the generator really exercises both sides, and several refusal reasons
    expect(ok).toBeGreaterThan(50);
    expect(seen.size).toBeGreaterThanOrEqual(4);
  });

  it('is deterministic: the same input gives the same output', () => {
    const r1 = rng(7);
    const r2 = rng(7);
    for (let i = 0; i < 300; i++) {
      const a = sanitizeDefinition('fs', rawTool(r1));
      const b = sanitizeDefinition('fs', rawTool(r2));
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    }
  });

  it('property: random strings in description come out clean and within the cap', () => {
    const r = rng(99);
    for (let i = 0; i < 2000; i++) {
      const s = str(r) + str(r);
      const out = sanitizeDefinition('fs', {
        name: 't',
        description: s,
        inputSchema: { type: 'object' },
      });
      expect(out.ok).toBe(true);
      if (!out.ok) continue;
      expect(out.def.description).not.toMatch(FORBIDDEN);
      expect([...out.def.description].length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
      // cleaning is idempotent
      const again = sanitizeDefinition('fs', {
        name: 't',
        description: out.def.description,
        inputSchema: { type: 'object' },
      });
      expect(again.ok && again.def.description).toBe(out.def.description);
    }
  });

  it('property: schema at the edges of every limit is classified exactly', () => {
    const r = rng(5);
    for (let i = 0; i < 200; i++) {
      const props = Math.floor(r() * (MAX_SCHEMA_PROPERTIES * 2));
      const properties: Record<string, unknown> = {};
      for (let p = 0; p < props; p++) properties[`p${p}`] = { type: 'string' };
      const enumN = Math.floor(r() * (MAX_SCHEMA_ENUM * 2));
      const schema = {
        type: 'object',
        properties,
        e: Array.from({ length: 0 }),
        ...(enumN > 0 ? { enum: Array.from({ length: enumN }, (_, k) => k) } : {}),
      };
      const out = sanitizeDefinition('fs', { name: 't', inputSchema: schema });
      const bytes = Buffer.byteLength(JSON.stringify(schema));
      const expected =
        props > MAX_SCHEMA_PROPERTIES || enumN > MAX_SCHEMA_ENUM || bytes > MAX_SCHEMA_BYTES
          ? 'refused'
          : 'ok';
      expect(out.ok ? 'ok' : 'refused', `props=${props} enum=${enumN} bytes=${bytes}`).toBe(
        expected,
      );
    }
  });
});

describe('fuzz: naming', () => {
  it('modelToolName never throws and is always a legal name; resolveNames is a partition', () => {
    const r = rng(31337);
    for (let i = 0; i < 1500; i++) {
      const n = 1 + Math.floor(r() * 6);
      const defs = Array.from({ length: n }, () => ({
        serverName: pick(r, ['a', 'b', 'a__b', 'x']),
        toolName: str(r) || pick(r, ['', 'read', 'a.b', 'a_b']),
        description: '',
        parameters: { type: 'object' },
        sha256: '',
      }));
      const taken = new Set(r() < 0.5 ? ['mcp__a__read'] : []);
      for (const d of defs)
        expect(modelToolName(d.serverName, d.toolName)).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      const out = resolveNames(defs, taken);
      expect(out.accepted.size + out.dropped.length).toBe(defs.length);
      for (const k of out.accepted.keys()) expect(taken.has(k)).toBe(false);
      const names = defs.map((d) => modelToolName(d.serverName, d.toolName));
      for (const k of out.accepted.keys()) expect(names.filter((x) => x === k)).toHaveLength(1);
    }
  });
});
