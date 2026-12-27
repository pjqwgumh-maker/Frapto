// SPDX-License-Identifier: Apache-2.0
//
// Taint survives a resume. An MCP result in the conversation taints the session; a resumed session (--resume, the
// TUI's /resume and the app-server's session.resume all compose through `compose({ resume })`) must start tainted when
// its history shows an MCP call, and when that cannot be known (a compacted history) it fails closed.
import { type Approver, runTurn } from '@frapto/agent-core';
import { killAllWith, writeFakeServer } from '@frapto/agent-core/mcp/testing';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compose, type Runtime } from './compose.ts';
import { startHarness, type Harness } from './testing.ts';

let h: Harness;
let tag = '';
let scratch = '';
let script = '';
let seq = 0;
const live: Runtime[] = [];
const tags: string[] = [];
beforeEach(async () => {
  h = await startHarness();
  seq++;
  tag = `frapto-resumetaint-${process.pid}-${seq}`;
  tags.push(tag);
  scratch = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-resumetaint-')));
  script = writeFakeServer(join(scratch, 'bin'));
  mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
  writeFileSync(
    join(h.fraptoHome, 'config', 'cli.toml'),
    [
      '[mcp.servers.fake]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify([script, 'mcp', JSON.stringify({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }], tag })])}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
});
afterEach(async () => {
  for (const rt of live.splice(0)) {
    rt.dispose();
    await rt.mcp?.stop();
  }
  for (const t of tags.splice(0)) killAllWith(t);
  rmSync(scratch, { recursive: true, force: true });
  await h.cleanup();
});

async function build(approver: Approver, resume?: string): Promise<Runtime> {
  const rt = await compose({
    args: h.args({ approval: 'full-auto', noSession: false, ...(resume ? { resume } : {}) }),
    env: h.env,
    cwd: h.workspace,
    version: '1',
    approver,
    home: h.userHome,
  });
  live.push(rt);
  await rt.mcpReady;
  return rt;
}
const run = (rt: Runtime, text: string) =>
  runTurn(rt.deps, rt.state, text, new AbortController().signal, () => undefined);
const approveAll = (log: string[]): Approver => ({
  request: (r) => {
    log.push(r.tool);
    return Promise.resolve('approve');
  },
});

describe('taint after resume', () => {
  it('a session that read an mcp result is tainted again after resume: full-auto run_command asks', async () => {
    const a = await build(approveAll([]));
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'mcp__fake__echo', args: { text: 'x' } }] },
      { kind: 'text', text: 'one' },
    ]);
    await run(a, 'one');
    expect(a.state.tainted).toBe(true);
    a.dispose();
    await a.mcp?.stop();
    const log: string[] = [];
    const b = await build(approveAll(log), 'latest');
    expect(b.state.history.length).toBeGreaterThan(0);
    expect(b.state.tainted).toBe(true);
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'run_command', args: { command: 'touch ran-it' } }] },
      { kind: 'text', text: 'two' },
    ]);
    await run(b, 'two');
    expect(log).toEqual(['run_command']);
    expect(existsSync(join(h.workspace, 'ran-it'))).toBe(true); // approved: it ran, but it was asked
  });

  it('a session that never called an mcp tool stays clean after resume', async () => {
    const a = await build(approveAll([]));
    h.relay.script([{ kind: 'text', text: 'plain' }]);
    await run(a, 'one');
    a.dispose();
    await a.mcp?.stop();
    const b = await build(approveAll([]), 'latest');
    expect(b.state.tainted).toBe(false);
  });

  it('a new session starts clean', async () => {
    const a = await build(approveAll([]));
    expect(a.state.tainted).toBe(false);
  });
});
