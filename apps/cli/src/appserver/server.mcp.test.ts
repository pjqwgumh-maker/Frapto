// SPDX-License-Identifier: Apache-2.0
//
// What the app-server tells a client about the shell sandbox and the MCP servers of a session (Task 13): honest (the
// sandbox is "active" only when the runtime's own self-test said so), complete enough (every server, its state, its
// tool count, whether it is sandboxed) and narrow (names and states: nothing that launches a server, no text that a
// server supplied). Fake runtimes first; the real composition root (real servers) at the end.
import {
  PermissionEngine,
  createRedactor,
  emptyRules,
  type McpServerStatus,
} from '@frapto/agent-core';
import { MAX_WARNINGS, MAX_WARNING_CHARS } from '@frapto/app-server-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fakeMcp,
  makeRig,
  settle,
  until,
  type FakeMcp,
  type FakeRuntimeOptions,
  type Rig,
} from './testkit.ts';
import {
  answer,
  approvalRequests,
  call,
  makeTool,
  notes,
  reply,
  scenario,
  toolCalls,
} from './turnkit.ts';

let rig: Rig;
afterEach(() => rig?.cleanup());

const status = (over: Partial<McpServerStatus> & { name: string }): McpServerStatus => ({
  state: 'ready',
  tools: 2,
  dropped: 0,
  sandbox: 'active',
  cwd: 'private',
  listChanged: 0,
  ...over,
});

/** A rig whose runtimes have the sandbox and the MCP manager `scenario` gives. */
function rigWith(
  make: () => Partial<FakeRuntimeOptions>,
  over: Parameters<typeof makeRig>[0] = {},
): Rig {
  const r = makeRig(over);
  r.store.scenario = () => make();
  return r;
}

const sandboxOn = {
  status: { state: 'active', kind: 'bubblewrap', network: true, unixSockets: false },
  mode: 'auto',
} as const;

describe('session.start reports the sandbox state the self-test found', () => {
  it('unavailable is reported as unavailable with its reason, never as active', async () => {
    rig = rigWith(() => ({
      sandbox: { status: { state: 'unavailable', reason: 'self_test_failed' }, mode: 'auto' },
    }));
    await rig.init();
    const r = await rig.call('session.start', { cwd: rig.workspace });
    expect(r.result!['sandbox']).toEqual({
      state: 'unavailable',
      mode: 'auto',
      reason: 'self_test_failed',
    });
    expect(JSON.stringify(r.result)).not.toContain('active');
  });

  it('required with no sandbox says unavailable and required (commands are refused), not off', async () => {
    rig = rigWith(() => ({
      sandbox: { status: { state: 'unavailable', reason: 'tool_missing' }, mode: 'required' },
    }));
    await rig.init();
    const r = await rig.call('session.start', { cwd: rig.workspace });
    expect(r.result!['sandbox']).toEqual({
      state: 'unavailable',
      mode: 'required',
      reason: 'tool_missing',
    });
  });

  it('active says what the self-test saw: the kind, the network, and that unix sockets are not isolated', async () => {
    rig = rigWith(() => ({ sandbox: sandboxOn }));
    await rig.init();
    const r = await rig.call('session.start', { cwd: rig.workspace });
    expect(r.result!['sandbox']).toEqual({
      state: 'active',
      mode: 'auto',
      kind: 'bubblewrap',
      network: true,
      unixSockets: false,
    });
    // network not seen cut (macOS): said as it is
    rig = rigWith(() => ({
      sandbox: {
        status: { state: 'active', kind: 'seatbelt', network: false, unixSockets: false },
        mode: 'auto',
      },
    }));
    await rig.init();
    const m = await rig.call('session.start', { cwd: rig.workspace });
    expect(m.result!['sandbox']).toMatchObject({ kind: 'seatbelt', network: false });
  });

  it('off is off, and a mode of off is never reported as active whatever the status says', async () => {
    rig = rigWith(() => ({ sandbox: { status: { state: 'off' }, mode: 'off' } }));
    await rig.init();
    const r = await rig.call('session.start', { cwd: rig.workspace });
    expect(r.result!['sandbox']).toEqual({ state: 'off', mode: 'off' });
    rig = rigWith(() => ({ sandbox: { status: sandboxOn.status, mode: 'off' } }));
    await rig.init();
    const odd = await rig.call('session.start', { cwd: rig.workspace });
    expect(odd.result!['sandbox']).toEqual({ state: 'off', mode: 'off' });
  });

  it('a runtime that knows neither the sandbox nor MCP gives an answer without the members (an old shape)', async () => {
    rig = makeRig();
    await rig.init();
    const r = await rig.call('session.start', { cwd: rig.workspace });
    expect(r.ok).toBe(true);
    expect(r.result).not.toHaveProperty('sandbox');
    expect(r.result).not.toHaveProperty('mcp');
  });

  it('session.resume carries them as well', async () => {
    rig = rigWith(() => ({ sandbox: sandboxOn, mcp: fakeMcp([status({ name: 'files' })]) }));
    const id = await rig.open();
    await rig.call('session.close', { sessionId: id });
    const r = await rig.call('session.resume', { cwd: rig.workspace, sessionId: id });
    expect(r.ok).toBe(true);
    expect(r.result!['sandbox']).toMatchObject({ state: 'active' });
    expect(r.result!['mcp']).toHaveLength(1);
  });
});

