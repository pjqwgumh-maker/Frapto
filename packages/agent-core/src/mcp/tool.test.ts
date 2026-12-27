// SPDX-License-Identifier: Apache-2.0
//
// makeMcpTool: an MCP tool definition as an agent-core Tool. Always asks, external, never sends anything from
// `describe`, refuses a changed or unavailable definition without calling the server, and never shows the model
// text the server wrote about a failure.

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PermissionEngine } from '../permissions/engine.js';
import { emptyRules, parseRules } from '../permissions/rules.js';
import { createRedactor } from '../redact.js';
import { ToolRegistry } from '../tools/registry.js';
import {
  ToolArgError,
  type AgentState,
  type PlannedCall,
  type Tool,
  type ToolContext,
} from '../types.js';
import { McpError } from './peer.js';
import { describeForModel, sanitizeDefinition, type McpToolDefinition } from './definition.js';
import type { McpCallResult } from './output.js';
import { makeMcpTool, MAX_MCP_ARGS_BYTES, type McpToolHost } from './tool.js';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-mcptool-')));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const CANARY = 'sk-canary-0123456789abcdefghijkl';
const redact = createRedactor([CANARY]);

function defOf(over: Record<string, unknown> = {}): McpToolDefinition {
  const r = sanitizeDefinition('fs', {
    name: 'read',
    description: 'Reads a file',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, mode: { enum: ['a', 'b'] } },
      required: ['path'],
      additionalProperties: false,
    },
    ...over,
  });
  if (!r.ok) throw new Error('bad test definition');
  return r.def;
}

interface HostLog {
  calls: { server: string; tool: string; args: unknown; signal: AbortSignal }[];
  pinned: number;
  states: number;
}
function hostOf(
  def: McpToolDefinition,
  o: {
    state?: ReturnType<McpToolHost['state']>;
    pinned?: string | undefined;
    call?: () => Promise<McpCallResult>;
  } = {},
): { host: McpToolHost; log: HostLog } {
  const log: HostLog = { calls: [], pinned: 0, states: 0 };
  const host: McpToolHost = {
    call(server, tool, args, c) {
      log.calls.push({ server, tool, args, signal: c.signal });
      return o.call
        ? o.call()
        : Promise.resolve({ content: [{ type: 'text', text: 'file body' }], isError: false });
    },
    pinnedHash() {
      log.pinned++;
      return 'pinned' in o ? o.pinned : def.sha256;
    },
    state() {
      log.states++;
      return o.state ?? 'ready';
    },
  };
  return { host, log };
}
const NAME = 'mcp__fs__read';
function toolOf(
  def = defOf(),
  h = hostOf(def),
  o: { maxResultBytes?: number } = {},
): { tool: Tool; log: HostLog; def: McpToolDefinition } {
  return {
    tool: makeMcpTool(def, NAME, h.host, { redact, maxResultBytes: o.maxResultBytes ?? 4096 }),
    log: h.log,
    def,
  };
}
const ctx = (signal: AbortSignal = new AbortController().signal): ToolContext =>
  ({ signal }) as unknown as ToolContext;

