// SPDX-License-Identifier: Apache-2.0
//
// The approval gate against a hand on the keyboard that is not answering it: type-ahead, a burst, a paste, odd keys.
import { vi } from 'vitest';
vi.hoisted(() => {
  process.env['FORCE_COLOR'] = '3';
  delete process.env['NO_COLOR'];
});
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

export function mountApp(
  host: FakeHost,
  o: { guard?: number; columns?: number; rows?: number } = {},
): TestRender {
  const r = renderForTest(
    <App
      host={host}
      theme={theme}
      onExit={() => undefined}
      approvalGuardMs={o.guard ?? 0}
      batchMs={0}
    />,
    { columns: o.columns ?? 80, rows: o.rows ?? 40 },
  );
  live.push(r);
  return r;
}

async function openGate(
  o: { guard?: number; canRemember?: boolean; columns?: number; rows?: number } = {},
): Promise<{
  r: TestRender;
  host: FakeHost;
  t: FakeTurn;
  got: () => ApprovalDecision | undefined;
}> {
  const host = createFakeHost();
  const r = mountApp(host, o);
  await r.press('go');
  await r.press('\r');
  const t = host.turns[0];
  if (t === undefined) throw new Error('no turn');
  t.emit({ type: 'turn_started', turn: 1 });
  t.emit({
    type: 'tool_proposed',
    id: 'c1',
    tool: 'run_command',
    summary: { summary: 'Run a command', paths: [], command: 'npm test' },
  });
  let result: ApprovalDecision | undefined;
  void host.ask(t, { id: 'c1', canRemember: o.canRemember ?? true }).then((d) => {
    result = d;
  });
  await r.settle();
  return { r, host, t, got: () => result };
}

describe('type-ahead cannot answer the gate', () => {
  it('slow typing (120 ms a key) followed by y does not approve; y after a quiet half second does', async () => {
    const { r, got } = await openGate({ guard: 500 });
    for (const ch of 'abcd') {
      await sleep(120);
      r.stdin.write(ch);
    }
    await sleep(120);
    r.stdin.write('y');
    await r.settle(60);
    expect(got()).toBeUndefined();
    await sleep(560);
    r.stdin.write('y');
    await r.settle(60);
    expect(got()).toBe('approve');
  });

  it('every ignored key restarts the quiet time', async () => {
    const { r, got } = await openGate({ guard: 500 });
    await sleep(520);
    r.stdin.write('x'); // ignored, and it is a key: the half second starts again
    await sleep(300);
    r.stdin.write('y');
    await r.settle(60);
    expect(got()).toBeUndefined();
  });

  it('a is not accepted in the first second, even after a quiet half second', async () => {
    const { r, got } = await openGate({ guard: 500, canRemember: true });
    await sleep(560);
    r.stdin.write('a');
    await r.settle(60);
    expect(got()).toBeUndefined();
    await sleep(520); // now more than a second since the gate opened, and quiet
    r.stdin.write('a');
    await r.settle(60);
    expect(got()).toBe('approve_always');
  });

  it('keys typed before the gate opened are thrown away when it opens', async () => {
    const host = createFakeHost();
    const r = mountApp(host);
    await r.press('go');
    await r.press('\r');
    const t = host.turns[0];
    if (t === undefined) throw new Error('no turn');
    t.emit({ type: 'turn_started', turn: 1 });
    let result: ApprovalDecision | undefined;
    r.stdin.write('y'); // typed ahead: the request arrives in the same tick
    void host.ask(t, { id: 'c1' }).then((d) => {
      result = d;
    });
    await r.settle(80);
    expect(result).toBeUndefined();
  });
});

// ---------------------------------------------------------------- the gate fits the screen

const turnOf = (host: FakeHost): FakeTurn => {
  const t = host.turns[0];
  if (t === undefined) throw new Error('no turn');
  return t;
};

