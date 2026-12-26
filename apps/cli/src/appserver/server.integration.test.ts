// SPDX-License-Identifier: Apache-2.0
//
// The app-server with the REAL composition root (real tools, real permission rules, real session log) against the fake
// relay: a question reaches the client, a "no" leaves the file alone, a "yes" writes it, an interrupt ends a request that
// is in flight, and closing one session leaves the shell command of another running.
import { createRedactor } from '@frapto/agent-core';
import { RpcPeer } from '@frapto/app-server-protocol';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compose } from '../compose.ts';
import { startHarness, type Harness } from '../testing.ts';
import { AppServer, SERVER_PEER_LIMITS, type ComposeRequest } from './server.ts';
import { FakeClock, settle, until } from './testkit.ts';
import { approvalRequests, reply } from './turnkit.ts';

let h: Harness;
let server: AppServer | undefined;
let peer: RpcPeer | undefined;
const out: Record<string, unknown>[] = [];
const waiters = new Map<number, (m: Record<string, unknown>) => void>();
let nextId = 0;

beforeEach(async () => {
  h = await startHarness();
  out.length = 0;
  const clock = new FakeClock();
  const ref: { server?: AppServer } = {};
  peer = new RpcPeer({
    role: 'server',
    write: (msg) => {
      const m = msg as Record<string, unknown>;
      out.push(m);
      if (typeof m['id'] === 'number') waiters.get(m['id'])?.(m);
      return 'written';
    },
    onRequest: (method, params, ctx) => ref.server!.handle(method, params, ctx),
    onNotification: () => undefined,
    limits: SERVER_PEER_LIMITS,
    onFatal: () => undefined,
    clock,
  });
  server = new AppServer({
    peer,
    env: h.env,
    home: h.userHome,
    version: '1',
    composeFor: (req: ComposeRequest) =>
      compose({
        args: h.args({
          ...(req.approvalMode !== undefined ? { approval: req.approvalMode } : {}),
          ...(req.route !== undefined ? { route: req.route } : {}),
        }),
        env: h.env,
        cwd: req.cwd,
        version: '1',
        approver: req.approver,
        home: h.userHome,
      }),
    limits: { maxSessions: 4, approvalTimeoutMs: 600_000 },
    redact: createRedactor([h.relay.token]),
    clock,
    checkNotifications: true,
  });
  ref.server = server;
});
afterEach(async () => {
  await server?.shutdown('test');
  peer?.close('test');
  await h.cleanup();
});

const call = (
  method: string,
  params: unknown = {},
): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: unknown }> => {
  const id = ++nextId;
  const p = new Promise<{ ok: boolean; result?: Record<string, unknown>; error?: unknown }>(
    (resolve) =>
      waiters.set(id, (m) =>
        resolve(
          'error' in m
            ? { ok: false, error: m['error'] }
            : { ok: true, result: m['result'] as Record<string, unknown> },
        ),
      ),
  );
  peer!.receive({ kind: 'line', text: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  return p;
};
const start = async (): Promise<string> => {
  const r = await call('session.start', { cwd: h.workspace });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.result!['sessionId'] as string;
};
const note = (id: string, method: string) =>
  out.filter(
    (m) => m['method'] === method && (m['params'] as { sessionId?: string }).sessionId === id,
  );
const rigLike = {
  get out() {
    return out;
  },
  peer: undefined as unknown as RpcPeer,
};
const answerNext = (n: number, decision: string): void => {
  rigLike.peer = peer!;
  const q = approvalRequests(rigLike as never)[n - 1]!;
  reply(rigLike as never, q.id, { decision });
};

describe('the real composition root behind the server', () => {
  it('a question reaches the client; "reject" leaves the workspace alone, "approve" writes the file', async () => {
    await call('initialize', { protocolVersion: 1, clientInfo: { name: 't', version: '1' } });
    const id = await start();
    const file = join(h.workspace, 'a.txt');
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [{ name: 'write_file', args: { path: 'a.txt', content: 'one' }, id: 'w1' }],
      },
      { kind: 'text', text: 'not written' },
      {
        kind: 'tool_calls',
        calls: [{ name: 'write_file', args: { path: 'a.txt', content: 'two' }, id: 'w2' }],
      },
      { kind: 'text', text: 'written' },
    ]);
    await call('session.send', { sessionId: id, text: 'write a.txt' });
    await until(() => approvalRequests(rigLike as never).length === 1, 'question 1');
    const p = approvalRequests(rigLike as never)[0]!.params as Record<string, unknown>;
    expect(p).toMatchObject({ sessionId: id, tool: 'write_file', toolCallId: 'w1', turn: 1 });
    expect(JSON.stringify(p['summary'])).toContain('a.txt');
    answerNext(1, 'reject');
    await until(() => note(id, 'turn.completed').length === 1, 'turn 1');
    expect(existsSync(file)).toBe(false);

    await call('session.send', { sessionId: id, text: 'again' });
    await until(() => approvalRequests(rigLike as never).length === 2, 'question 2');
    answerNext(2, 'approve');
    await until(() => note(id, 'turn.completed').length === 2, 'turn 2');
    expect(readFileSync(file, 'utf8')).toBe('two');
    expect(JSON.stringify(out)).not.toContain(h.relay.token);
  }, 30_000);

  it('an interrupt ends a model request that is in flight, once, and closes the connection to the relay', async () => {
    await call('initialize', { protocolVersion: 1, clientInfo: { name: 't', version: '1' } });
    const id = await start();
    h.relay.script([{ kind: 'hang' }]);
    await call('session.send', { sessionId: id, text: 'hello' });
    await until(() => h.relay.requests.length > 0, 'request reached the relay');
    expect((await call('session.interrupt', { sessionId: id })).result).toEqual({
      interrupted: true,
    });
    await until(() => note(id, 'turn.completed').length === 1, 'turn end');
    expect(note(id, 'turn.completed')[0]!['params']).toMatchObject({ stopReason: 'aborted' });
    await expect
      .poll(() => h.relay.requests.every((q) => q.closed || q.aborted), { timeout: 5000 })
      .toBe(true);
  }, 30_000);

  it('closing session B leaves the shell command of session A running; interrupting A then stops it', async () => {
    await call('initialize', { protocolVersion: 1, clientInfo: { name: 't', version: '1' } });
    const a = await start();
    const b = await start();
    const pidFile = join(h.workspace, 'pid');
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [
          {
            name: 'run_command',
            args: { command: `echo $$ > ${pidFile}; exec sleep 30` },
            id: 'sh1',
          },
        ],
      },
      { kind: 'text', text: 'done' },
    ]);
    await call('session.send', { sessionId: a, text: 'run it' });
    await until(() => approvalRequests(rigLike as never).length === 1, 'question');
    answerNext(1, 'approve');
    await until(
      () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '',
      'shell started',
    );
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    const alive = (): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true);
    await call('session.close', { sessionId: b });
    await settle(10);
    expect(alive()).toBe(true);
    await call('session.interrupt', { sessionId: a });
    await until(() => note(a, 'turn.completed').length === 1, 'turn end');
    await until(() => !alive(), 'the shell command is gone');
  }, 30_000);
});
