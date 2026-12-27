// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CHARS_PER_TOKEN,
  createDisplay,
  createRedactor,
  estimateChars,
  TOOL_RESULT_END_OPEN,
  TOOL_RESULT_OPEN,
  UNTRUSTED_DATA_RULE,
  wrapToolResult,
} from './browser.js';
import { pickBoundary } from './untrusted.js';

const here = dirname(fileURLToPath(import.meta.url));

/** Every file reachable from `entry` by relative imports / re-exports (static, dynamic, `import type`). */
function reachable(entry: string): Map<string, string> {
  const seen = new Map<string, string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    const src = readFileSync(file, 'utf8');
    seen.set(file, src);
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*'(\.[^']*)'/g)) {
      queue.push(resolve(dirname(file), m[1]!.replace(/\.js$/, '.ts')));
    }
  }
  return seen;
}

describe('@frapto/agent-core/browser', () => {
  it('imports nothing from node:* or relay-client, transitively', () => {
    const files = reachable(resolve(here, 'browser.ts'));
    expect(files.size).toBeGreaterThan(3);
    for (const [file, src] of files) {
      const bare = [...src.matchAll(/(?:from|import)\s*\(?\s*'([^.'][^']*)'/g)].map((m) => m[1]!);
      expect(bare, file).toEqual([]); // no package or builtin import at all
      expect(src, file).not.toMatch(/\b(Buffer|process)\./);
      expect(src, file).not.toMatch(/\brequire\(/);
    }
  });

  it('exports the redactor and the untrusted wrapper', () => {
    expect(typeof createRedactor).toBe('function');
    expect(typeof createDisplay).toBe('function');
    expect(UNTRUSTED_DATA_RULE).toContain(TOOL_RESULT_OPEN);
    expect(UNTRUSTED_DATA_RULE).toContain(TOOL_RESULT_END_OPEN);
    expect(estimateChars('abcdefgh')).toBe(2);
    expect(estimateChars('')).toBe(0);
  });

  it('wrapToolResult still picks a boundary absent from the content', () => {
    const first = 'aaaaaaaa';
    const hex = Buffer.from(first).toString('hex');
    const queue = [Uint8Array.from(Buffer.from(first)), Uint8Array.from(Buffer.from('bbbbbbbb'))];
    const b = pickBoundary(`x ${hex} y`, () => queue.shift()!);
    expect(b).toBe(Buffer.from('bbbbbbbb').toString('hex'));
    const wrapped = wrapToolResult('read file', 'id\n1', `body ${hex}`, false, b);
    expect(
      wrapped.startsWith(`${TOOL_RESULT_OPEN}name=read_file id=id_1 status=ok boundary=${b}`),
    ).toBe(true);
    expect(wrapped.endsWith(`\n${TOOL_RESULT_END_OPEN}${b}]`)).toBe(true);
    expect(pickBoundary('plain')).toMatch(/^[0-9a-f]{16}$/);
  });

  it('createRedactor.add(Secret-like) hides the value and its base64/hex forms', () => {
    const value = 'frl_0123456789abcdefghij';
    const redact = createRedactor([]);
    redact.add({ reveal: () => value });
    const b64 = Buffer.from(value).toString('base64').replace(/=+$/, '');
    const hex = Buffer.from(value).toString('hex');
    const out = redact(`a ${value} b ${b64} c ${hex} d ${encodeURIComponent(value)}`);
    expect(out).not.toContain(value);
    expect(out).not.toContain(b64);
    expect(out).not.toContain(hex);
    expect(out).toContain('[redacted]');
  });

  it('redacts base64 of a CJK secret at every byte alignment', () => {
    const value = 'パスワード-0123456789';
    const redact = createRedactor([value]);
    for (let pad = 0; pad < 3; pad++) {
      const b64 = Buffer.from('x'.repeat(pad) + value).toString('base64');
      const out = redact(`k=${b64}`);
      expect(out, `pad ${pad}`).toContain('[redacted]');
      expect(out, `pad ${pad}`).not.toContain(b64.slice(4, 12));
    }
  });

  it('keeps a header name to the safe set, 128 characters, and never empty', () => {
    const b = '0123456789abcdef';
    const header = (name: string, id = 'i'): string =>
      wrapToolResult(name, id, 'x', false, b).split('\n')[0]!;
    expect(header('a-b.c:d_e')).toContain('name=a-b.c:d_e id=');
    expect(header('a b\nc/d')).toContain('name=a_b_c_d id=');
    expect(header('n'.repeat(200))).toContain(`name=${'n'.repeat(128)} id=`);
    expect(header('n'.repeat(128))).toContain(`name=${'n'.repeat(128)} id=`);
    expect(header('')).toContain('name=_ id=');
    expect(header('x', '')).toContain('id=_ status=');
  });

  it('estimateChars rounds up and is zero for nothing', () => {
    expect(estimateChars(1)).toBe(1);
    expect(estimateChars(CHARS_PER_TOKEN)).toBe(1);
    expect(estimateChars(CHARS_PER_TOKEN + 1)).toBe(2);
    expect(estimateChars(0)).toBe(0);
    expect(estimateChars(-3)).toBe(0);
    expect(estimateChars('a'.repeat(CHARS_PER_TOKEN * 3 + 1))).toBe(4);
  });
});