describe('the mcp entries', () => {
  it('mcp entries carry the per-server sandbox state, the state and the counts', async () => {
    const mcp = fakeMcp([
      status({ name: 'files', sandbox: 'active' }),
      status({ name: 'web', state: 'starting', tools: 0, sandbox: 'none', cwd: 'project' }),
      status({ name: 'local', state: 'idle', sandbox: 'off', dropped: 2, blocked: 1 }),
      status({ name: 'bad', state: 'failed', tools: 0, failure: 'startup_timeout' }),
      status({ name: 'off', state: 'disabled', tools: 0 }),
      status({ name: 'again', state: 'reconnecting' }),
    ]);
    rig = rigWith(() => ({ mcp }));
    await rig.init();
    const r = await rig.call('session.start', { cwd: rig.workspace });
    expect(r.result!['mcp']).toEqual([
      { name: 'files', state: 'ready', tools: 2, sandbox: 'active', cwd: 'private' },
      { name: 'web', state: 'starting', tools: 0, sandbox: 'none', cwd: 'project' },
      {
        name: 'local',
        state: 'idle',
        tools: 2,
        dropped: 2,
        blocked: 1,
        sandbox: 'off',
        cwd: 'private',
      },
      {
        name: 'bad',
        state: 'failed',
        tools: 0,
        sandbox: 'active',
        cwd: 'private',
        failure: 'startup_timeout',
      },
      { name: 'off', state: 'disabled', tools: 0, sandbox: 'active', cwd: 'private' },
      { name: 'again', state: 'reconnecting', tools: 2, sandbox: 'active', cwd: 'private' },
    ]);
  });

  it('no MCP server configured: the member is left out (a client cannot tell "none" from "an old server")', async () => {
    rig = rigWith(() => ({}));
    await rig.init();
    const r = await rig.call('session.start', { cwd: rig.workspace });
    expect(r.result).not.toHaveProperty('mcp');
  });

  it('mcp status holds names and states only', async () => {
    const CANARY = 'CANARY-launch-line-7731';
    // a manager's status object that carries more than it should (a future field, a bug): none of it may get out
    const dirty = {
      ...status({ name: 'files' }),
      command: `/usr/bin/${CANARY}`,
      args: [`--token=${CANARY}`],
      env: { API_KEY: CANARY },
      cwdPath: `/home/${CANARY}`,
      message: `server said ${CANARY}`,
    } as McpServerStatus;
    const mcp = fakeMcp([dirty]);
    rig = rigWith(() => ({ mcp }));
    const id = await rig.open();
    await settle(3);
    mcp.change([{ ...dirty, state: 'failed', failure: 'crashed' }]);
    await until(() => notes(rig, id, 'mcp.status').length === 1, 'mcp.status');
    expect(JSON.stringify(rig.out)).not.toContain(CANARY);
    const start = rig.out.find(
      (m) => (m['result'] as { sessionId?: string } | undefined)?.sessionId,
    );
    expect(
      Object.keys(((start!['result'] as Record<string, unknown>)['mcp'] as object[])[0]!).sort(),
    ).toEqual(['cwd', 'name', 'sandbox', 'state', 'tools']);
  });

  it('a name or a failure that is not plain is not passed on: the entry is left out, the code is dropped', async () => {
    const mcp = fakeMcp([
      status({ name: 'ok' }),
      status({ name: 'evil\u001b]0;pwn\u0007' }),
      status({ name: 'x'.repeat(65) }),
      status({ name: 'broken', state: 'failed', failure: 'Not A Code \u001b[31m' as never }),
    ]);
    rig = rigWith(() => ({ mcp }));
    await rig.init();
    const r = await rig.call('session.start', { cwd: rig.workspace });
    const list = r.result!['mcp'] as { name: string; failure?: string }[];
    expect(list.map((e) => e.name)).toEqual(['ok', 'broken']);
    expect(list[1]).not.toHaveProperty('failure');
    expect(JSON.stringify(r.result)).not.toContain('\u001b');
  });

  it('at most MAX_MCP_SERVERS entries (the first ones)', async () => {
    const many = Array.from({ length: 12 }, (_, i) => status({ name: `s${i}` }));
    rig = rigWith(() => ({ mcp: fakeMcp(many) }));
    await rig.init();
    const r = await rig.call('session.start', { cwd: rig.workspace });
    expect((r.result!['mcp'] as { name: string }[]).map((e) => e.name)).toEqual(
      many.slice(0, 8).map((e) => e.name),
    );
  });
});

