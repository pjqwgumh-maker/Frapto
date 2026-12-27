// SPDX-License-Identifier: Apache-2.0
//
// Every way the program can end, with MCP servers running: nothing of them is left. These are REAL processes: the
// built bundle, a real fake MCP server (a stubborn one: it ignores the end of its input and SIGTERM and has a
// grandchild, so only a kill ends it), the fake relay. A server is found by a marker in its command line, so another
// process cannot be mistaken for it, and nothing here asserts how long anything took (a wait has a limit only so that a
// broken run fails instead of hanging).
//
//   normal end of -p · SIGINT / SIGTERM / SIGHUP (exit 128 + n) · a second signal · an uncaught exception ·
//   an unhandled rejection · an end while the servers are still starting · `app-server`: end of input, SIGTERM
import { activeServerCount } from '@frapto/agent-core';
import {
  killAllWith,
  processesWith,
  waitFor,
  writeFakeServer,
} from '@frapto/agent-core/mcp/testing';
import { makeTempDir, startFakeRelay, type FakeRelay } from '@frapto/relay-testkit';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { main, type Io } from './main.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
let scratch = '';
let bundle = '';
beforeAll(async () => {
  scratch = realpathSync(makeTempDir('frapto-mcpexit-bundle-'));
  await build({
    root,
    configFile: join(root, 'vite.config.ts'),
    logLevel: 'silent',
    build: { outDir: join(scratch, 'out'), emptyOutDir: true },
  });
  bundle = join(scratch, 'out', 'frapto.mjs');
}, 120_000);
afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

interface Stack {
  base: string;
  work: string;
  relay: FakeRelay;
  tag: string;
  env: Record<string, string>;
  /** A preload for `node --import`: throws once the flag file exists. */
  crashPreload: string;
  flag: string;
}
let seq = 0;
const stacks: Stack[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of children.splice(0))
    if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  for (const s of stacks.splice(0)) {
    killAllWith(s.tag);
    await s.relay.stop();
    rmSync(s.base, { recursive: true, force: true });
  }
});

