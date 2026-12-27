// SPDX-License-Identifier: Apache-2.0
//
// McpClient over a REAL server process (the fake MCP server of fakeServer.ts, started by spawnServer): the
// handshake, the cancel notification arriving, an oversize line, a never-ending line, a crash. No timing is
// asserted: every wait is for an event (an answer, an exit). Linux only (the process layer's tests are).

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newChildMark } from '../shell/marker.js';
import { killActiveServerGroups, spawnServer, type ServerProcess } from '../shell/serverProcess.js';
import { McpClient, type McpError } from './client.js';
import { writeFakeServer } from './fakeServer.js';
import { stdioTransport } from './stdio.js';

const d = describe.skipIf(process.platform !== 'linux');
let dir: string;
let script: string;
let cwd: string;
const procs: ServerProcess[] = [];
const clients: McpClient[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-mcpcli-')));
  script = writeFakeServer(join(dir, 'bin'));
  cwd = join(dir, 'private');
  mkdirSync(cwd, { mode: 0o700 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  for (const p of procs.splice(0)) await p.stop({ graceMs: 20, termMs: 20 });
  killActiveServerGroups();
  rmSync(dir, { recursive: true, force: true });
});

function start(settings: object = {}, callTimeoutMs = 30_000) {
  const proc = spawnServer({
    name: 'fake',
    command: process.execPath,
    args: [script, 'mcp', JSON.stringify(settings)],
    cwd,
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
    sandbox: undefined,
    mark: newChildMark(),
  });
  procs.push(proc);
  const client = new McpClient({
    transport: stdioTransport(proc, { stop: { graceMs: 20, termMs: 20 } }),
    clientName: 'frapto',
    clientVersion: '1',
    startupTimeoutMs: 30_000,
    callTimeoutMs,
    maxResultBytes: 262_144,
  });
  clients.push(client);
  return { proc, client };
}
const sig = () => new AbortController().signal;
const text = (r: { content: unknown[] }): string => (r.content[0] as { text: string }).text;

d('McpClient over a real process', () => {
  it('handshake, paged tools/list, tools/call, and what the server saw', async () => {
    const tools = Array.from({ length: 5 }, (_, i) => ({
      name: `t${i}`,
      inputSchema: { type: 'object' },
    }));
    const { client } = start({ tools, pageSize: 2 });
    const info = await client.initialize();
    expect(info).toEqual({
      serverName: 'fake',
      serverVersion: '1.0',
      protocolVersion: '2025-06-18',
    });
    const list = await client.listTools();
    expect(list.raw).toHaveLength(5);
    expect(list.truncated).toBe(false);
    const echo = await client.callTool('echo', { a: [1, 'é'] }, { signal: sig() });
    expect(JSON.parse(text(echo))).toEqual({ a: [1, 'é'] });
    const stats = JSON.parse(text(await client.callTool('stats', {}, { signal: sig() }))) as {
      initialized: boolean;
      cancelled: unknown[];
    };
    expect(stats.initialized).toBe(true);
    expect(stats.cancelled).toEqual([]);
  });

  it('the default clock times a call out for real and sends one cancel (no injected clock)', async () => {
    const { client } = start({}, 100);
    await client.initialize();
    const err = await client
      .callTool('hang', {}, { signal: sig() })
      .catch((e: unknown) => e as McpError);
    expect((err as McpError).code).toBe('timeout');
    const stats = JSON.parse(
      text(
        await client
          .callTool('echo', {}, { signal: sig() })
          .then(async () => client.callTool('stats', {}, { signal: sig() })),
      ),
    ) as {
      cancelled: number[];
    };
    expect(stats.cancelled).toEqual([2]);
  });

  it('an older protocol version is negotiated', async () => {
    const { client } = start({ protocolVersion: '2025-03-26' });
    expect((await client.initialize()).protocolVersion).toBe('2025-03-26');
  });

  it('an abort reaches the server as notifications/cancelled with the request id, and the client does not wait', async () => {
    const { client } = start();
    await client.initialize();
    const ac = new AbortController();
    const p = client
      .callTool('hang', {}, { signal: ac.signal })
      .catch((e: unknown) => e as McpError);
    ac.abort();
    expect(((await p) as McpError).code).toBe('aborted');
    const stats = JSON.parse(text(await client.callTool('stats', {}, { signal: sig() }))) as {
      cancelled: number[];
    };
    expect(stats.cancelled).toEqual([2]); // initialize is 1, the hanging call is 2
  });

  it('a 9 MiB line fails the call and the server stays usable; a 3 MiB result is parsed', async () => {
    const { client } = start();
    await client.initialize();
    const bad = await client
      .callTool('bigline', { bytes: 9 * 1024 * 1024 }, { signal: sig() })
      .catch((e: unknown) => e as McpError);
    expect((bad as McpError).code).toBe('too_large');
    expect(text(await client.callTool('echo', { n: 1 }, { signal: sig() }))).toBe('{"n":1}');
    const big = await client.callTool('bigresult', { bytes: 3 * 1024 * 1024 }, { signal: sig() });
    expect(text(big)).toHaveLength(3 * 1024 * 1024);
  }, 60_000);

  it('a line that never ends stops the server process and fails the call with closed', async () => {
    const { client, proc } = start();
    await client.initialize();
    const e = await client
      .callTool('noline', { bytes: 40 * 1024 * 1024 }, { signal: sig() })
      .catch((x: unknown) => x as McpError);
    // the 8 MiB mark fails the call first; the 16 MiB mark ends the server
    expect((e as McpError).code).toBe('too_large');
    await proc.exited;
    await expect(client.callTool('echo', {}, { signal: sig() })).rejects.toMatchObject({
      code: 'closed',
    });
  }, 60_000);

  it('a crash while a call is pending fails it with closed (the exit is the death signal)', async () => {
    const { client } = start();
    await client.initialize();
    const e = await client
      .callTool('crash', {}, { signal: sig() })
      .catch((x: unknown) => x as McpError);
    expect((e as McpError).code).toBe('closed');
    expect(client.closed).toBe(true);
  });

  it('garbage lines between messages are skipped', async () => {
    const { client } = start();
    await client.initialize();
    expect(text(await client.callTool('garbage', {}, { signal: sig() }))).toBe('after garbage');
  });

  it('server-initiated requests are answered with -32601 (the server records the answer)', async () => {
    const { client } = start();
    await client.initialize();
    await client.callTool('serverreq', { method: 'sampling/createMessage' }, { signal: sig() });
    const stats = JSON.parse(text(await client.callTool('stats', {}, { signal: sig() }))) as {
      replies: unknown[];
    };
    expect(stats.replies).toEqual([
      { jsonrpc: '2.0', id: 's1', error: { code: -32601, message: 'Method not found' } },
    ]);
  });

  it('close stops the process and nothing is left running', async () => {
    const { client, proc } = start();
    await client.initialize();
    await client.close();
    await proc.exited;
    await expect(client.listTools()).rejects.toMatchObject({ code: 'closed' });
  });
});
