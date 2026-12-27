// SPDX-License-Identifier: Apache-2.0
//
// McpClient against an in-memory server: the handshake, paging, calls, cancellation, closing.

import { describe, expect, it } from 'vitest';
import { fakeClock } from '../clock.testkit.js';
import { resolveNames, sanitizeDefinition } from './index.js';
import { McpClient, McpError, MCP_ACCEPTED_VERSIONS, MCP_PROTOCOL_VERSION } from './client.js';
import { MAX_DEFINITIONS_BYTES, MAX_LIST_PAGES, MAX_TOOLS_PER_SERVER } from './limits.js';
import { memTransport, settle, type MemTransport } from './transport.testkit.js';

type Json = Record<string, unknown>;

interface Script {
  initialize?: (m: Json) => Json | undefined;
  list?: (cursor: string | undefined, page: number) => Json | undefined;
  call?: (name: string, args: unknown, m: Json) => Json | undefined;
  /** requests that get no answer */
  silent?: Set<string>;
}

const INIT_OK = {
  protocolVersion: MCP_PROTOCOL_VERSION,
  capabilities: { tools: { listChanged: true } },
  serverInfo: { name: 'fake', version: '1.0.0' },
};

/** A quick server: answers each request the client writes, through a microtask. */
function serve(mem: MemTransport, s: Script = {}): void {
  let page = 0;
  mem.onWrite = (m) => {
    if (m['id'] === undefined || typeof m['method'] !== 'string') return;
    const params = (m['params'] ?? {}) as Json;
    let out: Json | undefined;
    switch (m['method']) {
      case 'initialize':
        out = s.initialize ? s.initialize(m) : { result: INIT_OK };
        break;
      case 'tools/list':
        out = s.list
          ? s.list(params['cursor'] as string | undefined, page++)
          : { result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } };
        break;
      case 'tools/call':
        out = s.call
          ? s.call(params['name'] as string, params['arguments'], m)
          : { result: { content: [{ type: 'text', text: 'hi' }] } };
        break;
      case 'ping':
        out = { result: {} };
        break;
    }
    if (out === undefined || s.silent?.has(m['method'] as string)) return;
    queueMicrotask(() => mem.push({ jsonrpc: '2.0', id: m['id'], ...out }));
  };
}

function setup(s: Script = {}, o: Partial<ConstructorParameters<typeof McpClient>[0]> = {}) {
  const mem = memTransport();
  const clock = fakeClock(0);
  serve(mem, s);
  const client = new McpClient({
    transport: mem.transport,
    clientName: 'frapto',
    clientVersion: '9.8.7',
    startupTimeoutMs: 20_000,
    callTimeoutMs: 60_000,
    maxResultBytes: 262_144,
    clock,
    ...o,
  });
  return { mem, clock, client };
}
const ready = async (s: Script = {}, o = {}) => {
  const t = setup(s, o);
  await t.client.initialize();
  return t;
};
const A = () => new AbortController();

describe('constants', () => {
  it('speak 2025-06-18 and accept it and 2025-03-26', () => {
    expect(MCP_PROTOCOL_VERSION).toBe('2025-06-18');
    expect([...MCP_ACCEPTED_VERSIONS]).toEqual(['2025-06-18', '2025-03-26']);
  });
});