describe('the servers start in the background: changes arrive as mcp.status', () => {
  const starting = [status({ name: 'files', state: 'starting', tools: 0 })];

  it('a change is told after the answer, as the whole list, taking no number of the stream', async () => {
    const mcp = fakeMcp(starting);
    rig = rigWith(() => ({ mcp }));
    const id = await rig.open();
    await settle(3);
    expect(notes(rig, id, 'mcp.status')).toEqual([]);
    mcp.change([status({ name: 'files', state: 'ready', tools: 3 })]);
    mcp.change([status({ name: 'files', state: 'reconnecting', tools: 3 })]);
    await until(() => notes(rig, id, 'mcp.status').length === 2, 'two statuses');
    const list = notes(rig, id, 'mcp.status');
    expect(list.map((n) => (n['servers'] as { state: string }[])[0]!.state)).toEqual([
      'ready',
      'reconnecting',
    ]);
    // mcp.status takes no number: the notifications that do count still rise by one, with none missing
    const counted = notes(rig, id)
      .filter((n) => n['method'] !== 'mcp.status')
      .map((n) => n['seq'] as number);
    expect(counted).toEqual(counted.map((_, i) => i + 1));
    expect(list.map((n) => n['seq'])).toEqual([1, 1]);
    // the answer was written before the first notification
    const answered = rig.out.findIndex(
      (m) => (m['result'] as { sessionId?: string } | undefined)?.sessionId === id,
    );
    const first = rig.out.findIndex((m) => m['method'] === 'mcp.status');
    expect(first).toBeGreaterThan(answered);
  });

  it('a status that says nothing new (the same list, a counter that is not on the wire) is not told again', async () => {
    const mcp = fakeMcp(starting);
    rig = rigWith(() => ({ mcp }));
    const id = await rig.open();
    await settle(3);
    mcp.change([{ ...starting[0]!, listChanged: 1 }]);
    mcp.change([{ ...starting[0]!, listChanged: 2 }]);
    mcp.change(starting);
    await settle(5);
    expect(notes(rig, id, 'mcp.status')).toEqual([]);
    mcp.change([status({ name: 'files' })]);
    await until(() => notes(rig, id, 'mcp.status').length === 1, 'one status');
  });

  it('a change between the answer and the first look is not lost', async () => {
    const mcp = fakeMcp(starting);
    rig = rigWith(() => ({ mcp }));
    const a = await rig.init();
    expect(a.ok).toBe(true);
    const started = rig.call('session.start', { cwd: rig.workspace });
    // the manager moves on while the answer is being written
    mcp.change([status({ name: 'files', state: 'ready' })]);
    const r = await started;
    const id = r.result!['sessionId'] as string;
    const told = (r.result!['mcp'] as { state: string }[])[0]!.state;
    await settle(10);
    const later = notes(rig, id, 'mcp.status');
    // the client ends up knowing `ready`: in the answer, or by a notification
    const last =
      later.length > 0 ? (later.at(-1)!['servers'] as { state: string }[])[0]!.state : told;
    expect(last).toBe('ready');
  });

  it('only a session of its own: a status of one session is not told to another', async () => {
    const one = fakeMcp(starting);
    const two = fakeMcp(starting);
    const feeds = [one, two];
    rig = rigWith(() => ({ mcp: feeds.shift()! }));
    const a = await rig.open();
    const b = (await (
      await rig.call('session.start', { cwd: rig.project('p2') })
    ).result!['sessionId']) as string;
    two.change([status({ name: 'files' })]);
    await until(() => notes(rig, b, 'mcp.status').length === 1, 'status of b');
    expect(notes(rig, a, 'mcp.status')).toEqual([]);
  });

  it('closing the session stops listening, and nothing is told after the close', async () => {
    const mcp = fakeMcp(starting);
    rig = rigWith(() => ({ mcp }));
    const id = await rig.open();
    await settle(3);
    expect(mcp.listeners).toBe(1);
    await rig.call('session.close', { sessionId: id });
    await settle(3);
    expect(mcp.listeners).toBe(0);
    const before = rig.out.length;
    mcp.change([status({ name: 'files' })]);
    await settle(3);
    expect(rig.out).toHaveLength(before);
  });

  it('a listener that cannot be told (the list is not valid) does not break the manager', async () => {
    const mcp: FakeMcp = fakeMcp(starting);
    rig = rigWith(() => ({ mcp }));
    const id = await rig.open();
    await settle(3);
    expect(() => mcp.change(null as never)).not.toThrow();
    mcp.change([status({ name: 'files' })]);
    await until(() => notes(rig, id, 'mcp.status').length === 1, 'recovered');
  });
});