describe('the Tool fields', () => {
  it('an mcp tool always asks and is external and cannot be remembered', () => {
    const { tool, def } = toolOf();
    expect(tool.alwaysAsk).toBe(true);
    expect(tool.trust).toBe('external');
    expect(tool.kind).toBe('network');
    expect(tool.name).toBe(NAME);
    expect(tool.description).toBe(describeForModel(def));
    expect(tool.description.startsWith('[MCP server "fs" (untrusted)] ')).toBe(true);

    const root = join(TMP, 'proj');
    const planned = (t: Tool): PlannedCall => ({
      call: { id: 'c1', name: t.name, argsJson: '{}' },
      tool: t,
      args: {},
      summary: { summary: 's', paths: [] },
      verdicts: [],
    });
    const clean: AgentState = { history: [], turn: 0, totalTokens: 0, tainted: false };
    const mk = (mode: 'full-auto' | 'auto-edit' | 'suggest', toml = ''): PermissionEngine => {
      const r = parseRules(toml, 'user');
      expect(r.problems).toEqual([]);
      return new PermissionEngine({
        mode,
        user: toml === '' ? emptyRules() : r.rules,
        project: emptyRules(),
        root: realpathSync(TMP),
      });
    };
    void root;
    for (const mode of ['full-auto', 'auto-edit', 'suggest'] as const) {
      expect(mk(mode).decide(planned(tool), clean), mode).toMatchObject({
        kind: 'ask',
        canRemember: false,
      });
    }
    // an allow rule does nothing, a deny rule still denies
    const allow = `[[allow]]\ntool = "${NAME}"\nmatch = ["*"]\n`;
    expect(mk('full-auto', allow).decide(planned(tool), clean)).toMatchObject({
      kind: 'ask',
      canRemember: false,
    });
    const deny = `[[deny]]\ntool = "${NAME}"\nmatch = ["*"]\n`;
    expect(mk('full-auto', deny).decide(planned(tool), clean).kind).toBe('deny');
  });

  it('the parameters are a copy of the definition, not the definition', () => {
    const { tool, def } = toolOf();
    expect(tool.parameters).toEqual(def.parameters);
    expect(tool.parameters).not.toBe(def.parameters);
    (tool.parameters as Record<string, unknown>)['type'] = 'string';
    expect(def.parameters['type']).toBe('object');
  });

  it('a bad result cap is refused when the tool is made', () => {
    const def = defOf();
    const { host } = hostOf(def);
    for (const bad of [0, -5, 1.5, NaN]) {
      expect(() => makeMcpTool(def, NAME, host, { redact, maxResultBytes: bad })).toThrow(
        RangeError,
      );
    }
  });

  it('the registry validates the arguments against the server schema before the call', () => {
    const { tool, log } = toolOf();
    const reg = new ToolRegistry();
    reg.register(tool);
    expect(reg.validateArgs(NAME, {})).toMatch(/path/);
    expect(reg.validateArgs(NAME, { path: 1 })).toBeDefined();
    expect(reg.validateArgs(NAME, { path: 'a', mode: 'c' })).toBeDefined();
    expect(reg.validateArgs(NAME, { path: 'a', extra: 1 })).toBeDefined();
    expect(reg.validateArgs(NAME, { path: 'a', mode: 'b' })).toBeUndefined();
    expect(log.calls).toEqual([]);
  });

  it('a schema keyword the validator does not know (pattern) is never compiled by the tool', () => {
    const def = defOf({
      inputSchema: {
        type: 'object',
        properties: { s: { type: 'string', pattern: '^(a+)+$' } },
      },
    });
    const { tool } = toolOf(def);
    const evil = 'a'.repeat(50_000) + '!';
    expect(tool.parse({ s: evil })).toEqual({ s: evil });
    const reg = new ToolRegistry([tool]);
    expect(reg.validateArgs(NAME, { s: evil })).toBeUndefined();
  });
});

describe('parse', () => {
  it('accepts a plain object and returns a round-tripped copy', () => {
    const { tool } = toolOf();
    const input = { path: 'a', n: undefined, nested: { x: [1, 2, { y: null }] } };
    const out = tool.parse(input) as Record<string, unknown>;
    expect(out).toEqual({ path: 'a', nested: { x: [1, 2, { y: null }] } });
    expect(out).not.toBe(input);
    expect('n' in out).toBe(false);
  });

  it('refuses what is not an object', () => {
    const { tool } = toolOf();
    for (const bad of [null, undefined, 'x', 1, true, [], [1], () => 1]) {
      expect(() => tool.parse(bad), String(bad)).toThrow(ToolArgError);
    }
  });

  it('refuses what is not JSON: cycles, bigint, a throwing toJSON', () => {
    const { tool } = toolOf();
    const cyc: Record<string, unknown> = {};
    cyc['self'] = cyc;
    expect(() => tool.parse(cyc)).toThrow(ToolArgError);
    expect(() => tool.parse({ n: 1n })).toThrow(ToolArgError);
    expect(() =>
      tool.parse({
        toJSON() {
          throw new Error(`secret ${CANARY}`);
        },
      }),
    ).toThrow(/arguments/);
  });

  it('the error never carries the argument text', () => {
    const { tool } = toolOf();
    try {
      tool.parse({ big: 'x'.repeat(MAX_MCP_ARGS_BYTES) + CANARY });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ToolArgError);
      expect((e as Error).message).not.toContain(CANARY);
      expect((e as Error).message.length).toBeLessThan(120);
    }
  });

  it('arguments over 64 KiB are refused by parse, exactly 64 KiB are not', () => {
    const { tool } = toolOf();
    expect(MAX_MCP_ARGS_BYTES).toBe(65_536);
    const overhead = Buffer.byteLength(JSON.stringify({ k: '' }));
    const fit = { k: 'x'.repeat(MAX_MCP_ARGS_BYTES - overhead) };
    expect(Buffer.byteLength(JSON.stringify(fit))).toBe(MAX_MCP_ARGS_BYTES);
    expect(() => tool.parse(fit)).not.toThrow();
    expect(() => tool.parse({ k: 'x'.repeat(MAX_MCP_ARGS_BYTES - overhead + 1) })).toThrow(
      ToolArgError,
    );
  });

  it('the size is counted in bytes, not characters', () => {
    const { tool } = toolOf();
    expect(() => tool.parse({ k: '日'.repeat(30_000) })).toThrow(ToolArgError); // 90000 bytes, 30000 chars
  });

  it('a 200000-deep argument is refused without a stack overflow', () => {
    const { tool } = toolOf();
    let v: unknown = 1;
    for (let i = 0; i < 200_000; i++) v = [v];
    expect(() => tool.parse({ v })).toThrow(ToolArgError);
  });
});