describe('initialize', () => {
  it('sends empty capabilities and notifications/initialized after the answer, not before', async () => {
    const t = setup();
    const p = t.client.initialize();
    expect(t.mem.sent()).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'frapto', version: '9.8.7' },
        },
      },
    ]);
    const info = await p;
    expect(info).toEqual({
      serverName: 'fake',
      serverVersion: '1.0.0',
      protocolVersion: '2025-06-18',
    });
    expect(t.mem.sent().map((m) => m['method'])).toEqual([
      'initialize',
      'notifications/initialized',
    ]);
    expect(t.mem.last()).toEqual({ jsonrpc: '2.0', method: 'notifications/initialized' });
  });

  it('accepts the older version the server answers with', async () => {
    const t = setup({
      initialize: () => ({ result: { ...INIT_OK, protocolVersion: '2025-03-26' } }),
    });
    expect((await t.client.initialize()).protocolVersion).toBe('2025-03-26');
  });

  it('an unsupported protocolVersion is refused, nothing is sent after, and the connection is closed', async () => {
    for (const v of ['2024-11-05', '2099-01-01', '', 5, null, undefined, ['2025-06-18']]) {
      const t = setup({ initialize: () => ({ result: { ...INIT_OK, protocolVersion: v } }) });
      await expect(t.client.initialize(), String(v)).rejects.toMatchObject({ code: 'protocol' });
      expect(t.mem.sentOf('notifications/initialized')).toEqual([]);
      expect(t.mem.closeCalls).toBe(1);
      await expect(t.client.listTools()).rejects.toMatchObject({ code: 'closed' });
    }
  });

  it('the refusal does not carry the version text of the server', async () => {
    const t = setup({
      initialize: () => ({ result: { ...INIT_OK, protocolVersion: 'CANARY-VERSION' } }),
    });
    const e = (await t.client.initialize().catch((x: unknown) => x)) as McpError;
    expect(e.message).not.toContain('CANARY');
  });

  it('the server name and version are cleaned (control, bidi, invisible) and cut', async () => {
    const t = setup({
      initialize: () => ({
        result: {
          ...INIT_OK,
          serverInfo: { name: `a\u001b[31mb\u202ec\u200bd\n${'x'.repeat(500)}`, version: 12 },
        },
      }),
    });
    const info = await t.client.initialize();
    expect(info.serverName.startsWith('a[31mbcd xxx')).toBe(true);
    expect([...info.serverName].length).toBeLessThanOrEqual(64);
    expect(info.serverName).not.toMatch(/[\u001b\u202e\u200b\n]/);
    expect(info.serverVersion).toBe('');
  });

  it('missing or odd serverInfo and capabilities are tolerated (empty names); a result without them still negotiates', async () => {
    const t = setup({ initialize: () => ({ result: { protocolVersion: '2025-06-18' } }) });
    expect(await t.client.initialize()).toEqual({
      serverName: '',
      serverVersion: '',
      protocolVersion: '2025-06-18',
    });
  });

  it('times out after startupTimeoutMs without a cancel notification, and closes', async () => {
    const t = setup({ silent: new Set(['initialize']) });
    const r = t.client.initialize().catch((e: unknown) => e as McpError);
    await t.clock.advance(19_999);
    expect(t.mem.closeCalls).toBe(0);
    await t.clock.advance(1);
    expect(((await r) as McpError).code).toBe('timeout');
    expect(t.mem.sentOf('notifications/cancelled')).toEqual([]);
    expect(t.mem.closeCalls).toBe(1);
  });

  it('an abort during initialize rejects with aborted and closes, with no cancel', async () => {
    const t = setup({ silent: new Set(['initialize']) });
    const ac = A();
    const r = t.client.initialize(ac.signal).catch((e: unknown) => e as McpError);
    ac.abort();
    expect(((await r) as McpError).code).toBe('aborted');
    expect(t.mem.sentOf('notifications/cancelled')).toEqual([]);
    expect(t.mem.closeCalls).toBe(1);
  });

  it('an error answer is server_error and closes', async () => {
    const t = setup({ initialize: () => ({ error: { code: -32000, message: 'no' } }) });
    await expect(t.client.initialize()).rejects.toMatchObject({
      code: 'server_error',
      rpcCode: -32000,
    });
    expect(t.mem.closeCalls).toBe(1);
  });

  it('twice is a protocol error that does not disturb the first; calls before it are refused', async () => {
    const t = setup();
    await expect(t.client.listTools()).rejects.toMatchObject({ code: 'protocol' });
    await expect(t.client.callTool('a', {}, { signal: A().signal })).rejects.toMatchObject({
      code: 'protocol',
    });
    const first = t.client.initialize();
    await expect(t.client.initialize()).rejects.toMatchObject({ code: 'protocol' });
    await first;
    await expect(t.client.initialize()).rejects.toMatchObject({ code: 'protocol' });
    expect(t.mem.sentOf('initialize')).toHaveLength(1);
    expect(t.mem.closeCalls).toBe(0);
  });

  it('exposes what the server declared, as booleans', async () => {
    const t = await ready({
      initialize: () => ({
        result: { ...INIT_OK, capabilities: { tools: { listChanged: false }, resources: {} } },
      }),
    });
    expect(t.client.capabilities).toEqual({ tools: true, toolsListChanged: false });
    const u = await ready({
      initialize: () => ({ result: { ...INIT_OK, capabilities: { tools: 5 } } }),
    });
    expect(u.client.capabilities).toEqual({ tools: false, toolsListChanged: false });
    const v = await ready({ initialize: () => ({ result: { ...INIT_OK, capabilities: 'x' } }) });
    expect(v.client.capabilities).toEqual({ tools: false, toolsListChanged: false });
  });
});