async function bigGate(
  o: {
    command?: string;
    diff?: string;
    columns?: number;
    rows?: number;
    guard?: number;
    canRemember?: boolean;
    env?: Record<string, string>;
  } = {},
): Promise<{ r: TestRender; host: FakeHost; got: () => ApprovalDecision | undefined }> {
  const host = createFakeHost();
  const r = renderForTest(
    <App
      host={host}
      theme={
        o.env === undefined
          ? theme
          : detectTheme({ LANG: 'en_US.UTF-8', ...o.env }, { isTTY: true, getColorDepth: () => 24 })
      }
      onExit={() => undefined}
      approvalGuardMs={o.guard ?? 0}
      batchMs={0}
    />,
    { columns: o.columns ?? 80, rows: o.rows ?? 24 },
  );
  live.push(r);
  await r.press('go');
  await r.press('\r');
  const t = turnOf(host);
  t.emit({ type: 'turn_started', turn: 1 });
  const summary = {
    summary: 'Run a command',
    paths: [] as string[],
    ...(o.command !== undefined ? { command: o.command } : {}),
    ...(o.diff !== undefined ? { diff: o.diff } : {}),
  };
  t.emit({ type: 'tool_proposed', id: 'c1', tool: 'run_command', summary });
  let result: ApprovalDecision | undefined;
  void host.ask(t, { id: 'c1', summary, canRemember: o.canRemember ?? true }).then((d) => {
    result = d;
  });
  await r.settle(30);
  return { r, host, got: () => result };
}

const lines = (n: number, f: (i: number) => string): string =>
  Array.from({ length: n }, (_, i) => f(i)).join('\n');

