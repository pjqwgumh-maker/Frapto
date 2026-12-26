// SPDX-License-Identifier: Apache-2.0
//
// Two real sessions of one process: ending one of them must not end the shell command of the other.
import { runCommandTool, type ToolContext } from '@frapto/agent-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compose, type Runtime } from '../compose.ts';
import { createDenyAllApprover } from '../modes/print.ts';
import { startHarness, type Harness } from '../testing.ts';

let h: Harness;
const live: Runtime[] = [];
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  for (const rt of live.splice(0)) rt.dispose();
  await h.cleanup();
});

const open = async (): Promise<Runtime> => {
  const rt = await compose({
    args: h.args(),
    env: h.env,
    cwd: h.workspace,
    version: '1',
    approver: createDenyAllApprover(),
    home: h.userHome,
  });
  live.push(rt);
  return rt;
};
const ctxOf = (rt: Runtime, signal: AbortSignal): ToolContext => ({
  ...rt.deps.context,
  // the journal behind /undo is not what is tested here: no turn has begun
  checkpoint: {
    beforeWrite: () => Promise.resolve(),
    afterWrite: () => Promise.resolve(),
    noteDirCreated: () => undefined,
    noteShell: () => undefined,
  },
  signal,
  turn: 1,
  toolCallId: 'call_1',
});

describe('the shell commands of a session end with that session only', () => {
  it('closing session B does not kill the command that session A is running', async () => {
    const a = await open();
    const b = await open();
    const abortA = new AbortController();
    const abortB = new AbortController();
    let aDone = false;
    const ra = runCommandTool
      .run({ command: 'sleep 20' }, ctxOf(a, abortA.signal))
      .finally(() => (aDone = true));
    const rb = runCommandTool.run({ command: 'sleep 20' }, ctxOf(b, abortB.signal));
    await new Promise((r) => setTimeout(r, 300)); // both shells are started
    b.dispose();
    const resultB = await rb;
    expect(resultB.content).toMatch(/SIGKILL|killed|signal/i);
    await new Promise((r) => setTimeout(r, 300));
    expect(aDone).toBe(false);
    abortA.abort();
    await ra;
    expect(aDone).toBe(true);
  });

  it('closing a session ends its own command', async () => {
    const a = await open();
    const abort = new AbortController();
    const r = runCommandTool.run({ command: 'sleep 20' }, ctxOf(a, abort.signal));
    await new Promise((res) => setTimeout(res, 300));
    a.dispose();
    const out = await r;
    expect(out.content).toMatch(/SIGKILL|killed|signal/i);
  });
});