describe('listTools', () => {
  const tool = (n: number): Json => ({ name: `t${n}`, inputSchema: { type: 'object' } });

  it('follows nextCursor and returns every tool in order', async () => {
    const seen: (string | undefined)[] = [];
    const t = await ready({
      list: (cursor) => {
        seen.push(cursor);
        if (cursor === undefined)
          return { result: { tools: [tool(1), tool(2)], nextCursor: 'c2' } };
        if (cursor === 'c2') return { result: { tools: [tool(3)], nextCursor: 'c3' } };
        return { result: { tools: [tool(4)] } };
      },
    });
    const r = await t.client.listTools();
    expect(r.raw.map((x) => (x as Json)['name'])).toEqual(['t1', 't2', 't3', 't4']);
    expect(r.truncated).toBe(false);
    expect(seen).toEqual([undefined, 'c2', 'c3']);
    // the first request carries no cursor at all
    expect((t.mem.sentOf('tools/list')[0] as Json)['params']).toEqual({});
    expect((t.mem.sentOf('tools/list')[1] as Json)['params']).toEqual({ cursor: 'c2' });
  });

  it('with an allow list only the allowed tools are kept and counted, however late they are listed', async () => {
    const t = await ready({
      list: () => ({ result: { tools: Array.from({ length: 100 }, (_, i) => tool(i)) } }),
    });
    const r = await t.client.listTools(undefined, { allow: new Set(['t80', 't99', 'nope']) });
    expect(r.raw.map((x) => (x as Json)['name'])).toEqual(['t80', 't99']);
    expect(r.truncated).toBe(false);
  });

  it('stops after 10 pages with truncated=true, and exactly 10 pages is not truncated', async () => {
    let n = 0;
    const t = await ready({
      list: () => ({ result: { tools: [tool(n++)], nextCursor: `c${n}` } }),
    });
    const r = await t.client.listTools();
    expect(MAX_LIST_PAGES).toBe(10);
    expect(t.mem.sentOf('tools/list')).toHaveLength(10);
    expect(r.raw).toHaveLength(10);
    expect(r.truncated).toBe(true);

    const u = await ready({
      list: (_c, page) =>
        page < 9
          ? { result: { tools: [tool(page)], nextCursor: `c${page}` } }
          : { result: { tools: [tool(9)] } },
    });
    const r2 = await u.client.listTools();
    expect(r2.raw).toHaveLength(10);
    expect(r2.truncated).toBe(false);
  });

  it('a repeated cursor still ends at the page cap', async () => {
    const t = await ready({ list: () => ({ result: { tools: [], nextCursor: 'same' } }) });
    const r = await t.client.listTools();
    expect(t.mem.sentOf('tools/list')).toHaveLength(10);
    expect(r.truncated).toBe(true);
  });

  it('a cursor that is not a short non-empty string ends the listing as truncated', async () => {
    for (const bad of ['', 5, {}, ['a'], 'x'.repeat(4097), null]) {
      const t = await ready({ list: () => ({ result: { tools: [tool(1)], nextCursor: bad } }) });
      const r = await t.client.listTools();
      expect(r.raw, JSON.stringify(bad)).toHaveLength(1);
      expect(r.truncated, JSON.stringify(bad)).toBe(bad !== null);
      expect(t.mem.sentOf('tools/list'), JSON.stringify(bad)).toHaveLength(1);
    }
  });

  it('keeps at most MAX_TOOLS_PER_SERVER tools and says so', async () => {
    const t = await ready({
      list: () => ({ result: { tools: Array.from({ length: 100 }, (_, i) => tool(i)) } }),
    });
    const r = await t.client.listTools();
    expect(r.raw).toHaveLength(MAX_TOOLS_PER_SERVER);
    expect(r.truncated).toBe(true);
    expect((r.raw[63] as Json)['name']).toBe('t63');
    const exact = await ready({
      list: () => ({ result: { tools: Array.from({ length: 64 }, (_, i) => tool(i)) } }),
    });
    const r2 = await exact.client.listTools();
    expect(r2.raw).toHaveLength(64);
    expect(r2.truncated).toBe(false);
  });

  it('one huge tool is skipped and marked, and the tools after it are kept (review M3)', async () => {
    const huge: Json = { name: 'huge', description: 'd'.repeat(300_000), inputSchema: {} };
    for (const tools of [
      [huge, tool(1), tool(2)],
      [tool(0), huge, tool(2)],
    ]) {
      const t = await ready({ list: () => ({ result: { tools } }) });
      const r = await t.client.listTools();
      expect(r.truncated).toBe(true);
      expect(r.raw.map((x) => (x as Json)['name'])).toEqual(
        tools.filter((x) => x !== huge).map((x) => (x as Json)['name']),
      );
    }
  });

  it('keeps the tools that fit in MAX_DEFINITIONS_BYTES (as JSON) and says so', async () => {
    const big = (i: number): Json => ({
      name: `b${i}`,
      description: 'd'.repeat(60_000),
      inputSchema: { type: 'object' },
    });
    const t = await ready({
      list: () => ({ result: { tools: [big(0), big(1), big(2), big(3), big(4), big(5)] } }),
    });
    const r = await t.client.listTools();
    expect(r.truncated).toBe(true);
    expect(r.raw.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(r.raw))).toBeLessThanOrEqual(MAX_DEFINITIONS_BYTES);
    expect(r.raw.length).toBe(4);
    // exactly MAX_DEFINITIONS_BYTES fits, one byte more does not
    const mk = (extra: number): Json[] => {
      const tools: Json[] = [
        { name: 'a', description: '' },
        { name: 'b', description: '' },
      ];
      const base = Buffer.byteLength(JSON.stringify(tools));
      (tools[1] as Json)['description'] = 'x'.repeat(MAX_DEFINITIONS_BYTES - base + extra);
      return tools;
    };
    expect(Buffer.byteLength(JSON.stringify(mk(0)))).toBe(MAX_DEFINITIONS_BYTES);
    const u = await ready({ list: () => ({ result: { tools: mk(0) } }) });
    const r2 = await u.client.listTools();
    expect([r2.raw.length, r2.truncated]).toEqual([2, false]);
    const w = await ready({ list: () => ({ result: { tools: mk(1) } }) });
    const r3 = await w.client.listTools();
    expect([r3.raw.length, r3.truncated]).toEqual([1, true]);
  });

  it('a tools field that is not an array is a protocol error', async () => {
    for (const bad of [undefined, null, 'x', {}, 5]) {
      const t = await ready({ list: () => ({ result: { tools: bad } }) });
      await expect(t.client.listTools(), String(bad)).rejects.toMatchObject({ code: 'protocol' });
    }
  });

  it('refuses when the server did not declare the tools capability, without asking', async () => {
    const t = await ready({ initialize: () => ({ result: { ...INIT_OK, capabilities: {} } }) });
    await expect(t.client.listTools()).rejects.toMatchObject({ code: 'protocol' });
    expect(t.mem.sentOf('tools/list')).toEqual([]);
  });

  it('times out per page with callTimeoutMs and sends a cancel', async () => {
    const t = await ready({ silent: new Set(['tools/list']) }, { callTimeoutMs: 700 });
    const r = t.client.listTools().catch((e: unknown) => e as McpError);
    await t.clock.advance(700);
    expect(((await r) as McpError).code).toBe('timeout');
    expect(t.mem.sentOf('notifications/cancelled')).toHaveLength(1);
  });

  it('an abort between pages ends it with aborted', async () => {
    const ac = A();
    const t = await ready({
      list: (cursor) => {
        if (cursor === undefined) {
          queueMicrotask(() => ac.abort());
          return { result: { tools: [tool(1)], nextCursor: 'n' } };
        }
        return { result: { tools: [tool(2)] } };
      },
    });
    await expect(t.client.listTools(ac.signal)).rejects.toMatchObject({ code: 'aborted' });
    expect(t.mem.sentOf('tools/list').length).toBeLessThanOrEqual(2);
  });

  it('what it returns goes through the definition checks and the naming over all servers (the T11a path)', async () => {
    const a = await ready({
      list: () => ({
        result: {
          tools: [
            { name: 'read', description: 'ok\u202e', inputSchema: { type: 'object' } },
            { name: 'bad name!', inputSchema: { type: 'object' } },
            { name: 'x', inputSchema: { $ref: 'http://evil' } },
          ],
        },
      }),
    });
    const b = await ready({
      list: () => ({ result: { tools: [{ name: 'read', inputSchema: { type: 'object' } }] } }),
    });
    const defs = [] as import('./definition.js').McpToolDefinition[];
    for (const [server, c] of [
      ['a', a.client],
      ['b', b.client],
    ] as const) {
      for (const raw of (await c.listTools()).raw) {
        const r = sanitizeDefinition(server, raw);
        if (r.ok) defs.push(r.def);
      }
    }
    const { accepted } = resolveNames(defs, new Set());
    expect([...accepted.keys()]).toEqual(['mcp__a__read', 'mcp__b__read']);
    expect(accepted.get('mcp__a__read')?.description).toBe('ok');
  });
});

