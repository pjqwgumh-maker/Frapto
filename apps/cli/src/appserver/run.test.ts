// SPDX-License-Identifier: Apache-2.0
//
// `frapto app-server` through main(), with the REAL composition root against the fake relay: the process wiring as the
// program uses it. What the fakes of lifecycle.test.ts cannot show: shell groups of real processes, the lock files on
// disk, the audit log, the messages in both languages.
import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, type Io } from '../main.ts';
import { startHarness, type Harness } from '../testing.ts';
import { FakeProc, FakeSink, FakeStdin } from './lifekit.ts';
import { settle, until } from './testkit.ts';

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.cleanup();
});

function rig(
  over: { env?: Record<string, string | undefined>; args?: string[]; noStreams?: boolean } = {},
) {
  const stdin = new FakeStdin();
  const sink = new FakeSink();
  const proc = new FakeProc();
  const out: string[] = [];
  const err: string[] = [];
  const errorListeners: ((e: unknown) => void)[] = [];
  const io: Io = {
    stdout: (s) => void out.push(s),
    stderr: (s) => void err.push(s),
    env: { ...h.env, ...over.env },
    cwd: h.workspace,
    home: h.userHome,
    stdinIsTTY: false,
    proc: {
      on: (e, f) => proc.on(e, f),
      off: (e, f) => proc.off(e, f),
      exit: (c) => proc.exit(c),
    },
    ...(over.noStreams === true
      ? {}
      : {
          appServer: {
            stdin,
            sink: { write: sink.write, onDrain: sink.onDrain },
            onStdoutError: (fn) => void errorListeners.push(fn),
          },
        }),
  };
  const done = main(over.args ?? ['app-server'], io);
  let nextId = 0;
  const call = async (method: string, params: unknown = {}): Promise<Record<string, unknown>> => {
    await until(() => stdin.listenerCount('data') > 0, 'the server listening');
    const id = ++nextId;
    stdin.feed(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    let found: Record<string, unknown> | undefined;
    await until(() => {
      found = sink.frames().find((m) => m['id'] === id && m['method'] === undefined);
      return found !== undefined;
    }, `the answer to ${method}`);
    return found!;
  };
  const frames = (method: string): Record<string, unknown>[] =>
    sink
      .frames()
      .filter((m) => m['method'] === method)
      .map((m) => ({ ...(m['params'] as Record<string, unknown>), id: m['id'] }));
  const start = async (): Promise<string> => {
    const r = await call('session.start', { cwd: h.workspace });
    if ('error' in r) throw new Error(JSON.stringify(r['error']));
    return (r['result'] as { sessionId: string }).sessionId;
  };
  const init = (): Promise<Record<string, unknown>> =>
    call('initialize', { protocolVersion: 1, clientInfo: { name: 't', version: '1' } });
  return { stdin, sink, proc, out, err, io, done, call, frames, start, init, errorListeners };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('main: app-server', () => {
  it('without the process streams it is a usage error, in the language of the user, and says nothing on stdout', async () => {
    for (const [lang, word] of [
      ['en', /app-server/],
      ['ja', /app-server/],
    ] as const) {
      const r = rig({ noStreams: true, env: { FRAPTO_LANG: lang } });
      expect(await r.done).toBe(2);
      expect(r.out).toEqual([]);
      expect(r.sink.chunks).toEqual([]);
      expect(r.err.join('')).toMatch(word);
      if (lang === 'ja') expect(r.err.join('')).toMatch(/[ぁ-ん]/);
    }
  });

  it('usage errors of its flags are localised (en, ja) and never echo the value', async () => {
    const en = rig({
      noStreams: true,
      args: ['app-server', '--max-sessions', '99'],
      env: { FRAPTO_LANG: 'en' },
    });
    expect(await en.done).toBe(2);
    expect(en.err.join('')).toContain('--max-sessions');
    expect(en.err.join('')).not.toContain('99');
    const ja = rig({
      noStreams: true,
      args: ['app-server', '--approval-timeout', '5'],
      env: { FRAPTO_LANG: 'ja' },
    });
    expect(await ja.done).toBe(2);
    expect(ja.err.join('')).toMatch(/秒/);
    const both = rig({
      noStreams: true,
      args: ['app-server', '-p', 'x'],
      env: { FRAPTO_LANG: 'ja' },
    });
    expect(await both.done).toBe(2);
    expect(both.out).toEqual([]);
  });

  it('serves a session and ends 0 on EOF; it writes to the frame sink only, never through io.stdout', async () => {
    const r = rig();
    expect(((await r.init())['result'] as { serverInfo: { name: string } }).serverInfo.name).toBe(
      'frapto',
    );
    h.relay.script([{ kind: 'text', text: 'hello' }]);
    const id = await r.start();
    await r.call('session.send', { sessionId: id, text: 'hi' });
    await until(() => r.frames('turn.completed').length === 1, 'turn.completed');
    r.stdin.eof();
    expect(await r.done).toBe(0);
    expect(r.out).toEqual([]);
    expect(r.err).toEqual([]);
    r.sink.frames(); // every line is JSON
  }, 30_000);

  it('--max-sessions and --approval-timeout reach the server', async () => {
    const r = rig({ args: ['app-server', '--max-sessions', '2', '--approval-timeout', '45'] });
    const init = (await r.init())['result'] as {
      limits: { maxSessions: number; approvalTimeoutMs: number };
    };
    expect(init.limits).toMatchObject({ maxSessions: 2, approvalTimeoutMs: 45_000 });
    r.stdin.eof();
    await r.done;
  });

  it('session logs and journals are closed (the lock files are gone) after shutdown', async () => {
    const locks = (): string[] => {
      const found: string[] = [];
      const walk = (d: string): void => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
          if (e.isDirectory()) walk(join(d, e.name));
          else if (e.name.endsWith('.lock')) found.push(join(d, e.name));
        }
      };
      walk(h.fraptoHome);
      return found;
    };
    const r = rig();
    await r.init();
    const a = await r.start();
    const b = await r.start();
    expect(a).not.toBe(b);
    expect(locks().length).toBeGreaterThanOrEqual(2);
    r.stdin.eof();
    expect(await r.done).toBe(0);
    expect(locks()).toEqual([]);
  }, 30_000);

  it('a real shell command of each session is killed when the input ends, and none is left (process-leak probe)', async () => {
    const r = rig();
    await r.init();
    const a = await r.start();
    const b = await r.start();
    const pids: number[] = [];
    for (const [i, id] of [a, b].entries()) {
      const pidFile = join(h.workspace, `pid${i}`);
      h.relay.script([
        {
          kind: 'tool_calls',
          calls: [
            {
              name: 'run_command',
              args: { command: `echo $$ > ${pidFile}; exec sleep 60` },
              id: `sh${i}`,
            },
          ],
        },
        { kind: 'text', text: 'done' },
      ]);
      await r.call('session.send', { sessionId: id, text: 'run it' });
      await until(() => r.frames('approval.request').length === i + 1, `question ${i + 1}`);
      const q = r.frames('approval.request')[i]!;
      r.stdin.feed(
        `${JSON.stringify({ jsonrpc: '2.0', id: q['id'], result: { decision: 'approve' } })}\n`,
      );
      await until(
        () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '',
        `shell ${i}`,
      );
      pids.push(Number(readFileSync(pidFile, 'utf8').trim()));
    }
    expect(pids.every(alive)).toBe(true);
    // closing one session stops only its own command
    await r.call('session.close', { sessionId: a });
    await until(() => !alive(pids[0]!), 'the first command is gone');
    expect(alive(pids[1]!)).toBe(true);
    r.stdin.eof();
    expect(await r.done).toBe(0);
    await until(() => !alive(pids[1]!), 'the second command is gone');
    expect(pids.some(alive)).toBe(false);
  }, 40_000);

  it('SIGTERM stops a running shell command too', async () => {
    const r = rig();
    await r.init();
    const id = await r.start();
    const pidFile = join(h.workspace, 'pid');
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [
          {
            name: 'run_command',
            args: { command: `echo $$ > ${pidFile}; exec sleep 60` },
            id: 'sh',
          },
        ],
      },
      { kind: 'text', text: 'done' },
    ]);
    await r.call('session.send', { sessionId: id, text: 'go' });
    await until(() => r.frames('approval.request').length === 1, 'question');
    r.stdin.feed(
      `${JSON.stringify({ jsonrpc: '2.0', id: r.frames('approval.request')[0]!['id'], result: { decision: 'approve' } })}\n`,
    );
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 'shell');
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    r.proc.emit('SIGTERM');
    expect(await r.done).toBe(0);
    await until(() => !alive(pid), 'the shell command is gone');
  }, 40_000);

  it('an approval answer lands in the audit log (fixed words, the session id, no command)', async () => {
    const r = rig();
    await r.init();
    const id = await r.start();
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [{ name: 'write_file', args: { path: 'secret-name.txt', content: 'x' }, id: 'w' }],
      },
      { kind: 'text', text: 'ok' },
    ]);
    await r.call('session.send', { sessionId: id, text: 'go' });
    await until(() => r.frames('approval.request').length === 1, 'question');
    r.stdin.feed(
      `${JSON.stringify({ jsonrpc: '2.0', id: r.frames('approval.request')[0]!['id'], result: { decision: 'reject' } })}\n`,
    );
    await until(() => r.frames('turn.completed').length === 1, 'turn end');
    r.stdin.eof();
    await r.done;
    await settle(2);
    const find = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? find(join(d, e.name)) : e.name === 'audit.log' ? [join(d, e.name)] : [],
      );
    const files = find(h.fraptoHome);
    expect(files).toHaveLength(1);
    const lines = readFileSync(files[0]!, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, string>);
    const answered = lines.filter((l) => /approval answered/.test(l['cause'] ?? ''));
    expect(answered).toHaveLength(1);
    expect(answered[0]).toMatchObject({ session: id, tool: 'write_file', decision: 'deny' });
    expect(JSON.stringify(lines)).not.toContain('secret-name');
  }, 30_000);
});
