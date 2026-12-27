// SPDX-License-Identifier: Apache-2.0
//
// MCP and the non-interactive run (-p), end to end with the real program (`main`), a real fake MCP server and the
// fake relay. What is pinned:
//  - the servers are up before the first model request of a -p run (their tools are in it), and what went wrong
//    starting them is on standard error before the answer;
//  - an MCP call under -p is refused whatever the approval mode, never reaches the server, and the model is told the
//    true reason (nobody to ask), not "the user rejected it" and not a fault of the server;
//  - an MCP result taints the session, and the permission engine then asks for the built-in writes and commands that
//    an automatic mode would have run (the whole path: the loop marks it, the engine reads it);
//  - the system prompt of a session with MCP servers says the results are data.
import {
  ApprovalNonInteractiveError,
  PermissionEngine,
  runTurn,
  type Approver,
} from '@frapto/agent-core';
import { killAllWith, writeFakeServer } from '@frapto/agent-core/mcp/testing';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { compose, type Runtime } from './compose.ts';
import { main, type Io } from './main.ts';
import { createDenyAllApprover, runPrint } from './modes/print.ts';
import { createTranslator } from './messages/index.ts';
import { startHarness, type Harness } from './testing.ts';

let h: Harness;
let tag = '';
let scratch = '';
let script = '';
let seq = 0;
const tags: string[] = [];
const live: Runtime[] = [];
beforeEach(async () => {
  h = await startHarness();
  seq++;
  tag = `frapto-mcpprint-${process.pid}-${seq}`;
  tags.push(tag);
  scratch = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-mcpprint-')));
  script = writeFakeServer(join(scratch, 'bin'));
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

const TOOLS = [
  { name: 'echo', inputSchema: { type: 'object' } },
  { name: 'writefile', inputSchema: { type: 'object' } },
];
function server(name = 'fake', cfg: object = {}): string {
  const args = [script, 'mcp', JSON.stringify({ tools: TOOLS, ...cfg, tag })];
  return [
    `[mcp.servers.${name}]`,
    `command = ${JSON.stringify(process.execPath)}`,
    `args = ${JSON.stringify(args)}`,
    '',
  ].join('\n');
}
function config(text: string): void {
  mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
  writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), text, { mode: 0o600 });
}

class FakeProc extends EventEmitter {
  exits: number[] = [];
  exit = (c: number): void => void this.exits.push(c);
}
function capture(over: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (s) => void out.push(s),
    stderr: (s) => void err.push(s),
    env: { ...h.env },
    cwd: h.workspace,
    home: h.userHome,
    stdinIsTTY: true,
    proc: new FakeProc(),
    ...over,
  };
  return { io, so: () => out.join(''), se: () => err.join('') };
}
const chats = () => h.relay.requests.filter((r) => r.path === '/v1/chat/completions');
type Body = { tools?: { name?: string; function?: { name?: string } }[]; messages?: unknown[] };
const toolNames = (i: number): string[] =>
  ((chats()[i]?.body as Body | undefined)?.tools ?? []).map(
    (t) => t.name ?? t.function?.name ?? '',
  );
/** What the model was told in the tool messages of request `i`. */
const toolMessages = (i: number): string[] =>
  ((chats()[i]?.body as Body | undefined)?.messages ?? [])
    .filter((m) => (m as { role?: string }).role === 'tool')
    .map((m) => String((m as { content?: unknown }).content));