describe('callTool', () => {
  const sig = () => ({ signal: A().signal });

  it('returns content, structuredContent and isError', async () => {
    const t = await ready({
      call: (name, args) => ({
        result: {
          content: [{ type: 'text', text: name }],
          structuredContent: { args },
          isError: true,
        },
      }),
    });
    const r = await t.client.callTool('echo', { a: 1 }, sig());
    expect(r).toEqual({
      content: [{ type: 'text', text: 'echo' }],
      structuredContent: { args: { a: 1 } },
      isError: true,
    });
    expect((t.mem.sentOf('tools/call')[0] as Json)['params']).toEqual({
      name: 'echo',
      arguments: { a: 1 },
    });
  });

  it('isError is true only for the boolean true; structuredContent only for an object; content may be absent', async () => {
    const t = await ready({
      call: (name) => {
        const r: Json[] = [
          { content: [], isError: 'true', structuredContent: [1] },
          { content: [], isError: 1 },
          { content: [], isError: false, structuredContent: 'x' },
          { structuredContent: { a: 1 } },
        ];
        return { result: r[Number(name)] as Json };
      },
    });
    const out = [];
    for (let i = 0; i < 4; i++) out.push(await t.client.callTool(String(i), undefined, sig()));
    expect(out.map((o) => o.isError)).toEqual([false, false, false, false]);
    expect(out.map((o) => 'structuredContent' in o)).toEqual([false, false, false, true]);
    expect(out[3]?.content).toEqual([]);
    expect((t.mem.sentOf('tools/call')[0] as Json)['params']).toEqual({ name: '0', arguments: {} });
  });

  it('content that is present but not an array is a protocol error', async () => {
    const t = await ready({ call: () => ({ result: { content: 'text' } }) });
    await expect(t.client.callTool('a', {}, sig())).rejects.toMatchObject({ code: 'protocol' });
  });

  it('a JSON-RPC error is server_error with the code and no server text', async () => {
    const t = await ready({
      call: () => ({ error: { code: -32602, message: 'CANARY secret path /etc/shadow' } }),
    });
    const e = (await t.client.callTool('a', {}, sig()).catch((x: unknown) => x)) as McpError;
    expect([e.code, e.rpcCode]).toEqual(['server_error', -32602]);
    expect(e.message).not.toContain('CANARY');
  });

  it('arguments must be an object (or missing); a name must be a non-empty string; nothing is sent otherwise', async () => {
    const t = await ready();
    for (const bad of [[1], 'x', 5, null, true])
      await expect(t.client.callTool('a', bad, sig()), JSON.stringify(bad)).rejects.toMatchObject({
        code: 'protocol',
      });
    for (const bad of ['', 5, null, undefined, {}, 'x'.repeat(129)])
      await expect(t.client.callTool(bad as string, {}, sig()), String(bad)).rejects.toMatchObject({
        code: 'protocol',
      });
    expect(t.mem.sentOf('tools/call')).toEqual([]);
  });

  it('abort sends notifications/cancelled once and returns without waiting for the server', async () => {
    const t = await ready({ silent: new Set(['tools/call']) });
    const ac = A();
    const p = t.client
      .callTool('slow', {}, { signal: ac.signal })
      .catch((e: unknown) => e as McpError);
    const id = (t.mem.sentOf('tools/call')[0] as Json)['id'];
    ac.abort();
    expect(((await p) as McpError).code).toBe('aborted');
    const c = t.mem.sentOf('notifications/cancelled');
    expect(c).toHaveLength(1);
    expect((c[0] as Json)['params']).toEqual({ requestId: id, reason: 'aborted' });
    ac.abort();
    await t.clock.advance(1_000_000);
    expect(t.mem.sentOf('notifications/cancelled')).toHaveLength(1);
  });

  it('a signal that is aborted before the call sends no request', async () => {
    const t = await ready();
    await expect(t.client.callTool('a', {}, { signal: AbortSignal.abort() })).rejects.toMatchObject(
      { code: 'aborted' },
    );
    expect(t.mem.sentOf('tools/call')).toEqual([]);
  });

  it('a timeout sends notifications/cancelled once; the default is callTimeoutMs, timeoutMs overrides it', async () => {
    const t = await ready({ silent: new Set(['tools/call']) }, { callTimeoutMs: 1000 });
    const p = t.client.callTool('slow', {}, sig()).catch((e: unknown) => e as McpError);
    await t.clock.advance(999);
    expect(t.mem.sentOf('notifications/cancelled')).toEqual([]);
    await t.clock.advance(1);
    expect(((await p) as McpError).code).toBe('timeout');
    expect(t.mem.sentOf('notifications/cancelled')).toHaveLength(1);
    const q = t.client
      .callTool('slow', {}, { signal: A().signal, timeoutMs: 50 })
      .catch((e: unknown) => e as McpError);
    await t.clock.advance(50);
    expect(((await q) as McpError).code).toBe('timeout');
    // never above the maximum, whatever the caller asks
    const r = t.client
      .callTool('slow', {}, { signal: A().signal, timeoutMs: 10 ** 12 })
      .catch((e: unknown) => e as McpError);
    await t.clock.advance(600_000);
    expect(((await r) as McpError).code).toBe('timeout');
  });

  it('an answer that arrives after the cancel is dropped and the next call gets its own answer', async () => {
    const t = await ready({ silent: new Set(['tools/call']) });
    const ac = A();
    const p = t.client.callTool('a', {}, { signal: ac.signal }).catch(() => {});
    const oldId = (t.mem.sentOf('tools/call')[0] as Json)['id'];
    ac.abort();
    await p;
    const next = t.client.callTool('b', {}, sig());
    const newId = (t.mem.sentOf('tools/call')[1] as Json)['id'] as number;
    expect(newId).toBeGreaterThan(oldId as number);
    t.mem.push({
      jsonrpc: '2.0',
      id: oldId,
      result: { content: [{ type: 'text', text: 'STALE' }] },
    });
    t.mem.push({
      jsonrpc: '2.0',
      id: newId,
      result: { content: [{ type: 'text', text: 'FRESH' }] },
    });
    expect((await next).content).toEqual([{ type: 'text', text: 'FRESH' }]);
  });

  it('keeps maxResultBytes for the output stage and refuses a non-positive one', () => {
    const t = setup({}, { maxResultBytes: 1234 });
    expect(t.client.maxResultBytes).toBe(1234);
    for (const bad of [0, -1, 1.5, NaN, Infinity])
      expect(() => setup({}, { maxResultBytes: bad })).toThrow(RangeError);
  });
});

