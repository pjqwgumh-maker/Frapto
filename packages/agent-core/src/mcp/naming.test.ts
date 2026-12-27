// SPDX-License-Identifier: Apache-2.0
//
// modelToolName / resolveNames: a server cannot shadow a built-in tool, two tools cannot end up behind one name,
// and the outcome never depends on the order the server listed its tools in.

import { describe, expect, it } from 'vitest';
import type { McpToolDefinition } from './definition.js';
import { MAX_MODEL_TOOL_NAME_CHARS } from './limits.js';
import { modelToolName, resolveNames, SERVER_NAME } from './naming.js';

const d = (serverName: string, toolName: string): McpToolDefinition => ({
  serverName,
  toolName,
  description: '',
  parameters: { type: 'object' },
  sha256: `${serverName}/${toolName}`,
});
const BUILTINS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'grep',
  'glob',
  'list_dir',
]);

describe('SERVER_NAME', () => {
  it('accepts 1 to 24 of [a-z0-9_-] starting with a letter or digit', () => {
    for (const ok of ['a', '0', 'fs', 'my-server_2', 'a'.repeat(24)])
      expect(SERVER_NAME.test(ok), ok).toBe(true);
    for (const bad of ['', 'A', 'a b', '-a', '_a', 'a'.repeat(25), 'é', 'a.b', 'a\n', '\na']) {
      expect(SERVER_NAME.test(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('modelToolName', () => {
  it('is mcp__<server>__<tool>', () => {
    expect(modelToolName('fs', 'read')).toBe('mcp__fs__read');
    expect(modelToolName('my-s_1', 'List-Dir_2')).toBe('mcp__my-s_1__List-Dir_2');
  });
  it('replaces everything outside [A-Za-z0-9_-] with an underscore, once per character', () => {
    expect(modelToolName('fs', 'a.b')).toBe('mcp__fs__a_b');
    expect(modelToolName('fs', 'a b/c')).toBe('mcp__fs__a_b_c');
    expect(modelToolName('fs', '\u65e5\u672c')).toBe('mcp__fs____');
    expect(modelToolName('fs', '\u{1f600}')).toBe('mcp__fs___');
    expect(modelToolName('fs', 'a\u202eb\u0000')).toBe('mcp__fs__a_b_');
    expect(modelToolName('f.s', 'x')).toBe('mcp__f_s__x');
  });
  it('a name of exactly 64 characters is kept, one more is cut with a stable 8-digit hash', () => {
    const room = MAX_MODEL_TOOL_NAME_CHARS - 'mcp__fs__'.length;
    const exact = modelToolName('fs', 'a'.repeat(room));
    expect(exact).toBe(`mcp__fs__${'a'.repeat(room)}`);
    expect(exact.length).toBe(64);
    const over = modelToolName('fs', 'a'.repeat(room + 1));
    expect(over.length).toBe(64);
    expect(over).toMatch(/^mcp__fs__a+_[0-9a-f]{8}$/);
    expect(over).toBe(modelToolName('fs', 'a'.repeat(room + 1)));
    expect(over.slice(0, 56)).toBe(`mcp__fs__${'a'.repeat(46)}_`);
    expect(modelToolName('fs', 'a'.repeat(room + 2))).not.toBe(over);
    // the hash depends on the whole name, not on the kept part
    expect(modelToolName('fs', `${'a'.repeat(room + 1)}x`)).not.toBe(
      modelToolName('fs', `${'a'.repeat(room + 1)}y`),
    );
    expect(modelToolName('fs', `${'a'.repeat(room + 1)}x`).slice(0, 56)).toBe(
      modelToolName('fs', `${'a'.repeat(room + 1)}y`).slice(0, 56),
    );
  });
  it('the cut name is a fixed value (the hash is part of the contract)', () => {
    expect(modelToolName('fs', 'a'.repeat(100))).toBe(`mcp__fs__${'a'.repeat(46)}_6515e466`);
  });
  it('different servers with the same tool name get different model names', () => {
    expect(modelToolName('a', 'read')).not.toBe(modelToolName('b', 'read'));
  });
  it('uppercase and unicode lookalikes are not folded into an existing name', () => {
    expect(modelToolName('fs', 'Read_File')).not.toBe(modelToolName('fs', 'read_file'));
    expect(modelToolName('fs', '\uff52ead_file')).not.toBe(modelToolName('fs', 'read_file'));
    // and none of them can equal a built-in, because of the prefix
    for (const t of ['Read_File', 'read_file', '\uff52ead_file', '../read_file']) {
      expect(BUILTINS.has(modelToolName('fs', t))).toBe(false);
      expect(modelToolName('fs', t).startsWith('mcp__')).toBe(true);
    }
  });
  it('always returns a legal model name, whatever comes in', () => {
    for (const t of [
      '',
      '__proto__',
      'constructor',
      '\u0000',
      'x'.repeat(10_000),
      '\u{1f600}'.repeat(100),
      ' ',
    ]) {
      for (const s of ['fs', '', 'S p', 'x'.repeat(24)]) {
        const n = modelToolName(s, t);
        expect(n, `${s}/${t.slice(0, 8)}`).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
        expect(n.startsWith('mcp__')).toBe(true);
      }
    }
  });
});

describe('resolveNames', () => {
  it('accepts distinct tools under their model names', () => {
    const r = resolveNames([d('fs', 'read'), d('fs', 'write'), d('git', 'read')], new Set());
    expect([...r.accepted.keys()]).toEqual(['mcp__fs__read', 'mcp__fs__write', 'mcp__git__read']);
    expect(r.accepted.get('mcp__git__read')?.serverName).toBe('git');
    expect(r.dropped).toEqual([]);
  });
  it('a tool named like a builtin never shadows it', () => {
    const r = resolveNames([d('fs', 'read_file'), d('fs', 'run_command')], BUILTINS);
    expect([...r.accepted.keys()]).toEqual(['mcp__fs__read_file', 'mcp__fs__run_command']);
    for (const name of r.accepted.keys()) expect(BUILTINS.has(name)).toBe(false);
  });
  it('a model name already taken is dropped as collides_with_existing', () => {
    const r = resolveNames([d('fs', 'read'), d('fs', 'write')], new Set(['mcp__fs__read']));
    expect([...r.accepted.keys()]).toEqual(['mcp__fs__write']);
    expect(r.dropped).toEqual([
      { toolName: 'read', serverName: 'fs', reason: 'collides_with_existing' },
    ]);
  });
  it('taken wins over ambiguous when both apply', () => {
    const r = resolveNames([d('fs', 'a.b'), d('fs', 'a_b')], new Set(['mcp__fs__a_b']));
    expect(r.dropped.map((x) => x.reason)).toEqual([
      'collides_with_existing',
      'collides_with_existing',
    ]);
  });
  it('the taken set is not changed', () => {
    const taken = new Set(['x']);
    resolveNames([d('fs', 'read')], taken);
    expect([...taken]).toEqual(['x']);
  });
  it('two tools that collapse to the same name are both dropped', () => {
    const r = resolveNames([d('fs', 'a.b'), d('fs', 'a_b'), d('fs', 'c')], new Set());
    expect([...r.accepted.keys()]).toEqual(['mcp__fs__c']);
    expect(r.dropped).toEqual([
      { toolName: 'a.b', serverName: 'fs', reason: 'ambiguous' },
      { toolName: 'a_b', serverName: 'fs', reason: 'ambiguous' },
    ]);
  });
  it('the same tool listed twice is ambiguous, and three-way collisions drop all three', () => {
    expect(resolveNames([d('fs', 'x'), d('fs', 'x')], new Set()).dropped).toHaveLength(2);
    const r = resolveNames([d('fs', 'a b'), d('fs', 'a.b'), d('fs', 'a_b')], new Set());
    expect(r.accepted.size).toBe(0);
    expect(r.dropped).toHaveLength(3);
  });
  it('different servers can collide through the separator and are dropped', () => {
    const r = resolveNames([d('a', 'b__c'), d('a__b', 'c')], new Set());
    expect(r.accepted.size).toBe(0);
    expect(r.dropped.map((x) => x.serverName)).toEqual(['a', 'a__b']);
  });
  it('long names that collapse to the same cut name are told apart by the hash, so both stay', () => {
    const r = resolveNames(
      [d('fs', `${'a'.repeat(80)}x`), d('fs', `${'a'.repeat(80)}y`)],
      new Set(),
    );
    expect(r.accepted.size).toBe(2);
  });
  it('__proto__ and constructor are plain names', () => {
    const r = resolveNames(
      [d('fs', '__proto__'), d('fs', 'constructor'), d('fs', 'toString')],
      new Set(),
    );
    expect([...r.accepted.keys()]).toEqual([
      'mcp__fs____proto__',
      'mcp__fs__constructor',
      'mcp__fs__toString',
    ]);
    expect(r.accepted).toBeInstanceOf(Map);
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'mcp__fs__constructor')).toBe(
      false,
    );
    expect(({} as Record<string, unknown>).constructor).toBe(Object);
    // a tool taken-set made of Object.prototype names does not match by inheritance
    const t = resolveNames([d('fs', 'x')], new Set(['constructor', '__proto__', 'toString']));
    expect(t.accepted.size).toBe(1);
  });
  it('the result does not depend on the order of the input', () => {
    const defs = [
      d('b', 'x'),
      d('a', 'y'),
      d('a', 'a.b'),
      d('a', 'a_b'),
      d('c', 'read_file'),
      d('a', 'z'),
      d('a', 'x'),
    ];
    const taken = new Set(['mcp__a__x']);
    const base = JSON.stringify([...resolveNames(defs, taken).accepted], null, 0);
    const baseDropped = JSON.stringify(resolveNames(defs, taken).dropped);
    let seed = 12345;
    for (let i = 0; i < 30; i++) {
      const shuffled = [...defs];
      for (let j = shuffled.length - 1; j > 0; j--) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        const k = seed % (j + 1);
        [shuffled[j], shuffled[k]] = [
          shuffled[k] as McpToolDefinition,
          shuffled[j] as McpToolDefinition,
        ];
      }
      const r = resolveNames(shuffled, taken);
      expect(JSON.stringify([...r.accepted])).toBe(base);
      expect(JSON.stringify(r.dropped)).toBe(baseDropped);
    }
  });
  it('accepted is sorted by model name and dropped by server then tool', () => {
    const r = resolveNames(
      [d('b', 'z'), d('a', 'z'), d('a', 'a'), d('b', 'q.q'), d('b', 'q_q'), d('a', 'q-q')],
      new Set(['mcp__a__q-q']),
    );
    expect([...r.accepted.keys()]).toEqual(['mcp__a__a', 'mcp__a__z', 'mcp__b__z']);
    expect(r.dropped.map((x) => `${x.serverName}/${x.toolName}/${x.reason}`)).toEqual([
      'a/q-q/collides_with_existing',
      'b/q.q/ambiguous',
      'b/q_q/ambiguous',
    ]);
  });
  it('accepted is ordered by the model name, not by the server name', () => {
    // '-' sorts before '_', so mcp__a-b__x comes before mcp__a__x although the server a comes first
    const r = resolveNames([d('a', 'x'), d('a-b', 'x')], new Set());
    expect([...r.accepted.keys()]).toEqual(['mcp__a-b__x', 'mcp__a__x']);
  });
  it('names that differ only in case are ambiguous, and a taken name matches without regard to case', () => {
    const r = resolveNames(
      [d('fs', 'Read_File'), d('fs', 'read_file'), d('fs', 'other')],
      new Set(),
    );
    expect([...r.accepted.keys()]).toEqual(['mcp__fs__other']);
    expect(r.dropped.map((x) => `${x.toolName}/${x.reason}`)).toEqual([
      'Read_File/ambiguous',
      'read_file/ambiguous',
    ]);
    const t = resolveNames([d('fs', 'READ')], new Set(['mcp__fs__read']));
    expect(t.dropped).toEqual([
      { toolName: 'READ', serverName: 'fs', reason: 'collides_with_existing' },
    ]);
    expect(resolveNames([d('fs', 'a'), d('fs', 'b')], new Set(['MCP__FS__C'])).accepted.size).toBe(
      2,
    );
  });
  it('an empty list gives empty results', () => {
    const r = resolveNames([], new Set());
    expect(r.accepted.size).toBe(0);
    expect(r.dropped).toEqual([]);
  });
});