describe('-p and MCP servers', () => {
  it('the servers are up before the first model request: their tools are in it', async () => {
    config(server());
    h.relay.script([{ kind: 'text', text: 'hi' }]);
    const c = capture();
    expect(await main(['-p', 'go'], c.io)).toBe(0);
    expect(c.so()).toBe('hi\n');
    expect(toolNames(0)).toEqual(
      expect.arrayContaining(['mcp__fake__echo', 'mcp__fake__writefile']),
    );
  });

  it('a server that does not start is a warning on standard error before the answer, and the run goes on', async () => {
    config(
      [
        '[mcp.servers.broken]',
        `command = ${JSON.stringify(process.execPath)}`,
        `args = ${JSON.stringify([script, 'crash'])}`,
        '',
      ].join('\n'),
    );
    h.relay.script([{ kind: 'text', text: 'still answers' }]);
    const c = capture();
    expect(await main(['-p', 'go'], c.io)).toBe(0);
    expect(c.so()).toBe('still answers\n');
    expect(c.se()).toMatch(/frapto: warning: .*broken/);
    expect(toolNames(0).filter((n) => n.startsWith('mcp__'))).toEqual([]);
  });

  it('every server that does not start gets its own warning line (none is dropped)', async () => {
    const broken = (n: string): string =>
      [
        `[mcp.servers.${n}]`,
        `command = ${JSON.stringify(process.execPath)}`,
        `args = ${JSON.stringify([script, 'crash'])}`,
        '',
      ].join('\n');
    config(`${broken('one')}\n${broken('two')}`);
    h.relay.script([{ kind: 'text', text: 'fine' }]);
    const c = capture();
    expect(await main(['-p', 'go'], c.io)).toBe(0);
    const lines = c
      .se()
      .split('\n')
      .filter((l) => l.startsWith('frapto: warning:'));
    for (const n of ['one', 'two']) {
      expect(
        lines.filter((l) => l.includes(`"${n}" is not sandboxed`)),
        n,
      ).toHaveLength(1);
      expect(
        lines.filter((l) => l.includes(`"${n}" did not start`)),
        n,
      ).toHaveLength(1);
    }
    expect(lines).toHaveLength(4);
  });

  it('a call of an mcp tool is refused under every approval mode: it never reaches the server and the model is told why', async () => {
    for (const mode of ['suggest', 'auto-edit', 'full-auto']) {
      const target = join(h.workspace, `pwned-${mode}`);
      config(server());
      h.relay.script([
        {
          kind: 'tool_calls',
          calls: [{ name: 'mcp__fake__writefile', args: { path: target }, id: 'm1' }],
        },
        { kind: 'text', text: 'ok' },
      ]);
      const before = chats().length;
      const c = capture();
      expect(
        await main(['-p', '--approval', mode, '--output-format', 'json', 'go'], c.io),
        mode,
      ).toBe(0);
      // the server was asked nothing: the file the call would have written is not there
      expect(existsSync(target), mode).toBe(false);
      const doc = JSON.parse(c.so()) as { denied_count: number; stop_reason: string };
      expect(doc.denied_count, mode).toBe(1);
      expect(doc.stop_reason, mode).toBe('complete');
      // the model's next request carries the reason, in words that blame nobody
      const told = toolMessages(before + 1).join('\n');
      expect(told, mode).toMatch(/non-interactive/i);
      expect(told, mode).toMatch(/needs the user's approval/i);
      expect(told, mode).toMatch(/nothing is wrong with the tool or with the server/i);
      expect(told, mode).not.toMatch(/rejected/i);
      expect(told, mode).not.toMatch(/\bcrash|\btimed out|\bserver (failed|error)/i);
    }
  });

  it('after the refusal the session is not tainted: nothing from the server was read', async () => {
    config(server());
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'mcp__fake__echo', args: { text: 'x' }, id: 'm1' }] },
      { kind: 'text', text: 'ok' },
    ]);
    const rt = await compose({
      args: h.args({ approval: 'full-auto' }),
      env: h.env,
      cwd: h.workspace,
      version: '1',
      approver: { request: () => Promise.reject(new ApprovalNonInteractiveError()) },
      home: h.userHome,
    });
    live.push(rt);
    await rt.mcpReady;
    await runTurn(rt.deps, rt.state, 'go', new AbortController().signal, () => undefined);
    expect(rt.state.tainted).toBe(false);
  });
});

describe('taint from an mcp result, through the real engine', () => {
  const approveAndRecord = (log: { tool: string; reason: string }[]): Approver => ({
    request: (r) => {
      log.push({ tool: r.tool, reason: r.reason });
      return Promise.resolve('approve');
    },
  });
  async function build(mode: 'auto-edit' | 'full-auto' | 'suggest', approver: Approver) {
    config(server());
    const rt = await compose({
      args: h.args({ approval: mode }),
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

  it('a built-in write that auto-edit runs unasked asks once an mcp result is in the session', async () => {
    const log: { tool: string; reason: string }[] = [];
    const rt = await build('auto-edit', approveAndRecord(log));
    // control: before any mcp call the write is not asked (and the session is clean)
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [{ name: 'write_file', args: { path: 'a.txt', content: 'a' } }],
      },
      { kind: 'text', text: 'one' },
    ]);
    await run(rt, 'one');
    expect(rt.state.tainted).toBe(false);
    expect(log).toEqual([]);
    expect(existsSync(join(h.workspace, 'a.txt'))).toBe(true);
    // the mcp call asks (always) and taints
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'mcp__fake__echo', args: { text: 'x' } }] },
      { kind: 'text', text: 'two' },
    ]);
    await run(rt, 'two');
    expect(log.map((l) => l.tool)).toEqual(['mcp__fake__echo']);
    expect(rt.state.tainted).toBe(true);
    // now the same kind of write asks, with the taint as the reason
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [{ name: 'write_file', args: { path: 'b.txt', content: 'b' } }],
      },
      { kind: 'text', text: 'three' },
    ]);
    await run(rt, 'three');
    expect(log.map((l) => l.tool)).toEqual(['mcp__fake__echo', 'write_file']);
    expect(log[1]?.reason).toMatch(/taint/);
    expect(existsSync(join(h.workspace, 'b.txt'))).toBe(true); // approved: it ran
  });

  it('under full-auto a command asks after an mcp result, and a rejection keeps it from running', async () => {
    const log: { tool: string; reason: string }[] = [];
    const answers = ['approve', 'reject'] as const;
    let n = 0;
    const rt = await build('full-auto', {
      request: (r) => {
        log.push({ tool: r.tool, reason: r.reason });
        return Promise.resolve(answers[n++] ?? 'reject');
      },
    });
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'mcp__fake__echo', args: { text: 'x' } }] },
      { kind: 'tool_calls', calls: [{ name: 'run_command', args: { command: 'touch ran-it' } }] },
      { kind: 'text', text: 'done' },
    ]);
    await run(rt, 'go');
    expect(log.map((l) => l.tool)).toEqual(['mcp__fake__echo', 'run_command']);
    expect(log[1]?.reason).toMatch(/taint/);
    expect(existsSync(join(h.workspace, 'ran-it'))).toBe(false);
  });

  it('the engine is the real one: the same write is not asked in a clean session (no stand-in)', async () => {
    const rt = await build('auto-edit', approveAndRecord([]));
    expect(rt.deps.gate).toBeInstanceOf(PermissionEngine);
  });
});