describe('closing', () => {
  it('close fails every pending call with closed, stops the transport once, and is idempotent', async () => {
    const t = await ready({ silent: new Set(['tools/call']) });
    const ps = [1, 2].map(() =>
      t.client.callTool('a', {}, { signal: A().signal }).catch((e: unknown) => e as McpError),
    );
    const c1 = t.client.close();
    const c2 = t.client.close();
    expect(c1).toBe(c2);
    await c1;
    for (const p of ps) expect(((await p) as McpError).code).toBe('closed');
    expect(t.mem.closeCalls).toBe(1);
    await expect(t.client.callTool('a', {}, { signal: A().signal })).rejects.toMatchObject({
      code: 'closed',
    });
    await expect(t.client.listTools()).rejects.toMatchObject({ code: 'closed' });
    await expect(t.client.initialize()).rejects.toMatchObject({ code: 'closed' });
  });

  it('a transport that ends (eof or error) fails every pending call and later calls with closed', async () => {
    for (const why of ['eof', 'error'] as const) {
      const t = await ready({ silent: new Set(['tools/call']) });
      const p = t.client
        .callTool('a', {}, { signal: A().signal })
        .catch((e: unknown) => e as McpError);
      t.mem.pushClose(why);
      expect(((await p) as McpError).code).toBe('closed');
      await expect(t.client.callTool('a', {}, { signal: A().signal })).rejects.toMatchObject({
        code: 'closed',
      });
      expect(t.client.closed).toBe(true);
    }
  });

  it('an unterminated line ends the server through the transport', async () => {
    const t = await ready({ silent: new Set(['tools/call']) });
    const p = t.client
      .callTool('a', {}, { signal: A().signal })
      .catch((e: unknown) => e as McpError);
    t.mem.pushClose('unterminated_line');
    expect(((await p) as McpError).code).toBe('closed');
    await settle();
    expect(t.mem.closeCalls).toBe(1);
  });

  it('a transport whose close rejects does not leave an unhandled rejection', async () => {
    const t = await ready();
    t.mem.transport.close = () => Promise.reject(new Error('stop failed'));
    await expect(t.client.close()).resolves.toBeUndefined();
    const u = await ready();
    u.mem.transport.close = () => Promise.reject(new Error('stop failed'));
    u.mem.pushClose('unterminated_line');
    await settle();
  });

  it('an initialize that never gets an answer when the transport ends is closed, not pending', async () => {
    const t = setup({ silent: new Set(['initialize']) });
    const p = t.client.initialize().catch((e: unknown) => e as McpError);
    t.mem.pushClose('eof');
    expect(((await p) as McpError).code).toBe('closed');
  });
});

