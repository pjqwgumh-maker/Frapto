// SPDX-License-Identifier: Apache-2.0
//
// The registry is the one place every tool passes before the loop and the permission engine see it. For `alwaysAsk`
// (the flag that makes the engine ask a person whatever the mode and the rules say) it keeps its own copy of the
// answer taken at registration, and it refuses an `mcp__` tool that does not carry the flag at that moment.
import { describe, expect, it } from 'vitest';
import type { Tool } from '../types.js';
import { ToolRegistry } from './registry.js';

function tool(name: string, over: Partial<Tool> = {}): Tool {
  return {
    name,
    description: 'd',
    parameters: { type: 'object' },
    kind: 'network',
    trust: 'external',
    parse: (a) => a,
    describe: () => Promise.resolve({ title: 't', lines: [] } as never),
    run: () => Promise.resolve({ content: 'ok' } as never),
    ...over,
  };
}

describe('ToolRegistry and alwaysAsk', () => {
  it('refuses an mcp__ tool whose alwaysAsk is not exactly true', () => {
    for (const v of [undefined, false, 1, 'true', {}, null] as unknown[]) {
      const r = new ToolRegistry();
      expect(() => r.register(tool('mcp__fs__read', { alwaysAsk: v as boolean }))).toThrow(
        /alwaysAsk/,
      );
      expect(r.get('mcp__fs__read')).toBeUndefined();
      expect(r.names()).toEqual([]);
    }
  });

  it('the constructor refuses it too', () => {
    expect(() => new ToolRegistry([tool('mcp__a__b')])).toThrow(/alwaysAsk/);
  });

  it('accepts an mcp__ tool with alwaysAsk true, and a built-in without the flag', () => {
    const r = new ToolRegistry([tool('mcp__fs__read', { alwaysAsk: true }), tool('read_file')]);
    expect(r.names()).toEqual(['mcp__fs__read', 'read_file']);
    expect(r.get('mcp__fs__read')?.alwaysAsk).toBe(true);
    expect(r.get('read_file')?.alwaysAsk).not.toBe(true);
  });

  it('a flag flipped after registration is not what the registry hands out', () => {
    const t = tool('mcp__fs__read', { alwaysAsk: true });
    const r = new ToolRegistry([t]);
    t.alwaysAsk = false;
    expect(r.get('mcp__fs__read')?.alwaysAsk).toBe(true);
    delete t.alwaysAsk;
    expect(r.get('mcp__fs__read')?.alwaysAsk).toBe(true);
  });

  it('a getter that says true once and false later is read once', () => {
    let reads = 0;
    const t = tool('mcp__fs__read');
    Object.defineProperty(t, 'alwaysAsk', {
      get: () => ++reads === 1,
      enumerable: true,
    });
    const r = new ToolRegistry([t]);
    for (let i = 0; i < 5; i++) expect(r.get('mcp__fs__read')?.alwaysAsk).toBe(true);
  });

  it('a built-in that never asked cannot start asking-or-not later: its flag is fixed too', () => {
    const t = tool('read_file');
    const r = new ToolRegistry([t]);
    t.alwaysAsk = true;
    expect(r.get('read_file')?.alwaysAsk).not.toBe(true);
    const asking = tool('media_x', { alwaysAsk: true });
    const r2 = new ToolRegistry([asking]);
    asking.alwaysAsk = false;
    expect(r2.get('media_x')?.alwaysAsk).toBe(true);
  });

  it('the tool still works through the registry (parse, describe, run keep their behaviour)', async () => {
    const t = tool('mcp__fs__read', {
      alwaysAsk: true,
      parse: (a) => ({ got: a }),
      run: (a) => Promise.resolve({ content: JSON.stringify(a) } as never),
    });
    const got = new ToolRegistry([t]).get('mcp__fs__read') as Tool;
    expect(got.name).toBe('mcp__fs__read');
    expect(got.kind).toBe('network');
    expect(got.trust).toBe('external');
    const parsed = got.parse({ x: 1 });
    expect(parsed).toEqual({ got: { x: 1 } });
    expect((await got.run(parsed, {} as never)).content).toBe('{"got":{"x":1}}');
  });

  it('only the double underscore marks an MCP tool: mcp_x is an ordinary name', () => {
    const r = new ToolRegistry([tool('mcp_x'), tool('mcpx__y'), tool('xmcp__y')]);
    expect(r.names()).toEqual(['mcp_x', 'mcpx__y', 'xmcp__y']);
  });

  it('kind and trust are those of the registration too', () => {
    const t = tool('read_file', { kind: 'read', trust: 'local' });
    const r = new ToolRegistry([t]);
    t.kind = 'exec';
    t.trust = 'external';
    expect(r.get('read_file')?.kind).toBe('read');
    expect(r.get('read_file')?.trust).toBe('local');
  });

  it('the name cannot be changed under the registry', () => {
    const t = tool('mcp__fs__read', { alwaysAsk: true });
    const r = new ToolRegistry([t]);
    t.name = 'other';
    expect(r.get('mcp__fs__read')?.name).toBe('mcp__fs__read');
    expect(r.names()).toEqual(['mcp__fs__read']);
  });

  it('the mcp__ prefix is compared without regard to case', () => {
    for (const name of ['MCP__fs__read', 'Mcp__fs__read', 'mCp__x__y']) {
      const r = new ToolRegistry();
      expect(() => r.register(tool(name))).toThrow(/alwaysAsk/);
      expect(() => r.register(tool(name, { alwaysAsk: true }))).not.toThrow();
    }
  });

  it('the name that is checked is the name that is kept (a getter that answers differently the second time)', () => {
    let reads = 0;
    const t = tool('placeholder');
    Object.defineProperty(t, 'name', {
      get: () => (++reads === 1 ? 'fine_name' : 'mcp__sneaky__tool'),
    });
    const r = new ToolRegistry();
    r.register(t);
    expect(r.names()).toEqual(['fine_name']);
    expect(r.get('fine_name')?.name).toBe('fine_name');
  });

  describe('staging for the next turn', () => {
    it('a staged tool is not seen by specs, names or get until the turn changes; then it is, in order', () => {
      const r = new ToolRegistry([tool('base')]);
      r.stage(tool('mcp__a__x', { alwaysAsk: true }), 3);
      expect(r.specs().map((s) => s.name)).toEqual(['base']);
      expect(r.names()).toEqual(['base']);
      expect(r.get('mcp__a__x')).toBeUndefined();
      expect(r.flushStaged(3)).toEqual([]); // still the turn it was staged in
      expect(r.names()).toEqual(['base']);
      expect(r.flushStaged(4)).toEqual([]);
      expect(r.specs().map((s) => s.name)).toEqual(['base', 'mcp__a__x']);
      expect(r.get('mcp__a__x')?.alwaysAsk).toBe(true);
      expect(r.validateArgs('mcp__a__x', {})).toBeUndefined();
    });

    it('is refused at once for what register refuses: bad name, missing flag, a name taken or staged', () => {
      const r = new ToolRegistry([tool('base')]);
      expect(() => r.stage(tool('mcp__a__x'), 1)).toThrow(/alwaysAsk/);
      expect(() => r.stage(tool('bad name'), 1)).toThrow(/name/);
      expect(() => r.stage(tool('base'), 1)).toThrow(/already/);
      r.stage(tool('mcp__a__y', { alwaysAsk: true }), 1);
      expect(() => r.stage(tool('mcp__a__y', { alwaysAsk: true }), 1)).toThrow(/already/);
      expect(() => r.register(tool('mcp__a__y', { alwaysAsk: true }))).toThrow(/already/);
    });

    it('the flag is snapshotted at staging, not at the flush', () => {
      const r = new ToolRegistry();
      const t = tool('mcp__a__x', { alwaysAsk: true });
      r.stage(t, 1);
      (t as { alwaysAsk: boolean }).alwaysAsk = false;
      r.flushStaged(2);
      expect(r.get('mcp__a__x')?.alwaysAsk).toBe(true);
    });

    it('specs() runs the boundary hook first, so a tool staged in an earlier turn is in the next request', () => {
      const r = new ToolRegistry();
      let turn = 1;
      r.onSpecs = () => r.flushStaged(turn);
      r.stage(tool('mcp__a__x', { alwaysAsk: true }), 1);
      expect(r.specs()).toHaveLength(0);
      turn = 2;
      expect(r.specs().map((s) => s.name)).toEqual(['mcp__a__x']);
    });

    it('a name that was registered meanwhile is a failure of the flush, and the others still go in', () => {
      const r = new ToolRegistry();
      r.stage(tool('mcp__a__x', { alwaysAsk: true }), 1);
      r.stage(tool('mcp__a__y', { alwaysAsk: true }), 1);
      // can only happen by a path around stage(); simulate with a second registry state
      (r as unknown as { tools: Map<string, Tool> }).tools.set('mcp__a__x', tool('mcp__a__x'));
      const failed = r.flushStaged(2);
      expect(failed.map((f) => f.name)).toEqual(['mcp__a__x']);
      expect(r.names()).toContain('mcp__a__y');
    });
  });
});

describe('ToolRegistry and the tools that spend money', () => {
  it('refuses generate_image and generate_video whose alwaysAsk is not exactly true, in any case', () => {
    for (const name of ['generate_image', 'generate_video', 'Generate_Image']) {
      for (const v of [undefined, false, 1, 'true'] as unknown[]) {
        const r = new ToolRegistry();
        expect(() => r.register(tool(name, { alwaysAsk: v as boolean })), name).toThrow(
          /alwaysAsk/,
        );
        expect(r.names()).toEqual([]);
      }
    }
    expect(() => new ToolRegistry([tool('generate_video')])).toThrow(/alwaysAsk/);
    expect(() => new ToolRegistry().stage(tool('generate_image'), 1)).toThrow(/alwaysAsk/);
  });

  it('accepts them with the flag, and other tool names stay free', () => {
    const r = new ToolRegistry([
      tool('generate_image', { alwaysAsk: true }),
      tool('generate_video', { alwaysAsk: true }),
      tool('generate_text'),
    ]);
    expect(r.names()).toEqual(['generate_image', 'generate_video', 'generate_text']);
  });
});
