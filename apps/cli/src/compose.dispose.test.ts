// SPDX-License-Identifier: Apache-2.0
//
// dispose() ends the MCP servers even when ending the shell commands throws.
import {
  killAllWith,
  processesWith,
  waitFor,
  writeFakeServer,
} from '@frapto/agent-core/mcp/testing';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@frapto/agent-core', async (orig) => {
  const real = await orig<typeof import('@frapto/agent-core')>();
  return {
    ...real,
    killShellGroupsOf: vi.fn(() => {
      throw new Error('kill failed');
    }),
  };
});

import { compose } from './compose.ts';
import { startHarness, type Harness } from './testing.ts';

let h: Harness;
let scratch = '';
const tag = `frapto-cmpdisp-${process.pid}`;
beforeEach(async () => {
  h = await startHarness();
  scratch = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-cmpdisp-')));
});
afterEach(async () => {
  killAllWith(tag);
  rmSync(scratch, { recursive: true, force: true });
  await h.cleanup();
});

describe('compose dispose', () => {
  it('stops the MCP servers although ending the shell commands threw', async () => {
    const script = writeFakeServer(join(scratch, 'bin'));
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(
      join(h.fraptoHome, 'config', 'cli.toml'),
      `[mcp.servers.fake]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([script, 'mcp', JSON.stringify({ tag })])}\n`,
      { mode: 0o600 },
    );
    const rt = await compose({
      args: h.args({ noSession: true }),
      env: h.env,
      cwd: h.workspace,
      version: '1',
      approver: { request: () => Promise.resolve('approve') },
      home: h.userHome,
    });
    await rt.mcpReady;
    expect(rt.mcp?.status()[0]?.state).toBe('ready');
    expect(() => rt.dispose()).toThrow(/kill failed/);
    // nobody called stop(): dispose did, in spite of the throw
    expect(await waitFor(() => rt.mcp?.status()[0]?.state === 'disabled')).toBe(true);
    expect(await waitFor(() => processesWith(tag).length === 0)).toBe(true);
  });
});