describe('late warnings: what the servers say after session.start has answered', () => {
  const lines = (id: string): string[] =>
    notes(rig, id, 'session.warning').map((n) => n['text'] as string);

  it('a warning the start produced after the answer is told once as session.warning', async () => {
    let ready!: (w: string[]) => void;
    const mcpReady = new Promise<string[]>((r) => (ready = r));
    rig = makeRig();
    rig.store.scenario = () => ({ mcp: fakeMcp([]), mcpReady, warnings: ['early line'] });
    const id = await rig.open();
    await settle(3);
    const rtRef = rig.store.built[0];
    expect(rtRef).toBeDefined();
    // compose pushes what the start said into `warnings` and then resolves `mcpReady`
    rtRef!.warnings.push('MCP server "web" failed to start (startup_timeout).');
    ready(['MCP server "web" failed to start (startup_timeout).']);
    await until(() => lines(id).length === 1, 'late warning');
    expect(lines(id)).toEqual(['MCP server "web" failed to start (startup_timeout).']);
    await settle(5);
    expect(lines(id)).toHaveLength(1);
    // the one of the answer was in the answer, not told again
    expect(lines(id)).not.toContain('early line');
  });

  it('a warning that was already in the answer is not told again when mcpReady settles', async () => {
    rig = makeRig();
    rig.store.scenario = () => ({
      mcp: fakeMcp([]),
      mcpReady: Promise.resolve(['MCP: fine']),
      warnings: ['MCP: fine'],
    });
    const id = await rig.open();
    await settle(10);
    expect(lines(id)).toEqual([]);
  });

  it('a tool blocked by a reconnect (the rug pull) reaches the client at once, cleaned and redacted', async () => {
    const SECRET = 'sk-test-SECRET-1234567890';
    rig = makeRig({ redact: createRedactor([SECRET]) });
    rig.store.scenario = () => ({ mcp: fakeMcp([]), redact: createRedactor([SECRET]) });
    const id = await rig.open();
    await settle(3);
    const rt = rig.store.built[0]!;
    rt.tellMcp(`MCP server "files": tool "x\u001b[31m${SECRET}" changed since the start\u0007`);
    await until(() => lines(id).length === 1, 'rug-pull warning');
    const text = lines(id)[0]!;
    expect(text).not.toContain('\u001b');
    expect(text).not.toContain('\u0007');
    expect(text).not.toContain(SECRET);
    expect(text).toContain('changed since the start');
  });

  it('a flood of warnings is cut at MAX_WARNINGS lines of at most MAX_WARNING_CHARS', async () => {
    rig = makeRig();
    rig.store.scenario = () => ({ mcp: fakeMcp([]) });
    const id = await rig.open();
    await settle(3);
    const rt = rig.store.built[0]!;
    for (let i = 0; i < MAX_WARNINGS * 3; i++)
      rt.tellMcp(`${i}: ${'w'.repeat(2 * MAX_WARNING_CHARS)}`);
    await settle(10);
    const told = lines(id);
    expect(told).toHaveLength(MAX_WARNINGS);
    for (const l of told) expect([...l].length).toBeLessThanOrEqual(MAX_WARNING_CHARS);
  });

  it('closing the session stops listening to warnings', async () => {
    rig = makeRig();
    rig.store.scenario = () => ({ mcp: fakeMcp([]) });
    const id = await rig.open();
    const rt = rig.store.built[0]!;
    await settle(3);
    expect(rt.mcpWarningListeners()).toBe(1);
    await rig.call('session.close', { sessionId: id });
    await settle(3);
    expect(rt.mcpWarningListeners()).toBe(0);
  });
});

