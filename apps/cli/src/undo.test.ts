// SPDX-License-Identifier: Apache-2.0
import { runTurn, type AgentEvent, type Approver } from '@frapto/agent-core';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compose, type Runtime } from './compose.ts';
import { startHarness, type Harness } from './testing.ts';
import { runUndo } from './undo.ts';

const approveAll: Approver = { request: () => Promise.resolve('approve') };
let h: Harness;
const live: Runtime[] = [];
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  for (const rt of live.splice(0)) rt.dispose();
  await h.cleanup();
});

async function build(
  over: Parameters<Harness['args']>[0] = {},
  approver: Approver = approveAll,
): Promise<Runtime> {
  const rt = await compose({
    args: h.args({ approval: 'full-auto', ...over }),
    env: h.env,
    cwd: h.workspace,
    version: '1',
    approver,
    home: h.userHome,
  });
  live.push(rt);
  return rt;
}
const turn = async (rt: Runtime, text = 'go'): Promise<AgentEvent[]> => {
  const ev: AgentEvent[] = [];
  await runTurn(rt.deps, rt.state, text, new AbortController().signal, (e) => ev.push(e));
  return ev;
};
const writes = (name: string, content = 'new'): void =>
  h.relay.script([
    { kind: 'tool_calls', calls: [{ name: 'write_file', args: { path: name, content } }] },
    { kind: 'text', text: 'done' },
  ]);
const sessionText = (rt: Runtime): string => {
  const dir = join(rt.dirs.data, 'sessions');
  return readdirSync(dir)
    .flatMap((p) =>
      readdirSync(join(dir, p))
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => readFileSync(join(dir, p, f), 'utf8')),
    )
    .join('\n');
};

describe('runUndo', () => {
  it('removes a file the turn created, says "undone", and records the undo in the session', async () => {
    const rt = await build();
    writes('new.txt');
    await turn(rt);
    expect(existsSync(join(h.workspace, 'new.txt'))).toBe(true);
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('undone');
    expect(existsSync(join(h.workspace, 'new.txt'))).toBe(false);
    expect(r.lines.join('\n')).toMatch(/new\.txt/);
    expect(sessionText(rt)).toMatch(/"type":"undo"/);
    // the same turn is not offered twice
    expect((await runUndo(rt, {})).kind).toBe('nothing');
  });

  it('restores the earlier content of a file it changed', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'old');
    const rt = await build();
    writes('a.txt', 'new');
    await turn(rt);
    expect(readFileSync(join(h.workspace, 'a.txt'), 'utf8')).toBe('new');
    expect((await runUndo(rt, {})).kind).toBe('undone');
    expect(readFileSync(join(h.workspace, 'a.txt'), 'utf8')).toBe('old');
  });

  it('a file the user edited since is a conflict: not "undone", nothing recorded; force overrides', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'old');
    const rt = await build();
    writes('a.txt', 'new');
    await turn(rt);
    writeFileSync(join(h.workspace, 'a.txt'), 'the user changed this');
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('partial');
    expect(r.lines.join('\n')).toMatch(/a\.txt/);
    expect(r.lines.join('\n')).not.toMatch(/^Undid turn/m);
    expect(readFileSync(join(h.workspace, 'a.txt'), 'utf8')).toBe('the user changed this');
    expect(sessionText(rt)).not.toMatch(/"type":"undo"/);
    const forced = await runUndo(rt, { force: true });
    expect(forced.kind).toBe('undone');
    expect(readFileSync(join(h.workspace, 'a.txt'), 'utf8')).toBe('old');
  });

  it('a shell command in the turn means it is NOT fully undone, and the user is told', async () => {
    const rt = await build();
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [
          { name: 'write_file', args: { path: 'n.txt', content: 'x' } },
          { name: 'run_command', args: { command: 'echo hi' } },
        ],
      },
      { kind: 'text', text: 'done' },
    ]);
    await turn(rt);
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('partial');
    expect(r.lines.join('\n')).toMatch(/command/i);
    expect(existsSync(join(h.workspace, 'n.txt'))).toBe(false); // what could be undone was
  });

  it('a .env path is not touched without a go-ahead: confirm is never defaulted', async () => {
    writeFileSync(join(h.workspace, '.env'), 'A=1');
    const rt = await build();
    writes('.env', 'A=2');
    await turn(rt);
    const refused = await runUndo(rt, {});
    expect(refused.kind).toBe('partial');
    expect(readFileSync(join(h.workspace, '.env'), 'utf8')).toBe('A=2');
    const asked: string[] = [];
    const ok = await runUndo(rt, { confirm: (req) => (asked.push(req.path), true) });
    expect(asked).toEqual(['.env']);
    expect(ok.kind).toBe('undone');
    expect(readFileSync(join(h.workspace, '.env'), 'utf8')).toBe('A=1');
  });

  it('with --no-session there is no undo, and it says so', async () => {
    const rt = await build({ noSession: true });
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('disabled');
    expect(r.lines.join('\n')).toMatch(/no-session|not available|disabled/i);
  });

  it('with nothing to undo it says so', async () => {
    const rt = await build();
    expect((await runUndo(rt, {})).kind).toBe('nothing');
  });

  it('refuses while a turn is running and changes nothing', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let asked!: () => void;
    const reached = new Promise<void>((r) => (asked = r));
    const slow: Approver = {
      request: async () => {
        asked();
        await held;
        return 'approve';
      },
    };
    const rt = await build({ approval: 'suggest' }, slow);
    writes('late.txt');
    const running = turn(rt);
    await reached;
    const r = await runUndo(rt, {});
    expect(r.kind).toBe('turn_in_progress');
    release();
    await running;
    expect(existsSync(join(h.workspace, 'late.txt'))).toBe(true);
  });

  it('every line is terminal-safe', async () => {
    const rt = await build();
    writes('n.txt');
    await turn(rt);
    const r = await runUndo(rt, {});
    for (const l of r.lines) expect(l).not.toMatch(/[\u001b\u0007\u202e]/);
  });
});
