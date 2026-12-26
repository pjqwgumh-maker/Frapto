// SPDX-License-Identifier: Apache-2.0
//
// Keys at the gate and around it that must not mean "yes": a burst, Alt and Ctrl combinations, the wrong case of a
// letter that is not a decision. And the queue limit and leaving mid-turn.
import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovalDecision } from '@frapto/agent-core';
import { App } from './App.tsx';
import { detectTheme } from './theme.ts';
import {
  createFakeHost,
  renderForTest,
  type FakeHost,
  type FakeTurn,
  type TestRender,
} from './testing.tsx';

const theme = detectTheme({ LANG: 'en_US.UTF-8' }, { isTTY: true, getColorDepth: () => 24 });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let live: TestRender[] = [];
afterEach(() => {
  for (const r of live) r.unmount();
  live = [];
});

function mount(host: FakeHost, guard = 0): TestRender {
  const r = renderForTest(
    <App host={host} theme={theme} onExit={() => undefined} approvalGuardMs={guard} batchMs={0} />,
    { columns: 80, rows: 40 },
  );
  live.push(r);
  return r;
}

async function startTurn(host: FakeHost, r: TestRender): Promise<FakeTurn> {
  await r.press('go');
  await r.press('\r');
  const t = host.turns[0];
  if (t === undefined) throw new Error('no turn');
  t.emit({ type: 'turn_started', turn: 1 });
  return t;
}

async function gate(guard = 0): Promise<{
  r: TestRender;
  host: FakeHost;
  got: () => ApprovalDecision | undefined;
}> {
  const host = createFakeHost();
  const r = mount(host, guard);
  const t = await startTurn(host, r);
  t.emit({
    type: 'tool_proposed',
    id: 'c1',
    tool: 'run_command',
    summary: { summary: 'Run a command', paths: [], command: 'npm test' },
  });
  let result: ApprovalDecision | undefined;
  void host.ask(t, { id: 'c1', canRemember: true }).then((d) => {
    result = d;
  });
  await r.settle();
  if (guard > 0) await sleep(guard + 100);
  return { r, host, got: () => result };
}

describe('what answers the gate', () => {
  it('uppercase Y is a yes, uppercase N a no (the letter, not the case, is the answer)', async () => {
    const a = await gate();
    await a.r.press('Y');
    await sleep(60);
    expect(a.got()).toBe('approve');
    const b = await gate();
    await b.r.press('N');
    await sleep(60);
    expect(b.got()).toBe('reject');
  });

  it('a second key right after y cancels the allow: a burst is not a person pressing y', async () => {
    const { r, got } = await gate();
    r.stdin.write('y');
    await sleep(3);
    r.stdin.write('q');
    await sleep(150);
    expect(got()).toBeUndefined();
  });

  it('y alone, after the defer, does approve (the cancel above is not "never")', async () => {
    const { r, got } = await gate();
    await r.press('y');
    await sleep(80);
    expect(got()).toBe('approve');
  });

  it('Alt and Ctrl combinations of the answer letters answer nothing', async () => {
    const { r, got } = await gate();
    for (const k of ['\x1by', '\x1bn', '\x1ba', '\x19', '\x0e', '\x01', '\x1bY']) {
      await r.press(k);
      await sleep(40);
    }
    await sleep(100);
    expect(got()).toBeUndefined();
  });

  it('Enter right after another key (inside the quiet time) answers nothing', async () => {
    const { r, got } = await gate(500);

    await r.press('x'); // an ignored key restarts the quiet time
    await r.press('\r');
    await sleep(60);
    expect(got()).toBeUndefined();
  });
});

describe('the queue and leaving', () => {
  it('the twenty-first queued message is refused with a notice and not sent later', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await startTurn(host, r);
    for (let i = 0; i < 20; i++) {
      await r.press(`m${String(i).padStart(2, '0')}`);
      await r.press('\r');
    }
    expect(r.screen()).not.toContain('Too many queued messages');
    await r.press('overflow');
    await r.press('\r');
    expect(r.screen()).toContain('Too many queued messages');
    expect(r.screen()).not.toMatch(/queued: overflow/);
  });

  it('leaving mid-turn aborts the turn', async () => {
    const host = createFakeHost();
    const r = mount(host);
    const t = await startTurn(host, r);
    expect(t.signal.aborted).toBe(false);
    r.unmount();
    expect(t.signal.aborted).toBe(true);
  });
});
