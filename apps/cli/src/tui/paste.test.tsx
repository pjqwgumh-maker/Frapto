// SPDX-License-Identifier: Apache-2.0
//
// C1: a pasted text that carries its own bracketed-paste end marker must not type the rest of itself.
import { vi } from 'vitest';
vi.hoisted(() => {
  process.env['FORCE_COLOR'] = '3';
  delete process.env['NO_COLOR'];
});
import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovalDecision } from '@frapto/agent-core';
import { App } from './App.tsx';
import { detectTheme } from './theme.ts';
import { createFakeHost, renderForTest, type FakeHost, type TestRender } from './testing.tsx';

const theme = detectTheme({ LANG: 'en_US.UTF-8' }, { isTTY: true, getColorDepth: () => 24 });
const START = '\x1b[200~';
const END = '\x1b[201~';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let live: TestRender[] = [];
afterEach(() => {
  for (const r of live) r.unmount();
  live = [];
});

function mount(host: FakeHost, guard = 0): TestRender {
  const r = renderForTest(
    <App host={host} theme={theme} onExit={() => undefined} approvalGuardMs={guard} batchMs={0} />,
    { columns: 80 },
  );
  live.push(r);
  return r;
}

async function atGate(): Promise<{
  r: TestRender;
  host: FakeHost;
  got: () => ApprovalDecision | undefined;
}> {
  const host = createFakeHost();
  const r = mount(host);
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
  void host.ask(t, { id: 'c1' }).then((d) => {
    result = d;
  });
  await r.settle();
  return { r, host, got: () => result };
}

describe('a paste owns its own end', () => {
  it('"junk END y END" at a gate does not approve', async () => {
    const { r, got } = await atGate();
    await r.press(`${START}junk${END}y${END}`);
    await r.settle(300);
    expect(got()).toBeUndefined();
  });

  it('the same, split into every possible two chunks', async () => {
    const payload = `${START}junk${END}y${END}`;
    for (let cut = 1; cut < payload.length; cut++) {
      const { r, got } = await atGate();
      r.stdin.write(payload.slice(0, cut));
      await r.settle(2);
      r.stdin.write(payload.slice(cut));
      await r.settle(40);
      expect(got(), `cut at ${cut}`).toBeUndefined();
      r.unmount();
    }
  });

  it('a paste whose text ends with y and a newline does not approve either', async () => {
    const { r, got } = await atGate();
    await r.press(`${START}y\n${END}`);
    await r.press('y');
    await r.settle(150);
    expect(got()).toBeUndefined();
  });

  it('"/approval full-auto confirm END CR" at the prompt neither switches the mode nor sends', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press(`${START}/approval full-auto confirm${END}\r`);
    await r.settle(300);
    expect(host.calls).toEqual([]);
    expect(host.turns).toHaveLength(0);
    expect(r.lastFrame()).toContain('/approval full-auto confirm');
  });

  it('"hello END CR" at the prompt puts hello in the editor and sends nothing', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press(`${START}hello${END}\r`);
    await r.settle(300);
    expect(host.turns).toHaveLength(0);
    expect(r.lastFrame()).toContain('hello');
  });

  it('the same, with the tail in a second chunk after a short pause', async () => {
    const host = createFakeHost();
    const r = mount(host);
    r.stdin.write(`${START}hello${END}`);
    await r.settle(20);
    r.stdin.write('\r');
    await r.settle(300);
    expect(host.turns).toHaveLength(0);
  });

  it('a stray end marker (no paste open) is dropped and the keys around it die with it', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press(`/new${END}\r`);
    await r.settle(300);
    expect(host.turns).toHaveLength(0);
    expect(host.calls).toEqual([]);
  });

  it('a pasted trailing newline never submits, and the text still reaches the editor', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press(`${START}abc\n${END}`);
    await r.settle(300);
    expect(host.turns).toHaveLength(0);
    expect(r.lastFrame()).toContain('abc');
  });

  it('after a paste only Ctrl-C works for a while; later typing works again', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press(`${START}abc${END}`);
    await r.press('Z');
    expect(r.lastFrame()).not.toContain('abcZ');
    await sleep(300);
    await r.press('Q');
    expect(r.lastFrame()).toContain('abcQ');
  });

  it('control and escape bytes inside a paste are inert text', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.press(`${START}a\x1b[2Jb\x03c${END}`);
    await r.settle(300);
    expect(r.terminal.unexpected).toEqual([]);
    expect(r.lastFrame()).toContain('a');
  });
});