describe('the gate fits the screen', () => {
  it('a 400-line command at 30 rows keeps the title, the tool and the keys on screen', async () => {
    const { r } = await bigGate({
      command: lines(400, (i) => `echo line-${String(i).padStart(3, '0')}`),
      rows: 30,
    });
    const frame = r.lastFrame();
    expect(frame).toContain('Approval needed');
    expect(frame).toContain('run_command');
    expect(frame).toMatch(/y\s+allow once/);
    expect(frame).toMatch(/n\s+deny/);
    expect(frame).toMatch(/v\s+view all/);
    expect(frame).toMatch(/\d+ lines hidden/);
    expect(frame).toContain('line-000'); // the head
    expect(frame).toContain('line-399'); // the tail
    expect(frame).not.toContain('line-200');
    expect(frame.split('\n').length).toBeLessThan(30);
    expect(r.screen().split('Approval needed').length - 1).toBe(1);
  });

  it('an 80-line diff at 80x24 keeps the title and the keys, and says it is cut', async () => {
    const { r } = await bigGate({
      diff: `--- a/f\n+++ b/f\n@@ -1,80 +1,80 @@\n${lines(80, (i) => `+added ${i}`)}`,
      rows: 24,
    });
    const frame = r.lastFrame();
    expect(frame).toContain('Approval needed');
    expect(frame).toMatch(/y\s+allow once/);
    expect(frame).toMatch(/lines hidden/);
    expect(frame).toContain('cannot be remembered');
    expect(frame.split('\n').length).toBeLessThan(24);
  });

  it('a gate that is cut does not offer a, and a does nothing', async () => {
    const { r, got } = await bigGate({ command: lines(100, (i) => `echo ${i}`), rows: 24 });
    expect(r.lastFrame()).not.toMatch(/a\s+always allow/);
    await r.press('a');
    await r.settle(60);
    expect(got()).toBeUndefined();
    await r.press('y');
    await r.settle(60);
    expect(got()).toBe('approve');
  });

  it('a gate that fits is shown whole and still offers a', async () => {
    const { r } = await bigGate({ command: 'npm test', rows: 24 });
    const frame = r.lastFrame();
    expect(frame).toMatch(/a\s+always allow/);
    expect(frame).not.toMatch(/lines hidden/);
    expect(frame).not.toMatch(/v\s+view all/);
  });

  it('the elapsed counter does not repaint a gate into scrollback', async () => {
    const { r } = await bigGate({
      command: lines(400, (i) => `echo ${i}`),
      rows: 24,
    });
    await sleep(2300);
    expect(r.screen().split('Approval needed').length - 1).toBe(1);
    expect(r.screen().split('\n').length).toBeLessThan(60);
  });

  it('v opens the full text in a pager, which scrolls; the title and the keys stay', async () => {
    const { r, got } = await bigGate({
      command: lines(120, (i) => `echo row-${String(i).padStart(3, '0')}`),
      rows: 24,
    });
    await r.press('v');
    let frame = r.lastFrame();
    expect(frame).toContain('Approval needed');
    expect(frame).toMatch(/y\s+allow once/);
    expect(frame).toMatch(/rows \d+-\d+ of \d+/);
    expect(frame).toMatch(/▌ echo row-000/);
    expect(frame).not.toMatch(/▌ echo row-100/);
    await r.press('\x1b[B');
    await r.press('\x1b[6~'); // PgDn
    frame = r.lastFrame();
    expect(frame).not.toMatch(/▌ echo row-000/);
    await r.press('\x1b[F'); // End
    expect(r.lastFrame()).toMatch(/▌ echo row-119/);
    await r.press('\x1b[H'); // Home
    expect(r.lastFrame()).toMatch(/▌ echo row-000/);
    expect(frame.split('\n').length).toBeLessThan(24);
    await r.press('\x1b'); // Esc leaves the pager; it does not deny
    await r.settle(40);
    expect(got()).toBeUndefined();
    expect(r.lastFrame()).toMatch(/lines hidden/);
    await r.press('v');
    await r.press('v');
    expect(r.lastFrame()).toMatch(/lines hidden/);
  });

  it('a very long single line is wrapped and cut too', async () => {
    const { r } = await bigGate({ command: `echo ${'x'.repeat(20_000)}`, rows: 24, columns: 60 });
    const frame = r.lastFrame();
    expect(frame).toContain('Approval needed');
    expect(frame.split('\n').length).toBeLessThan(24);
    expect(frame).toMatch(/lines hidden/);
  });

  it('a 12-row terminal still shows the title and the keys', async () => {
    const { r } = await bigGate({ command: lines(50, (i) => `echo ${i}`), rows: 12 });
    const frame = r.lastFrame();
    expect(frame).toContain('Approval needed');
    expect(frame).toMatch(/y\s+allow once/);
  });

  it('a narrow terminal stacks the keys and keeps them', async () => {
    const { r } = await bigGate({
      command: lines(60, (i) => `echo ${i}`),
      rows: 24,
      columns: 40,
    });
    const frame = r.lastFrame();
    expect(frame).toContain('Approval needed');
    expect(frame).toMatch(/y\s+allow once/);
    expect(frame).toMatch(/n\s+deny/);
    expect(frame.split('\n').length).toBeLessThan(24);
  });

  it('plain mode is cut as well, every gate row carries the program mark, and v works', async () => {
    const { r } = await bigGate({
      command: lines(100, (i) => `echo ${i}`),
      rows: 24,
      env: { INK_SCREEN_READER: 'true' },
    });
    const frame = r.lastFrame();
    expect(frame).toContain('[GATE] Approval needed');
    expect(frame).toMatch(/lines hidden/);
    expect(frame).toContain('Press v to read all of it');
    const all = frame.split('\n');
    const from = all.findIndex((l) => l.includes('[GATE]'));
    for (const l of all.slice(from).filter((x) => x.trim() !== '')) {
      if (/^(suggest|auto|full-auto)\s/.test(l)) continue; // the status line below the gate
      expect(/^\[GATE\]( |$)/.test(l), l).toBe(true);
    }
    await r.press('v');
    expect(r.lastFrame()).toMatch(/rows \d+-\d+ of \d+/);
  });
});