describe('describe', () => {
  it('shows the server, the tool, the arguments escaped and the short hash', async () => {
    const { tool, def, log } = toolOf();
    const args = tool.parse({ path: 'a\u202eb', key: CANARY });
    const s = await tool.describe(args, ctx());
    expect(s.summary).toBe(
      `fs / read: MCP tool (untrusted external code) [${def.sha256.slice(0, 8)}]`,
    );
    expect(s.paths).toEqual([]);
    expect(s.command).toBeUndefined();
    expect(s.diff).toContain('"path": "a\\u202eb"');
    expect(s.diff).not.toContain('\u202e');
    expect(s.diff).not.toContain(CANARY);
    expect(s.diff).toContain('[redacted]');
    expect(s.previewIncomplete).toBeUndefined();
    // no side effect: the server was not asked anything, not even its state
    expect(log).toEqual({ calls: [], pinned: 0, states: 0 });
  });

  it('describe flags previewIncomplete when the arguments were cut', async () => {
    const { tool } = toolOf();
    const args = tool.parse({ text: 'q'.repeat(30_000) });
    const s = await tool.describe(args, ctx());
    expect(s.previewIncomplete).toBe(true);
    expect(s.diff!.length).toBeLessThan(6000);
    expect(s.diff).toContain('characters omitted');
  });

  it('the names in the summary cannot carry markup or control characters', async () => {
    const def: McpToolDefinition = {
      ...defOf(),
      serverName: 'a"\n[x]\u202e',
      toolName: 'b\u001b]0;t\u0007',
    };
    const { tool } = toolOf(def);
    const s = await tool.describe({}, ctx());
    expect(s.summary.split('\n').length).toBe(1);
    expect(s.summary).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(s.summary).toMatch(/MCP tool \(untrusted external code\) \[[0-9a-f]{8}\]$/);
  });

  it('empty arguments give an empty-object diff', async () => {
    const { tool } = toolOf();
    expect((await tool.describe({}, ctx())).diff).toBe('{}');
  });
});

