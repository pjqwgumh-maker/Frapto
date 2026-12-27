// SPDX-License-Identifier: Apache-2.0
//
// The screen side of MCP and the sandbox: /mcp, /sandbox, /status, the status line, late warnings, and the approval of
// an external (MCP) tool, which is marked as untrusted and can never be remembered.
import { vi } from 'vitest';
vi.hoisted(() => {
  process.env['FORCE_COLOR'] = '3';
  delete process.env['NO_COLOR'];
});
import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovalDecision, McpServerStatus } from '@frapto/agent-core';
import { App } from './App.tsx';
import { detectTheme } from './theme.ts';
import { createFakeHost, renderForTest, type FakeHost, type TestRender } from './testing.tsx';

const theme = detectTheme({ LANG: 'en_US.UTF-8' }, { isTTY: true, getColorDepth: () => 24 });
const plainTheme = detectTheme(
  { LANG: 'en_US.UTF-8', NO_COLOR: '1', TERM: 'dumb' },
  { isTTY: false },
);
const ENTER = '\r';
let live: TestRender[] = [];
afterEach(() => {
  for (const r of live) r.unmount();
  live = [];
});
function mount(host: FakeHost, o: { columns?: number; plain?: boolean } = {}): TestRender {
  const r = renderForTest(
    <App
      host={host}
      theme={o.plain === true ? plainTheme : theme}
      onExit={() => undefined}
      approvalGuardMs={0}
      batchMs={0}
    />,
    { columns: o.columns ?? 100, rows: 40 },
  );
  live.push(r);
  return r;
}
const srv = (over: Partial<McpServerStatus> = {}): McpServerStatus => ({
  name: 'files',
  state: 'ready',
  tools: 3,
  dropped: 0,
  sandbox: 'none',
  cwd: 'private',
  listChanged: 0,
  ...over,
});
const flat = (s: string): string => s.replace(/\s+/g, ' ');

describe('/mcp, /sandbox and /status on the screen', () => {
  it('/mcp lists the servers with state, tool count and the not sandboxed words', async () => {
    const host = createFakeHost();
    host.mcp = [srv(), srv({ name: 'docs', state: 'failed', tools: 0, failure: 'start_failed' })];
    const r = mount(host);
    await r.press('/mcp');
    await r.press(ENTER);
    const s = flat(r.screen());
    expect(s).toMatch(/files: ready/);
    expect(s).toMatch(/docs: failed/);
    expect(s).toContain('not sandboxed: the server runs with your full user rights and network');
  });

  it('/mcp with no server says so', async () => {
    const r = mount(createFakeHost());
    await r.press('/mcp');
    await r.press(ENTER);
    expect(flat(r.screen())).toMatch(/No MCP servers/);
  });

  it('/sandbox says none honestly when unavailable', async () => {
    const host = createFakeHost();
    host.sandbox = { status: { state: 'unavailable', reason: 'tool_missing' }, mode: 'auto' };
    const r = mount(host);
    await r.press('/sandbox');
    await r.press(ENTER);
    expect(flat(r.screen())).toMatch(/none \(reason: tool_missing\), commands run without one/);
  });

  it('/status has the sandbox line and the MCP line', async () => {
    const host = createFakeHost();
    host.mcp = [srv()];
    const r = mount(host);
    await r.press('/status');
    await r.press(ENTER);
    const s = flat(r.screen());
    expect(s).toMatch(/Shell sandbox: off/);
    expect(s).toMatch(/MCP servers: 1 \(1 ready, 0 not ready\)/);
  });

  it('the status line shows the MCP count in words, and follows a change of state', async () => {
    const host = createFakeHost();
    host.mcp = [srv({ state: 'starting' })];
    const r = mount(host);
    await r.settle();
    expect(flat(r.screen())).toMatch(/MCP 0\/1 ready/);
    host.mcp = [srv({ state: 'ready' })];
    host.changeMcp();
    await r.settle();
    expect(flat(r.screen())).toMatch(/MCP 1\/1 ready/);
  });

  it('no server: the status line has no MCP part', async () => {
    const r = mount(createFakeHost());
    await r.settle();
    expect(r.screen()).not.toMatch(/MCP/);
  });

  it('a warning that arrives late (a started server, a blocked tool) is shown, cleaned', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.settle();
    host.lateWarning('MCP tool "x" is blocked\u001b[2J since its definition changed');
    await r.settle();
    const s = flat(r.screen());
    expect(s).toMatch(/blocked/);
    expect(s).not.toContain('\u001b[2J');
  });

  it('a late warning after the screen is gone is not delivered (unmount unsubscribes)', async () => {
    const host = createFakeHost();
    const r = mount(host);
    await r.settle();
    expect(host.mcpListeners()).toBe(1);
    r.unmount();
    expect(host.mcpListeners()).toBe(0);
  });
});

describe('the approval of an external tool', () => {
  async function ask(
    tool: string,
    canRemember: boolean,
    o: { plain?: boolean } = {},
  ): Promise<{ r: TestRender; got: () => ApprovalDecision | undefined }> {
    const host = createFakeHost();
    const r = mount(host, o);
    await r.press('go');
    await r.press(ENTER);
    const t = host.turns[0]!;
    t.emit({ type: 'turn_started', turn: 1 });
    t.emit({
      type: 'tool_proposed',
      id: 'c1',
      tool,
      summary: { summary: `Call ${tool}`, paths: [] },
    });
    let result: ApprovalDecision | undefined;
    void host
      .ask(t, {
        id: 'c1',
        tool,
        canRemember,
        summary: { summary: `Call ${tool}`, paths: [] },
        reason: 'the tool always asks',
      })
      .then((d) => {
        result = d;
      });
    await r.settle();
    return { r, got: () => result };
  }

  it('the approval screen marks an external tool and offers no always-approve', async () => {
    const { r, got } = await ask('mcp__files__read_all', false);
    const s = flat(r.screen());
    expect(s).toMatch(/external tool \(untrusted\)/);
    expect(s).not.toMatch(/always allow/);
    await r.press('a');
    await r.settle();
    expect(got()).toBeUndefined();
    await r.press('y');
    await r.settle();
    expect(got()).toBe('approve');
  });

  it('even a request that says it can be remembered does not offer it for an external tool', async () => {
    const { r, got } = await ask('mcp__files__read_all', true);
    expect(flat(r.screen())).not.toMatch(/always allow/);
    await r.press('a');
    await r.settle();
    expect(got()).toBeUndefined();
  });

  it('an ordinary tool has no such mark, and can still be remembered', async () => {
    const { r } = await ask('run_command', true);
    const s = flat(r.screen());
    expect(s).not.toMatch(/external tool/);
    expect(s).toMatch(/always allow/);
  });

  it('the plain (screen reader) form carries the mark and no a key', async () => {
    const { r } = await ask('mcp__files__read_all', false, { plain: true });
    const s = flat(r.screen());
    expect(s).toMatch(/external tool \(untrusted\)/);
    expect(s).not.toMatch(/always allow|or a to/);
  });
});