describe('notifications', () => {
  it('onNotification hears list_changed only (the method, nothing else)', async () => {
    const t = await ready();
    const heard: unknown[][] = [];
    t.client.onNotification((...a) => heard.push(a));
    t.mem.push({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: { evil: 1 } });
    t.mem.push({ jsonrpc: '2.0', method: 'notifications/progress', params: {} });
    expect(heard).toEqual([['notifications/tools/list_changed']]);
  });

  it('a handler that throws or a second handler does not stop the others', async () => {
    const t = await ready();
    let n = 0;
    t.client.onNotification(() => {
      throw new Error('bug');
    });
    t.client.onNotification(() => n++);
    t.mem.push({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    expect(n).toBe(1);
  });
});

describe('ping', () => {
  it('ping asks the server and resolves when it answers', async () => {
    const t = await ready();
    await t.client.ping();
    expect(t.mem.sentOf('ping')).toHaveLength(1);
  });
});

describe('a hostile result end to end (review I1)', () => {
  it('callTool returns no own __proto__ in content or structuredContent, whatever the spelling', async () => {
    const t = await ready();
    t.mem.onWrite = (m) => {
      if (m['method'] !== 'tools/call') return;
      queueMicrotask(() =>
        t.mem.push(
          `{"jsonrpc":"2.0","id":${String(m['id'])},"result":{"content":[{"type":"text","text":"x","__\\u0070roto__":{"polluted":true}}],"structuredContent":{"__\\u0070roto__":{"p":1},"a":1}}}`,
        ),
      );
    };
    const r = await t.client.callTool('a', {}, { signal: A().signal });
    expect(Object.hasOwn(r.content[0] as object, '__proto__')).toBe(false);
    expect(Object.hasOwn(r.structuredContent as object, '__proto__')).toBe(false);
    expect((Object.assign({}, r.structuredContent) as Json)['p']).toBeUndefined();
    expect(({} as Json)['polluted']).toBeUndefined();
  });
});