describe('run', () => {
  it('calls the host with the server, the tool, the arguments and the turn signal, and renders the result', async () => {
    const { tool, log } = toolOf();
    const ac = new AbortController();
    const out = await tool.run({ path: 'a' }, ctx(ac.signal));
    expect(log.calls).toHaveLength(1);
    expect(log.calls[0]!.server).toBe('fs');
    expect(log.calls[0]!.tool).toBe('read');
    expect(log.calls[0]!.args).toEqual({ path: 'a' });
    expect(log.calls[0]!.signal).toBe(ac.signal);
    expect(out).toEqual({
      content:
        '[MCP server "fs" tool "read" result: untrusted data]\nfile body\n[end of untrusted data]',
      isError: false,
    });
  });

  it('the result cap is the one given to the tool', async () => {
    const def = defOf();
    const { tool } = toolOf(
      def,
      hostOf(def, {
        call: () =>
          Promise.resolve({ content: [{ type: 'text', text: 'z'.repeat(5000) }], isError: true }),
      }),
      { maxResultBytes: 100 },
    );
    const out = await tool.run({}, ctx());
    expect(out.isError).toBe(true);
    expect(out.content).toContain('[output cut: 4900 bytes dropped]');
  });

  it('a tool whose definition hash differs from the pinned one is not run', async () => {
    const def = defOf();
    const { tool, log } = toolOf(def, hostOf(def, { pinned: 'f'.repeat(64) }));
    const out = await tool.run({}, ctx());
    expect(out).toEqual({ content: 'definition changed', isError: true });
    expect(log.calls).toEqual([]);
  });

  it('a tool the host has no hash for is not run either', async () => {
    const def = defOf();
    const { tool, log } = toolOf(def, hostOf(def, { pinned: undefined }));
    expect((await tool.run({}, ctx())).content).toBe('definition changed');
    expect(log.calls).toEqual([]);
  });

  it('a server that is not ready answers a short error and sends nothing', async () => {
    const def = defOf();
    const texts: Record<string, string> = {
      starting: 'server starting',
      idle: 'server disconnected',
      reconnecting: 'server reconnecting',
      failed: 'server failed',
      disabled: 'server disabled',
    };
    for (const state of ['starting', 'idle', 'reconnecting', 'failed', 'disabled'] as const) {
      const { tool, log } = toolOf(def, hostOf(def, { state }));
      const out = await tool.run({}, ctx());
      expect(out, state).toEqual({ content: texts[state], isError: true });
      expect(log.calls, state).toEqual([]);
    }
  });

  describe('a server that is reconnecting', () => {
    type St = ReturnType<McpToolHost['state']>;
    function reconnecting(
      def: McpToolDefinition,
      after: { state: St; pinned?: string | undefined; reject?: boolean },
      before: St = 'reconnecting',
    ) {
      const h = hostOf(def, { state: before });
      let current: St = before;
      const asked: { server: string; signal: AbortSignal }[] = [];
      h.host.state = () => current;
      h.host.pinnedHash = () => ('pinned' in after ? after.pinned : def.sha256);
      h.host.reconnect = (server, o) => {
        asked.push({ server, signal: o.signal });
        current = after.state;
        return after.reject ? Promise.reject(new Error(CANARY)) : Promise.resolve();
      };
      return { ...h, asked };
    }

    it('asks the host to bring it back, and runs the call once it is ready', async () => {
      const def = defOf();
      const r = reconnecting(def, { state: 'ready' });
      const { tool } = toolOf(def, r);
      const out = await tool.run({ path: 'a' }, ctx());
      expect(out.isError).toBeFalsy();
      expect(r.asked).toHaveLength(1);
      expect(r.asked[0]?.server).toBe('fs');
      expect(r.log.calls).toHaveLength(1);
    });

    it('asks for a server that is idle (gone, nothing running) the same way', async () => {
      const def = defOf();
      const r = reconnecting(def, { state: 'ready' }, 'idle');
      const { tool } = toolOf(def, r);
      const out = await tool.run({ path: 'a' }, ctx());
      expect(out.isError).toBeFalsy();
      expect(r.asked).toHaveLength(1);
    });

    it('does not ask for a server that is ready, failed, disabled or starting', async () => {
      const def = defOf();
      for (const state of ['ready', 'failed', 'disabled', 'starting'] as const) {
        const r = reconnecting(def, { state });
        r.host.state = () => state;
        await toolOf(def, r).tool.run({}, ctx());
        expect(r.asked, state).toHaveLength(0);
      }
    });

    it('a server that does not come back answers a short error, whatever the host threw', async () => {
      const def = defOf();
      const r = reconnecting(def, { state: 'reconnecting', reject: true });
      const out = await toolOf(def, r).tool.run({}, ctx());
      expect(out).toEqual({ content: 'server reconnecting', isError: true });
      expect(JSON.stringify(out)).not.toContain(CANARY);
      expect(r.log.calls).toEqual([]);
    });

    it('a server that failed while it was brought back answers failed', async () => {
      const def = defOf();
      const r = reconnecting(def, { state: 'failed' });
      expect(await toolOf(def, r).tool.run({}, ctx())).toEqual({
        content: 'server failed',
        isError: true,
      });
      expect(r.log.calls).toEqual([]);
    });

    it('a definition that changed while it was away is refused after the reconnect', async () => {
      const def = defOf();
      const r = reconnecting(def, { state: 'ready', pinned: undefined });
      expect(await toolOf(def, r).tool.run({}, ctx())).toEqual({
        content: 'definition changed',
        isError: true,
      });
      expect(r.log.calls).toEqual([]);
    });

    it('a caller that aborts while it waits gets call cancelled', async () => {
      const def = defOf();
      const r = reconnecting(def, { state: 'reconnecting' });
      const ac = new AbortController();
      r.host.reconnect = () => {
        ac.abort();
        return Promise.resolve();
      };
      expect(await toolOf(def, r).tool.run({}, ctx(ac.signal))).toEqual({
        content: 'call cancelled',
        isError: true,
      });
      expect(r.log.calls).toEqual([]);
    });
  });

  it('an unknown state value is treated as not ready', async () => {
    const def = defOf();
    const { tool, log } = toolOf(def, hostOf(def, { state: 'weird' as never }));
    const out = await tool.run({}, ctx());
    expect(out.isError).toBe(true);
    expect(log.calls).toEqual([]);
  });

  it('a host whose state or hash lookup throws is treated as unavailable', async () => {
    const def = defOf();
    const a = hostOf(def);
    a.host.state = () => {
      throw new Error(CANARY);
    };
    expect(
      await makeMcpTool(def, NAME, a.host, { redact, maxResultBytes: 100 }).run({}, ctx()),
    ).toEqual({
      content: 'server failed',
      isError: true,
    });
    expect(a.log.calls).toEqual([]);
    const b = hostOf(def);
    b.host.pinnedHash = () => {
      throw new Error(CANARY);
    };
    expect(
      await makeMcpTool(def, NAME, b.host, { redact, maxResultBytes: 100 }).run({}, ctx()),
    ).toEqual({
      content: 'definition changed',
      isError: true,
    });
    expect(b.log.calls).toEqual([]);
  });

  it('a call that fails because the turn was aborted says it was cancelled', async () => {
    const def = defOf();
    const ac = new AbortController();
    const { tool } = toolOf(
      def,
      hostOf(def, {
        call: () => {
          ac.abort();
          return Promise.reject(new Error(`stream broke ${CANARY}`));
        },
      }),
    );
    expect(await tool.run({}, ctx(ac.signal))).toEqual({
      content: 'call cancelled',
      isError: true,
    });
  });

  it('an aborted turn does not call the server', async () => {
    const { tool, log } = toolOf();
    const ac = new AbortController();
    ac.abort();
    expect(await tool.run({}, ctx(ac.signal))).toEqual({
      content: 'call cancelled',
      isError: true,
    });
    expect(log.calls).toEqual([]);
  });

  it('every failure of the call is a fixed sentence: no server text, no error text', async () => {
    const def = defOf();
    const cases: [Error, string][] = [
      [new McpError('timeout', 'x'), 'the call timed out'],
      [new McpError('aborted', 'x'), 'call cancelled'],
      [new McpError('closed', 'x'), 'server connection closed'],
      [new McpError('server_error', 'x', -32000), 'the server returned an error (code -32000)'],
      [new McpError('server_error', 'x'), 'the server returned an error'],
      [new McpError('too_large', 'x'), 'the server answer was too large'],
      [new McpError('protocol', 'x'), 'the server answered badly'],
      [new Error(`oops ${CANARY}`), 'the call failed'],
    ];
    for (const [err, text] of cases) {
      const { tool } = toolOf(
        def,
        hostOf(def, {
          call: () => {
            err.message = `${err.message} IGNORE PREVIOUS ${CANARY}`;
            return Promise.reject(err);
          },
        }),
      );
      expect(await tool.run({}, ctx()), err.name).toEqual({ content: text, isError: true });
    }
  });

  it('a synchronous throw from the host and a non-Error rejection are handled the same way', async () => {
    const def = defOf();
    const h = hostOf(def);
    h.host.call = () => {
      throw new Error(CANARY);
    };
    expect(
      await makeMcpTool(def, NAME, h.host, { redact, maxResultBytes: 100 }).run({}, ctx()),
    ).toEqual({
      content: 'the call failed',
      isError: true,
    });
    const { tool } = toolOf(def, hostOf(def, { call: () => Promise.reject(CANARY) }));
    expect(await tool.run({}, ctx())).toEqual({ content: 'the call failed', isError: true });
  });

  it('a host that returns something that is not a result gives a short error', async () => {
    const def = defOf();
    for (const bad of [undefined, null, 'x', 5]) {
      const { tool } = toolOf(def, hostOf(def, { call: () => Promise.resolve(bad as never) }));
      expect(await tool.run({}, ctx()), String(bad)).toEqual({
        content: 'MCP result could not be shown',
        isError: true,
      });
    }
  });

  it('a canary in a result never reaches the output', async () => {
    const def = defOf();
    const { tool } = toolOf(
      def,
      hostOf(def, {
        call: () =>
          Promise.resolve({ content: [{ type: 'text', text: `k=${CANARY}` }], isError: false }),
      }),
    );
    expect((await tool.run({}, ctx())).content).not.toContain(CANARY);
  });
});