describe('an external tool in the approval', () => {
  const mcpTool = () => {
    const tool = makeTool('mcp__files__read_all', { kind: 'network' });
    return Object.assign(tool, { alwaysAsk: true, trust: 'external' as const });
  };
  const engine = (mode: 'suggest' | 'full-auto', root: string): PermissionEngine =>
    new PermissionEngine({
      mode,
      user: emptyRules(),
      project: emptyRules(),
      root,
      platform: 'linux',
      homes: ['/nonexistent-home'],
    });
  const twice = [
    toolCalls([call('mcp__files__read_all', {}, 'c1')]),
    toolCalls([call('mcp__files__read_all', {}, 'c2')]),
    answer('done'),
  ];

  it('an approval request for an mcp tool cannot be remembered, even in full-auto', async () => {
    rig = makeRig();
    const tool = mcpTool();
    const sc = scenario(twice, [tool as never], {
      gate: engine('full-auto', rig.workspace) as never,
    });
    rig.store.scenario = sc.make;
    const id = await rig.open();
    await rig.call('session.send', { sessionId: id, text: 'go' });
    await until(() => approvalRequests(rig).length === 1, 'first approval.request');
    const q = approvalRequests(rig)[0]!;
    expect(q.params).toMatchObject({ tool: 'mcp__files__read_all', canRemember: false });
    // "always" is not a way to remember here: it counts as a plain yes ...
    reply(rig, q.id, { decision: 'approve_always' });
    // ... so the same call is asked again, and again can not be remembered
    await until(() => approvalRequests(rig).length === 2, 'second approval.request');
    expect(approvalRequests(rig)[1]!.params).toMatchObject({ canRemember: false });
    reply(rig, approvalRequests(rig)[1]!.id, { decision: 'approve' });
    await until(() => notes(rig, id, 'turn.completed').length === 1, 'turn.completed');
    expect(tool.runs).toBe(2);
    expect(notes(rig, id, 'approval.resolved').map((n) => n['decision'])).toEqual([
      'approve',
      'approve',
    ]);
  });

  it('an mcp tool call without an answer is rejected like any other (the timeout)', async () => {
    rig = makeRig();
    const tool = mcpTool();
    const sc = scenario(twice, [tool as never], {
      gate: engine('full-auto', rig.workspace) as never,
    });
    rig.store.scenario = sc.make;
    const id = await rig.open();
    await rig.call('session.send', { sessionId: id, text: 'go' });
    await until(() => approvalRequests(rig).length === 1, 'approval.request');
    rig.clock.advance(600_000);
    await until(() => approvalRequests(rig).length === 2, 'the next call asks again');
    rig.clock.advance(600_000);
    await until(() => notes(rig, id, 'turn.completed').length === 1, 'turn.completed');
    expect(tool.runs).toBe(0);
    expect(notes(rig, id, 'approval.cancelled').map((n) => n['reason'])).toEqual([
      'timeout',
      'timeout',
    ]);
    expect(notes(rig, id, 'tool.completed').every((n) => n['isError'] === true)).toBe(true);
  });
});
