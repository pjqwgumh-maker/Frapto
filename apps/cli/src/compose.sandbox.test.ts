// SPDX-License-Identifier: Apache-2.0
//
// compose and the shell sandbox: detection runs ONCE at start (and not at all when the mode is off), its status is what
// the session says about the sandbox, the plan reaches the tool context, and a command through the composed tool
// really is confined (real bubblewrap, Linux root, bwrap 0.9.0 only; elsewhere the status must be `unavailable`).
import {
  runCommandTool,
  type Approver,
  type SandboxStatus,
  type ToolContext,
} from '@frapto/agent-core';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compose, type ComposeOptions, type Runtime } from './compose.ts';
import { startHarness, type Harness } from './testing.ts';

const approveAll: Approver = { request: () => Promise.resolve('approve') };

let h: Harness;
const live: Runtime[] = [];
const dirs: string[] = [];
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  for (const rt of live.splice(0)) rt.dispose();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  await h.cleanup();
});

function config(text: string): void {
  mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
  writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), text, { mode: 0o600 });
}

async function build(over: Partial<ComposeOptions> = {}): Promise<Runtime> {
  const rt = await compose({
    args: h.args({ noSession: true }),
    env: h.env,
    cwd: h.workspace,
    version: '9.8.7',
    approver: approveAll,
    home: h.userHome,
    ...over,
  });
  live.push(rt);
  return rt;
}

const none: SandboxStatus = { state: 'unavailable', reason: 'tool_missing' };
function counting(status: SandboxStatus, bin: string | undefined = undefined) {
  const calls = { n: 0 };
  return {
    calls,
    sandbox: {
      detect: () => {
        calls.n++;
        return Promise.resolve({ status, bin });
      },
    },
  };
}

async function runIn(rt: Runtime, command: string) {
  // what the loop adds to the session's context for each call
  const ctx = {
    ...rt.deps.context,
    signal: new AbortController().signal,
    turn: 1,
    toolCallId: 'call_cmp',
  } as ToolContext;
  return runCommandTool.run(runCommandTool.parse({ command }), ctx);
}

describe('compose: the sandbox', () => {
  it('detectSandbox runs once at start and its status is what the session reports', async () => {
    config('[sandbox]\nmode = "auto"\n');
    const c = counting(none);
    const rt = await build(c);
    expect(c.calls.n).toBe(1);
    expect(rt.sandbox).toEqual({ status: none, mode: 'auto' });
    expect(rt.deps.context.sandbox).toEqual({ status: none, mode: 'auto' });
    // many commands later it is still the one detection, and the answer is still "without a sandbox"
    for (let i = 0; i < 3; i++) {
      const r = await runIn(rt, `echo run${i}`);
      expect(r.content).toContain(`run${i}`);
      expect(r.content).toMatch(/ran WITHOUT a sandbox \(tool_missing\)/);
    }
    expect(c.calls.n).toBe(1);
    expect(rt.warnings.join('\n')).toMatch(/sandbox/i);
  });

  it('mode off never runs the self-test and says off', async () => {
    for (const text of ['', '[sandbox]\nmode = "off"\n']) {
      config(text);
      const c = counting(
        { state: 'active', kind: 'bubblewrap', network: true, unixSockets: false },
        '/usr/bin/bwrap',
      );
      const rt = await build(c);
      expect(c.calls.n).toBe(0);
      expect(rt.sandbox).toEqual({ status: { state: 'off' }, mode: 'off' });
      expect(rt.deps.context.sandbox?.resolved).toBeUndefined();
      const r = await runIn(rt, 'echo plain');
      expect(r.content).not.toMatch(/sandbox/i);
    }
  });

  it('required with no sandbox: the tool refuses and no command runs', async () => {
    config('[sandbox]\nmode = "required"\n');
    const c = counting({ state: 'unavailable', reason: 'self_test_failed' });
    const rt = await build(c);
    expect(rt.sandbox.mode).toBe('required');
    const r = await runIn(rt, `touch ${join(h.workspace, 'proof')}`);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('self_test_failed');
    expect(existsSync(join(h.workspace, 'proof'))).toBe(false);
  });

  it('a workspace that is the home directory gets "none (profile_refused)", not a sandbox', async () => {
    config('[sandbox]\nmode = "auto"\n');
    const c = counting(
      { state: 'active', kind: 'bubblewrap', network: true, unixSockets: false },
      '/usr/bin/bwrap',
    );
    const rt = await build({ ...c, cwd: h.userHome });
    expect(rt.sandbox.status).toEqual({ state: 'unavailable', reason: 'profile_refused' });
    expect(rt.deps.context.sandbox?.resolved).toBeUndefined();
  });

  it('real: with mode auto a command through the composed tool cannot write outside the workspace', async () => {
    config('[sandbox]\nmode = "auto"\n');
    // /var/tmp: the sandbox puts a tmpfs on /tmp
    const base = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-cmpsbx-')));
    dirs.push(base);
    const ws = join(base, 'ws');
    const outside = join(base, 'outside');
    mkdirSync(ws);
    mkdirSync(outside);
    writeFileSync(join(ws, '.envrc'), 'export A=1\n');
    const rt = await build({ cwd: ws });
    if (rt.sandbox.status.state !== 'active') {
      expect(rt.sandbox.status.state).toBe('unavailable');
      return;
    }
    expect(rt.deps.context.sandbox?.resolved).toBeDefined();
    const r = await runIn(
      rt,
      `echo in > inside; echo out > ${join(outside, 'x')}; echo "o=$?"; echo y > .envrc; echo "e=$?"`,
    );
    expect(existsSync(join(outside, 'x'))).toBe(false);
    expect(existsSync(join(ws, 'inside'))).toBe(true);
    expect(r.content).toMatch(/o=[1-9]/);
    expect(r.content).toMatch(/e=[1-9]/);
    expect(r.content).toMatch(/ran inside the bubblewrap sandbox/);
  });
});