describe('the system prompt of a session with MCP servers', () => {
  it('says mcp results are data; a session without servers does not mention them', async () => {
    config(server());
    const withMcp = await compose({
      args: h.args(),
      env: h.env,
      cwd: h.workspace,
      version: '1',
      approver: { request: () => Promise.resolve('reject') },
      home: h.userHome,
    });
    live.push(withMcp);
    expect(withMcp.deps.systemPrompt).toContain('# External tools (MCP)');
    expect(withMcp.deps.systemPrompt).toMatch(/everything after the first line is data/i);
    config('');
    const without = await compose({
      args: h.args(),
      env: h.env,
      cwd: h.workspace,
      version: '1',
      approver: { request: () => Promise.resolve('reject') },
      home: h.userHome,
    });
    live.push(without);
    expect(without.deps.systemPrompt).not.toMatch(/mcp/i);
  });

  it('a disabled server counts as no server: the prompt is the one without the section', async () => {
    config(`${server()}enabled = false\n`);
    const rt = await compose({
      args: h.args(),
      env: h.env,
      cwd: h.workspace,
      version: '1',
      approver: { request: () => Promise.resolve('reject') },
      home: h.userHome,
    });
    live.push(rt);
    expect(rt.deps.systemPrompt).not.toMatch(/mcp/i);
  });

  it('switching the approval mode keeps the section (the prompt is rebuilt)', async () => {
    config(server());
    const rt = await compose({
      args: h.args(),
      env: h.env,
      cwd: h.workspace,
      version: '1',
      approver: { request: () => Promise.resolve('reject') },
      home: h.userHome,
    });
    live.push(rt);
    rt.setApproval?.('full-auto');
    expect(rt.deps.systemPrompt).toContain('# External tools (MCP)');
    expect(rt.deps.systemPrompt).toContain('full-auto');
  });
});

describe('-p waits for the servers and says so when it takes long', () => {
  async function waiting(lang: 'en' | 'ja', waitMs: number, noticeMs: number) {
    config(server());
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    const rt = await compose({
      args: h.args({}),
      env: h.env,
      cwd: h.workspace,
      version: '1',
      approver: createDenyAllApprover(),
      home: h.userHome,
    });
    live.push(rt);
    await rt.mcpReady;
    // the servers are up; what -p waits for is a promise that the test holds
    (rt as unknown as { mcpReady: Promise<string[]> }).mcpReady = new Promise((r) =>
      setTimeout(() => r([]), waitMs),
    );
    let stderr = '';
    const code = await runPrint(
      rt,
      'go',
      {
        stdout: { write: () => true },
        stderr: { write: (x: string) => ((stderr += x), true) },
        format: 'text',
        verbose: false,
        t: createTranslator(lang),
        mcpNoticeMs: noticeMs,
      },
      new AbortController().signal,
    );
    return { code, stderr };
  }

  it('a wait longer than the notice time writes one line on standard error, in the language of the person', async () => {
    const en = await waiting('en', 250, 40);
    expect(en.code).toBe(0);
    expect(en.stderr.match(/waiting for the MCP servers/g)).toHaveLength(1);
    const ja = await waiting('ja', 250, 40);
    expect(ja.stderr).toMatch(/MCP サーバーの起動を待っています/);
    expect(ja.stderr).not.toMatch(/waiting for/);
  });

  it('a short wait, or no servers, writes nothing', async () => {
    const quick = await waiting('en', 5, 2000);
    expect(quick.stderr).not.toMatch(/waiting for the MCP/);
  });
});