/** A home with one stubborn server configured, a workspace and a relay. */
async function setup(server: object = {}): Promise<Stack> {
  seq++;
  const tag = `frapto-xit-${process.pid}-${seq}`;
  const base = realpathSync(makeTempDir('frapto-mcpexit-'));
  const home = join(base, 'home');
  const work = join(base, 'work');
  mkdirSync(join(home, 'config'), { recursive: true });
  mkdirSync(work, { recursive: true });
  const script = writeFakeServer(join(base, 'bin'));
  const cfg = {
    tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
    ignoreEof: true,
    ignoreTerm: true,
    grandchild: tag,
    tag,
    ...server,
  };
  writeFileSync(
    join(home, 'config', 'cli.toml'),
    [
      '[mcp.servers.fake]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify([script, 'mcp', JSON.stringify(cfg)])}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  const relay = await startFakeRelay();
  await relay.writeDiscovery(home);
  const flag = join(base, 'crash-now');
  const crashPreload = join(base, 'crash.mjs');
  writeFileSync(
    crashPreload,
    `import { existsSync, unlinkSync } from 'node:fs';
const flag = ${JSON.stringify(flag)};
setInterval(() => {
  if (!existsSync(flag)) return;
  unlinkSync(flag);
  if (process.env.CRASH_KIND === 'reject') Promise.reject(new Error('boom-rejected'));
  else setImmediate(() => { throw new Error('boom-thrown'); });
}, 10).unref();
`,
  );
  const s: Stack = { base, work, relay, tag, env: { FRAPTO_HOME: home }, crashPreload, flag };
  stacks.push(s);
  return s;
}

function start(
  s: Stack,
  args: string[],
  o: { pre?: string[]; env?: Record<string, string>; stdin?: boolean } = {},
) {
  const child = spawn(process.execPath, [...(o.pre ?? []), bundle, ...args], {
    cwd: s.work,
    env: { PATH: process.env['PATH'] ?? '', LANG: 'C', ...s.env, ...o.env },
    stdio: [o.stdin === true ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout?.on('data', (d: Buffer) => (out += d.toString('utf8')));
  child.stderr?.on('data', (d: Buffer) => (err += d.toString('utf8')));
  const done = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  return { child, done, out: () => out, err: () => err };
}

const servers = (s: Stack): number => processesWith(s.tag).length;
const chats = (s: Stack): number =>
  s.relay.requests.filter((r) => r.path === '/v1/chat/completions').length;
const LIMIT = 30_000;
/** The servers are running AND the -p run is past the start (its model request is open, so the servers' tools were offered). */
async function untilTurn(s: Stack): Promise<void> {
  expect(
    await waitFor(() => chats(s) > 0 && servers(s) >= 2, LIMIT),
    'the turn did not start',
  ).toBe(true);
}
async function untilGone(s: Stack, what: string): Promise<void> {
  const gone = await waitFor(() => servers(s) === 0, LIMIT);
  expect(gone, `${what}: left ${JSON.stringify(processesWith(s.tag).map((p) => p.pid))}`).toBe(
    true,
  );
}

describe('MCP servers and the end of the program (real processes)', () => {
  it('the end of a -p run: exit 0 and the stubborn server and its grandchild are gone', async () => {
    const s = await setup();
    s.relay.script([{ kind: 'text', text: 'all done' }]);
    const p = start(s, ['-p', 'go']);
    const r = await p.done;
    expect(r.code).toBe(0);
    expect(p.out()).toBe('all done\n');
    await untilGone(s, 'after a normal end');
  }, 60_000);

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)(
    '%s during a -p turn: exit %i and nothing of the servers is left',
    async (sig, code) => {
      const s = await setup();
      s.relay.script([{ kind: 'hang' }]);
      const p = start(s, ['-p', 'go']);
      await untilTurn(s);
      p.child.kill(sig);
      const r = await p.done;
      expect(r.code).toBe(code);
      expect(p.out()).toBe('');
      await untilGone(s, sig);
    },
    60_000,
  );

  it('a second signal does not wait for the clean stop and still leaves nothing', async () => {
    const s = await setup();
    s.relay.script([{ kind: 'hang' }]);
    const p = start(s, ['-p', 'go']);
    await untilTurn(s);
    p.child.kill('SIGTERM');
    p.child.kill('SIGTERM');
    const r = await p.done;
    expect(r.code).toBe(143);
    await untilGone(s, 'second signal');
  }, 60_000);

  it('an uncaught exception: exit 1, one redacted line, nothing of the servers is left', async () => {
    const s = await setup();
    s.relay.script([{ kind: 'hang' }]);
    const p = start(s, ['-p', 'go'], { pre: ['--import', s.crashPreload] });
    await untilTurn(s);
    writeFileSync(s.flag, '');
    const r = await p.done;
    expect(r.code).toBe(1);
    expect(p.err()).toContain('frapto: error: boom-thrown');
    expect(p.out()).toBe('');
    await untilGone(s, 'uncaught exception');
  }, 60_000);

  it('an unhandled rejection: exit 1 and nothing of the servers is left', async () => {
    const s = await setup();
    s.relay.script([{ kind: 'hang' }]);
    const p = start(s, ['-p', 'go'], {
      pre: ['--import', s.crashPreload],
      env: { CRASH_KIND: 'reject' },
    });
    await untilTurn(s);
    writeFileSync(s.flag, '');
    const r = await p.done;
    expect(r.code).toBe(1);
    expect(p.err()).toContain('frapto: error: boom-rejected');
    await untilGone(s, 'unhandled rejection');
  }, 60_000);

  it('an end while a server is still starting leaves no half-started server', async () => {
    const s = await setup({ noInit: true });
    // the model is never reached: the run waits for the server that never answers `initialize`
    const p = start(s, ['-p', 'go']);
    expect(await waitFor(() => servers(s) >= 2, LIMIT), 'the server did not start').toBe(true);
    expect(chats(s)).toBe(0);
    p.child.kill('SIGTERM');
    const r = await p.done;
    expect(r.code).toBe(143);
    await untilGone(s, 'an end during the start');
  }, 60_000);

  it('app-server: the end of its input ends it with 0 and nothing of the servers is left', async () => {
    const s = await setup();
    const p = start(s, ['app-server'], { stdin: true });
    const sent = (m: object): boolean => p.child.stdin!.write(`${JSON.stringify(m)}\n`);
    sent({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientInfo: { name: 't', version: '1' } },
    });
    sent({ jsonrpc: '2.0', id: 2, method: 'session.start', params: { cwd: s.work } });
    expect(await waitFor(() => servers(s) >= 2, LIMIT), 'the server did not start').toBe(true);
    p.child.stdin!.end();
    const r = await p.done;
    expect(r.code).toBe(0);
    await untilGone(s, 'app-server end of input');
  }, 60_000);

  it('app-server: SIGTERM ends it and nothing of the servers is left', async () => {
    const s = await setup();
    const p = start(s, ['app-server'], { stdin: true });
    const sent = (m: object): boolean => p.child.stdin!.write(`${JSON.stringify(m)}\n`);
    sent({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientInfo: { name: 't', version: '1' } },
    });
    sent({ jsonrpc: '2.0', id: 2, method: 'session.start', params: { cwd: s.work } });
    expect(await waitFor(() => servers(s) >= 2, LIMIT), 'the server did not start').toBe(true);
    p.child.kill('SIGTERM');
    const r = await p.done;
    expect(r.signal).toBeNull();
    expect(typeof r.code).toBe('number');
    await untilGone(s, 'app-server SIGTERM');
  }, 60_000);
});

// The same, in this process: `main` with a stand-in for the process, so what it does before it asks the process to
// exit can be seen (a real process hides it: the `exit` hook of the server launcher kills what is left anyway).
describe('MCP servers and main (in process)', () => {
  class FakeProc extends EventEmitter {
    exits: number[] = [];
    exit = (c: number): void => void this.exits.push(c);
  }
  function run(s: Stack, proc: FakeProc) {
    const io: Io = {
      stdout: () => undefined,
      stderr: () => undefined,
      env: { ...s.env, LANG: 'C' },
      cwd: s.work,
      home: join(s.base, 'user-home'),
      stdinIsTTY: true,
      proc,
    };
    return main(['-p', 'go'], io);
  }

  it('main returns only when the servers are gone (the exit code is not reported while they still run)', async () => {
    const s = await setup();
    s.relay.script([{ kind: 'hang' }]);
    const proc = new FakeProc();
    const done = run(s, proc);
    await untilTurn(s);
    proc.emit('SIGINT');
    expect(await done).toBe(130);
    // no waiting here: the stop must be over when main has answered
    expect(processesWith(s.tag).map((p) => p.cmdline)).toEqual([]);
    expect(proc.exits).toEqual([]); // (a clean end does not call exit itself)
  }, 60_000);

  it('main returns only when the servers are gone after a normal end too', async () => {
    const s = await setup();
    s.relay.script([{ kind: 'text', text: 'fine' }]);
    expect(await run(s, new FakeProc())).toBe(0);
    expect(processesWith(s.tag).map((p) => p.cmdline)).toEqual([]);
  }, 60_000);

  it('a second signal kills the servers before it asks the process to exit', async () => {
    const s = await setup();
    s.relay.script([{ kind: 'hang' }]);
    const proc = new FakeProc();
    const done = run(s, proc);
    await untilTurn(s);
    expect(activeServerCount()).toBeGreaterThan(0);
    proc.emit('SIGTERM');
    proc.emit('SIGTERM');
    // the stand-in does not exit, so this is only what the handler itself did: every server group is SIGKILLed and
    // forgotten at once (the clean stop the first signal began would take its grace periods)
    expect(proc.exits).toEqual([143]);
    expect(activeServerCount()).toBe(0);
    await untilGone(s, 'the second signal');
    expect(await done).toBe(143);
  }, 60_000);

  it('a signal while a server is still starting ends the run at once: it does not wait for the start to give up (20 s)', async () => {
    const s = await setup({ noInit: true });
    const proc = new FakeProc();
    const done = run(s, proc);
    expect(await waitFor(() => servers(s) >= 2, LIMIT), 'the server did not start').toBe(true);
    expect(chats(s)).toBe(0); // the model has not been asked: the run is waiting for the servers
    proc.emit('SIGINT');
    // (the start of a server that never answers ends by itself only after the start timeout, 20 s; the test's own
    // limit is under that, so a run that waited for it fails here instead of passing late)
    expect(await done).toBe(130);
    expect(chats(s)).toBe(0);
    expect(processesWith(s.tag).map((p) => p.cmdline)).toEqual([]);
  }, 15_000);
});

describe('what kills the children', () => {
  it('bin.ts: the crash handlers end the shell commands and the servers (killEveryChild), not the shell commands alone', () => {
    // bin.ts cannot be imported (it runs the program); a real process would pass even without this line, because the
    // `exit` hook of the server launcher ends the servers a moment later, so the line is pinned by its text
    const src = readFileSync(join(root, 'src', 'bin.ts'), 'utf8');
    const cleanup = /cleanup: \(\) => \{([\s\S]*?)\n  \},/.exec(src)?.[1] ?? '';
    expect(cleanup).toContain('killEveryChild()');
    expect(cleanup).not.toMatch(/killActiveShellGroups/);
    expect(src).not.toMatch(/killActiveShellGroups/);
  });
});
