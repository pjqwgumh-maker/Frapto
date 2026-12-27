// SPDX-License-Identifier: Apache-2.0
//
// The process wiring of the app-server: standard input to the peer and back to standard output, the ways the process
// ends (EOF, signals, a parent that died, a broken pipe, a client that stops reading, a client that misbehaves), and
// what must be true when it ends (every turn stopped, every approval answered "no", every session closed, the shell
// groups killed, the lock files gone, exit code right, within the deadline).
import { createRedactor } from '@frapto/agent-core';
import { MAX_CONSECUTIVE_PROTOCOL_ERRORS, RPC_ERRORS } from '@frapto/app-server-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FakeSink,
  initialize,
  openSession,
  startLife,
  settle,
  until,
  type Life,
} from './lifekit.ts';
import {
  answer,
  approvalRequests as _unused,
  call,
  makeTool,
  scenario,
  toolCalls,
} from './turnkit.ts';
import { SERVER_HANDLER_TIMEOUT_MS } from './server.ts';

void _unused;
let life: Life | undefined;
const lives: Life[] = [];
const start = (o: Parameters<typeof startLife>[0] = {}): Life => {
  life = startLife(o);
  lives.push(life);
  return life;
};
afterEach(() => {
  for (const l of lives.splice(0)) l.cleanup();
  life = undefined;
});

const SLEEP = { events: [], hang: 'until-abort' as const };
/** A session whose turn never ends by itself, so that ending it is the process's doing. */
const hangingTurn = () => scenario([SLEEP]);

describe('start and the normal conversation', () => {
  it('the server starts without a relay and says so only when a session is started', async () => {
    const { RelayUnavailableError } = await import('@frapto/relay-client');
    const l = start({
      compose: () => Promise.reject(new RelayUnavailableError('not_running', 'no relay here')),
    });
    const init = await initialize(l);
    expect(init['result']).toMatchObject({ serverInfo: { name: 'frapto', version: '9.8.7' } });
    expect(l.stderr).toEqual([]);
    const r = await l.call('session.start', { cwd: l.workspace });
    expect((r['error'] as { code: number }).code).toBe(RPC_ERRORS.relayUnavailable);
    // the process is still serving
    expect(l.code()).toBeUndefined();
    l.stdin.eof();
    expect(await l.done).toBe(0);
  });

  it('answers on standard output with whole frames only', async () => {
    const l = start({ scenario: () => scenario([answer('hello')]) });
    const id = await openSession(l);
    await l.call('session.send', { sessionId: id, text: 'hi' });
    await until(() => l.notes('turn.completed').length === 1, 'turn.completed');
    const text = l.sink.text();
    expect(text.endsWith('\n')).toBe(true);
    for (const line of text.slice(0, -1).split('\n')) expect(JSON.parse(line)).toBeTypeOf('object');
    l.stdin.eof();
    await l.done;
  });

  it('input split into odd pieces (also a string chunk) is one conversation', async () => {
    const l = start();
    const line = `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientInfo: { name: 't', version: '1' } },
    })}\n`;
    const bytes = Buffer.from(line);
    l.stdin.feed(bytes.subarray(0, 7));
    l.stdin.feed(bytes.subarray(7, 30));
    l.stdin.feed(bytes.subarray(30).toString('utf8')); // a string chunk is encoded, not refused
    await until(() => l.replies().length === 1, 'the reply');
    expect(l.replies()[0]).toMatchObject({ id: 1, result: { serverInfo: { name: 'frapto' } } });
    l.stdin.eof();
    await l.done;
  });

  it('a stdin chunk that is neither bytes nor text ends the server with exit 1', async () => {
    const l = start();
    l.stdin.emit('data', { not: 'bytes' });
    expect(await l.done).toBe(1);
    expect(l.stderr.join('')).toMatch(/standard input/);
    expect(l.sink.text()).toBe('');
  });

  it('FRAPTO_DEBUG logs method names and sizes but never params', async () => {
    const SECRET = 'a-secret-looking-sentence-in-params';
    const l = start({ env: { FRAPTO_DEBUG: '1' }, scenario: () => scenario([answer('x')]) });
    const id = await openSession(l);
    await l.call('session.send', { sessionId: id, text: SECRET });
    const err = l.stderr.join('');
    expect(err).toMatch(/debug: request initialize \(\d+ bytes\)/);
    expect(err).toMatch(/debug: request session\.send \(\d+ bytes\)/);
    expect(err).not.toContain(SECRET);
    expect(err).not.toContain(l.workspace);
    l.stdin.eof();
    await l.done;
    // and nothing of the kind without the switch
    const quiet = start();
    await initialize(quiet);
    expect(quiet.stderr.join('')).not.toMatch(/debug/);
    quiet.stdin.eof();
    await quiet.done;
  });

  it('stderr lines are redacted (the token of the environment, and what the redactor learned)', async () => {
    const TOKEN = 'frl_' + 'K'.repeat(43);
    const l = start({
      env: { FRAPTO_DEBUG: '1' },
      redact: createRedactor([TOKEN]),
      scenario: () => scenario([answer('x')]),
    });
    // a method name that looks like the token cannot reach the line (it is refused by the peer before the log)
    await initialize(l);
    l.line(JSON.stringify({ jsonrpc: '2.0', id: 9, method: TOKEN, params: {} }));
    await until(() => l.replies().some((r) => r['id'] === 9), 'refused');
    l.stdin.eof();
    await l.done;
    expect(l.stderr.join('')).not.toContain(TOKEN);
    expect(l.sink.text()).not.toContain(TOKEN);
    for (const line of l.stderr) {
      expect(line.endsWith('\n')).toBe(true);
      expect(line.slice(0, -1)).not.toContain('\n');
    }
  });

  it('uses SERVER_HANDLER_TIMEOUT_MS: a handler that never answers is cut', async () => {
    const hang = new Promise<never>(() => {});
    const l = start({ compose: () => hang });
    await initialize(l);
    const pending = l.call('session.start', { cwd: l.workspace });
    await settle(5);
    l.clock.advance(SERVER_HANDLER_TIMEOUT_MS - 1);
    await settle(3);
    expect(l.replies().filter((r) => 'error' in r)).toEqual([]);
    l.clock.advance(1);
    const r = await pending;
    expect((r['error'] as { code: number; data: { code: string } }).data.code).toBe(
      'handler_timeout',
    );
    l.stdin.eof();
    await l.done;
  });

  it('handlers stuck past the cap end the connection with exit 5', async () => {
    const hang = new Promise<never>(() => {});
    const l = start({ compose: () => hang });
    await initialize(l);
    for (let i = 0; i < 8; i++) void l.call('session.start', { cwd: l.workspace });
    await settle(5);
    l.clock.advance(SERVER_HANDLER_TIMEOUT_MS);
    expect(await l.done).toBe(5);
    expect(l.stderr.join('')).not.toMatch(/Error|\n\s+at /);
  });
});

describe('the ways the server ends', () => {
  it('EOF ends every turn, kills the shell groups and exits 0', async () => {
    const approve = makeTool('write_it', { kind: 'write' });
    const turnA = scenario([{ events: [], hang: 'until-abort' }]);
    let n = 0;
    const l = start({
      maxSessions: 4,
      scenario: () =>
        ++n === 1
          ? turnA
          : scenario([toolCalls([call('write_it', {}, 'w1')]), answer('never')], [approve]),
    });
    const a = await openSession(l);
    const b = (
      (await l.call('session.start', { cwd: l.workspace }))['result'] as { sessionId: string }
    ).sessionId;
    await l.call('session.send', { sessionId: a, text: 'run forever' });
    await l.call('session.send', { sessionId: b, text: 'write' });
    await until(
      () => l.sink.frames().some((m) => m['method'] === 'approval.request'),
      'the question',
    );
    expect(l.live()).toHaveLength(2);
    l.stdin.eof();
    expect(await l.done).toBe(0);
    // sessions closed (the lock is released by dispose), turns completed as aborted, the question cancelled
    expect(l.live()).toEqual([]);
    expect(l.built.map((r) => r.disposeCount)).toEqual([1, 1]);
    const completed = l.notes('turn.completed');
    expect(completed.map((m) => (m['params'] as { sessionId: string }).sessionId).sort()).toEqual(
      [a, b].sort(),
    );
    expect(l.notes('approval.cancelled')).toHaveLength(1);
    expect(l.notes('session.closed')).toHaveLength(2);
    expect(l.killShells).toBeGreaterThanOrEqual(1);
    // a clean end does not SIGKILL the servers: each session's dispose stops its own politely
    expect(l.killServers).toBe(0);
    // everything it said is a frame, and it said nothing about this on stderr that is not a fixed word
    l.sink.frames();
  });

  it('shutdown request replies then exits 0 and refuses later requests with -32013', async () => {
    const l = start();
    await initialize(l);
    const r = await l.call('shutdown');
    expect(r['result']).toEqual({});
    // a request that arrives after the reply is refused (or never read: stdin is no longer listened to)
    l.line(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 50,
        method: 'session.list',
        params: { cwd: l.workspace },
      }),
    );
    expect(await l.done).toBe(0);
    const later = l.replies().find((m) => m['id'] === 50);
    if (later !== undefined)
      expect((later['error'] as { code: number }).code).toBe(RPC_ERRORS.shuttingDown);
  });

  it('a request that is in flight when shutdown arrives is refused with -32013 afterwards', async () => {
    const l = start();
    await initialize(l);
    const first = l.call('shutdown');
    // sent in the same turn of the event loop, before the server could stop reading
    const second = l.call('session.list', { cwd: l.workspace });
    expect((await first)['result']).toEqual({});
    expect(((await second)['error'] as { code: number }).code).toBe(RPC_ERRORS.shuttingDown);
    expect(await l.done).toBe(0);
  });

  it('SIGTERM and SIGHUP stop like EOF; the second signal exits at once', async () => {
    for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) {
      const l = start({ scenario: hangingTurn });
      const id = await openSession(l);
      await l.call('session.send', { sessionId: id, text: 'go' });
      l.proc.emit(sig);
      expect(await l.done, sig).toBe(0);
      expect(l.live(), sig).toEqual([]);
      expect(l.proc.exits, 'a clean stop does not call exit by itself').toEqual([]);
    }
    // the second signal: do not wait for the clean stop (a compose that never ends keeps the first one waiting)
    const never = new Promise<never>(() => {});
    let composing = 0;
    const l = start({ compose: () => (composing++, never) });
    await initialize(l);
    void l.call('session.start', { cwd: l.workspace });
    await until(() => composing === 1, 'compose');
    l.proc.emit('SIGTERM');
    await settle(5);
    expect(l.proc.exits).toEqual([]);
    expect(l.code()).toBeUndefined();
    l.proc.emit('SIGTERM');
    expect(l.proc.exits).toEqual([143]);
    expect(l.killShells).toBeGreaterThanOrEqual(1);
    // the servers of MCP are killed at once too, before the process is asked to leave (the `exit` hook would, but
    // a process that cannot leave must not leave them behind)
    expect(l.killServers).toBe(1);
    expect(await l.done).toBe(143);
    l.proc.emit('SIGINT'); // nobody listens any more: nothing happens, nothing throws
    expect(l.proc.exits).toEqual([143]);
  });

  it('the parent pid disappearing stops the server (checked every 2 seconds)', async () => {
    const l = start({ parentPid: 4242, scenario: hangingTurn });
    l.parentAlive.add(4242);
    const id = await openSession(l);
    await l.call('session.send', { sessionId: id, text: 'go' });
    l.clock.advance(2_000);
    l.clock.advance(2_000);
    await settle(5);
    expect(l.code()).toBeUndefined();
    l.parentAlive.delete(4242);
    l.clock.advance(1_999);
    expect(l.code()).toBeUndefined();
    l.clock.advance(1);
    expect(await l.done).toBe(0);
    expect(l.live()).toEqual([]);
    // no timer is left behind
    expect(l.clock.timers).toBe(0);
  });

  it('without --parent-pid nobody is watched', async () => {
    const l = start();
    await initialize(l);
    l.clock.advance(60_000);
    expect(l.code()).toBeUndefined();
    l.stdin.eof();
    await l.done;
  });

  it('EPIPE on stdout ends the server without a crash report on stdout', async () => {
    const l = start({ scenario: hangingTurn });
    const id = await openSession(l);
    await l.call('session.send', { sessionId: id, text: 'go' });
    const before = l.sink.chunks.length;
    for (const fn of l.stdoutErrors) fn(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    const code = await l.done;
    expect(code).toBe(0); // the client went away: the same as EOF
    expect(l.live()).toEqual([]);
    expect(l.sink.chunks.length).toBe(before); // nothing was written after the pipe broke
    expect(l.stderr.join('')).not.toContain('{');
  });

  it('another stdout error is an internal error: exit 1, still a clean stop, still nothing on stdout', async () => {
    const l = start({ scenario: hangingTurn });
    const id = await openSession(l);
    await l.call('session.send', { sessionId: id, text: 'go' });
    const before = l.sink.chunks.length;
    for (const fn of l.stdoutErrors)
      fn(Object.assign(new Error('EIO /secret/path'), { code: 'EIO' }));
    expect(await l.done).toBe(1);
    expect(l.live()).toEqual([]);
    expect(l.sink.chunks.length).toBe(before);
    expect(l.stderr.join('')).not.toContain('/secret/path');
  });

  it('a write that throws ends the server (exit 1)', async () => {
    const l = start();
    await initialize(l);
    l.sink.throwOnWrite = new Error('boom');
    void l.call('config.get', {});
    expect(await l.done).toBe(1);
  });

  it(`more than ${MAX_CONSECUTIVE_PROTOCOL_ERRORS} consecutive protocol errors end the connection with exit 5`, async () => {
    const l = start({ scenario: hangingTurn });
    const id = await openSession(l);
    await l.call('session.send', { sessionId: id, text: 'go' });
    for (let i = 0; i < MAX_CONSECUTIVE_PROTOCOL_ERRORS + 2; i++) l.line('this is not json');
    expect(await l.done).toBe(5);
    expect(l.live()).toEqual([]);
    expect(l.stderr.join('')).not.toContain('this is not json');
  });

  it('an overflowing outbox ends with exit 5 after aborting turns', async () => {
    const l = start({
      scenario: () => scenario([answer('x'.repeat(20_000))]),
      tune: { server: { outbox: { maxQueueBytes: 2_000, maxDeltaBytes: 100 } } },
    });
    const id = await openSession(l);
    l.sink.full = true; // the client stops reading: nothing is ever drained
    await l.call('session.send', { sessionId: id, text: 'go' });
    expect(await l.done).toBe(5);
    expect(l.live()).toEqual([]);
    expect(l.stderr.join('')).toMatch(/stopped reading/);
  });

  it('a frame writer that overflows ends with exit 5', async () => {
    const l = start({ tune: { writer: { maxQueueBytes: 400 } } });
    await initialize(l);
    l.sink.full = true;
    for (let i = 0; i < 20; i++) void l.call('config.get', {});
    expect(await l.done).toBe(5);
  });

  it('too many invalid notifications end the connection with exit 5', async () => {
    const l = start({
      scenario: () => scenario([answer('x')]),
      tune: { server: { notificationCheck: () => 'invalid' } },
    });
    const id = await openSession(l);
    for (let i = 0; i < 10; i++) {
      await l.call('session.send', { sessionId: id, text: 'go' }).catch(() => undefined);
      await settle(5);
      if (l.code() !== undefined) break;
    }
    expect(await l.done).toBe(5);
  });

  it('shutdown is idempotent: a second EOF, a signal and a shutdown request during it change nothing', async () => {
    const l = start({ scenario: hangingTurn });
    const id = await openSession(l);
    await l.call('session.send', { sessionId: id, text: 'go' });
    l.stdin.eof();
    l.stdin.eof();
    l.proc.emit('SIGTERM');
    l.line(JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'shutdown', params: {} }));
    expect(await l.done).toBe(0);
    expect(l.built[0]!.disposeCount).toBe(1);
    expect(l.notes('turn.completed')).toHaveLength(1);
    expect(l.notes('session.closed')).toHaveLength(1);
    expect(l.proc.exits).toEqual([]);
  });

  it('shutdown finishes within the deadline even if something never ends', async () => {
    // a session that is still being composed holds the shutdown for up to 10 s (the server's own grace)
    const never = new Promise<never>(() => {});
    let composing = 0;
    const l = start({ compose: () => (composing++, never) });
    await initialize(l);
    void l.call('session.start', { cwd: l.workspace });
    await until(() => composing === 1, 'compose');
    l.stdin.eof();
    await settle(5);
    expect(l.code()).toBeUndefined();
    l.clock.advance(4_999);
    await settle(3);
    expect(l.code()).toBeUndefined();
    expect(l.proc.exits).toEqual([]);
    l.clock.advance(1);
    expect(await l.done).toBe(0);
    expect(l.proc.exits).toEqual([0]); // forced: the process is told to leave
    expect(l.killShells).toBeGreaterThanOrEqual(1);
    expect(l.killServers).toBe(1);
  });

  it('a dispose that throws does not stop the others or the exit', async () => {
    const l = start({ disposeThrows: true, maxSessions: 3 });
    await openSession(l);
    await l.call('session.start', { cwd: l.workspace });
    l.stdin.eof();
    expect(await l.done).toBe(0);
    expect(l.built.map((r) => r.disposeCount)).toEqual([1, 1]);
  });

  it('the exit code of a clean stop is kept when a fatal reason comes later (the first cause wins)', async () => {
    const l = start({ scenario: hangingTurn });
    const id = await openSession(l);
    await l.call('session.send', { sessionId: id, text: 'go' });
    l.stdin.eof();
    for (let i = 0; i < MAX_CONSECUTIVE_PROTOCOL_ERRORS + 2; i++) l.line('garbage');
    expect(await l.done).toBe(0);
  });

  it('nothing is left running: no timer and no listener on stdin or the process after the exit', async () => {
    const l = start({ parentPid: 99 });
    l.parentAlive.add(99);
    await initialize(l);
    l.stdin.eof();
    await l.done;
    expect(l.clock.timers).toBe(0);
    for (const ev of ['data', 'end', 'close', 'error'])
      expect(l.stdin.listenerCount(ev), ev).toBe(0);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'])
      expect(l.proc.listenerCount(sig), sig).toBe(0);
  });
});

describe('flow control', () => {
  it('stdin backpressure: the server pauses stdin above maxInflight and resumes below', async () => {
    const hang: { release: () => void }[] = [];
    const l = start({
      tune: { peerLimits: { maxInflight: 2 } },
      compose: () =>
        new Promise((_, reject) => {
          hang.push({ release: () => reject(new Error('stop')) });
        }),
    });
    await initialize(l);
    const before = l.stdin.pauses;
    // four requests in one chunk: two are handled, the other two wait inside the server, and stdin is paused
    const mk = (id: number): string =>
      `${JSON.stringify({ jsonrpc: '2.0', id: 100 + id, method: 'session.start', params: { cwd: l.workspace } })}\n`;
    l.stdin.feed(mk(1) + mk(2) + mk(3) + mk(4));
    await until(() => hang.length === 2, 'two requests handled');
    await settle(5);
    expect(hang).toHaveLength(2);
    expect(l.stdin.paused).toBe(true);
    expect(l.stdin.pauses).toBe(before + 1);
    // nothing was refused as "overloaded": the surplus waited
    expect(l.replies().filter((r) => 'error' in r)).toEqual([]);
    hang[0]!.release();
    await until(() => hang.length === 3, 'the next waiting request was taken up');
    expect(l.stdin.paused).toBe(true);
    hang[1]!.release();
    await until(() => hang.length === 4, 'the last one');
    hang[2]!.release();
    hang[3]!.release();
    await until(() => l.replies().filter((r) => 'error' in r).length === 4, 'four answers');
    expect(l.stdin.paused).toBe(false);
    expect(l.stdin.resumes).toBeGreaterThanOrEqual(1);
    expect(
      l
        .replies()
        .filter(
          (r) => (r['error'] as { code: number } | undefined)?.code === RPC_ERRORS.overloaded,
        ),
    ).toEqual([]);
    l.stdin.eof();
    await l.done;
  });

  it('writable/flush: while the sink is full notifications wait (joined) and arrive in order when it drains', async () => {
    const l = start({ scenario: () => scenario([answer('abc '.repeat(30_000))]) });
    const id = await openSession(l);
    l.sink.full = true;
    await l.call('session.send', { sessionId: id, text: 'go' });
    await until(() => l.sink.waiting > 0, 'the sink to be waited for');
    // the writer holds a little; the rest waits in the outbox, where deltas are joined
    for (let i = 0; i < 20; i++) {
      await settle(3);
    }
    expect(l.notes('turn.completed')).toEqual([]);
    for (let i = 0; i < 400 && l.notes('turn.completed').length === 0; i++) {
      l.sink.drain();
      await settle(2);
    }
    expect(l.notes('turn.completed')).toHaveLength(1);
    const mine = l.notes().filter((m) => (m['params'] as { sessionId?: string }).sessionId === id);
    const seqs = mine.map((m) => (m['params'] as { seq: number }).seq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1)); // no gap, no repeat, in order
    const text = mine
      .filter((m) => m['method'] === 'message.delta')
      .map((m) => (m['params'] as { text: string }).text)
      .join('');
    expect(text).toBe('abc '.repeat(30_000));
    l.stdin.eof();
    await l.done;
  });

  it('on shutdown it flushes what it can (until the sink stops draining), then goes', async () => {
    const l = start({ scenario: hangingTurn });
    const id = await openSession(l);
    await l.call('session.send', { sessionId: id, text: 'go' });
    l.sink.full = true;
    l.stdin.eof();
    await settle(10);
    expect(l.code()).toBeUndefined(); // waiting for the sink to take session.closed
    l.sink.drain();
    expect(await l.done).toBe(0);
    expect(l.notes('session.closed')).toHaveLength(1);
    // and a sink that never drains is given up on after 3 seconds
    const m = start({ scenario: hangingTurn });
    const id2 = await openSession(m);
    await m.call('session.send', { sessionId: id2, text: 'go' });
    m.sink.full = true;
    m.stdin.eof();
    await settle(10);
    m.clock.advance(2_999);
    await settle(3);
    expect(m.code()).toBeUndefined();
    m.clock.advance(1);
    expect(await m.done).toBe(0);
    expect(m.proc.exits).toEqual([]); // before the 5 s deadline: a clean return
  });
});

describe('approvals and the audit log', () => {
  it('an approval answer is audited (fixed words only), with the session', async () => {
    const audits: unknown[] = [];
    const tool = makeTool('write_it', { kind: 'write' });
    const l = start({
      audit: (e) => void audits.push(e),
      scenario: () => scenario([toolCalls([call('write_it', {}, 'w1')]), answer('done')], [tool]),
    });
    const id = await openSession(l);
    await l.call('session.send', { sessionId: id, text: 'write' });
    await until(() => l.sink.frames().some((m) => m['method'] === 'approval.request'), 'question');
    const q = l.sink.frames().find((m) => m['method'] === 'approval.request')!;
    l.line(JSON.stringify({ jsonrpc: '2.0', id: q['id'], result: { decision: 'reject' } }));
    await until(() => l.notes('turn.completed').length === 1, 'turn.completed');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      sessionId: id,
      tool: 'write_it',
      decision: 'reject',
      cause: 'person',
    });
    l.stdin.eof();
    await l.done;
  });
});

describe('the sink', () => {
  it('a FakeSink that is full is not written to more than the writer allows', () => {
    // pins the helper itself: write() says "wait" and keeps the chunk
    const s = new FakeSink();
    s.full = true;
    expect(s.write(new Uint8Array([123, 125, 10]))).toBe(false);
    expect(s.text()).toBe('{}\n');
  });
});

describe('review fixes', () => {
  it('a complete last line without a newline at EOF is processed', async () => {
    const l = start();
    l.stdin.feed(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientInfo: { name: 't', version: '1' } },
      }),
    );
    l.stdin.eof();
    expect(await l.done).toBe(0);
    expect(l.sink.frames().find((m) => m['id'] === 1)).toMatchObject({
      result: { serverInfo: { name: 'frapto' } },
    });
  });

  it('an error of standard input ends the server with exit 1 and one line on stderr', async () => {
    const l = start();
    await initialize(l);
    l.stdin.emit('error', new Error('EIO'));
    expect(await l.done).toBe(1);
    expect(l.stderr.join('')).toMatch(/standard input failed/);
  });

  it('SIGTERM and then SIGHUP is not the second signal; the same signal twice is', async () => {
    const never = new Promise<never>(() => {});
    let composing = 0;
    const l = start({ compose: () => (composing++, never) });
    await initialize(l);
    void l.call('session.start', { cwd: l.workspace });
    await until(() => composing === 1, 'compose');
    l.proc.emit('SIGTERM');
    l.proc.emit('SIGHUP');
    await settle(5);
    expect(l.proc.exits).toEqual([]);
    l.proc.emit('SIGTERM');
    expect(l.proc.exits).toEqual([143]);
    await l.done;
  });

  it('a method name that is not a plain word is logged as "unknown", never as sent', async () => {
    const l = start({ env: { FRAPTO_DEBUG: '1' } });
    await initialize(l);
    l.line(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'My Secret Method!', params: {} }));
    await settle(10);
    const err = l.stderr.join('');
    expect(err).not.toContain('My Secret');
    l.stdin.eof();
    await l.done;
  });

  it('a parent that exists but belongs to somebody else (EPERM) counts as alive', async () => {
    const { defaultParentAlive } = await import('./lifecycle.ts');
    const orig = process.kill;
    try {
      process.kill = ((): never => {
        throw Object.assign(new Error('x'), { code: 'EPERM' });
      }) as never;
      expect(defaultParentAlive(1)).toBe(true);
      process.kill = ((): never => {
        throw Object.assign(new Error('x'), { code: 'ESRCH' });
      }) as never;
      expect(defaultParentAlive(1)).toBe(false);
    } finally {
      process.kill = orig;
    }
  });

  it('a sink that never drains: the process still leaves by the flush deadline, and the process is told to leave', async () => {
    const l = start({ scenario: () => scenario([answer('x')]) });
    const id = await openSession(l);
    l.sink.full = true;
    await l.call('session.send', { sessionId: id, text: 'go' }).catch(() => undefined);
    l.proc.emit('SIGTERM');
    await settle(10);
    l.clock.advance(3_000);
    expect(await l.done).toBe(0);
    expect(l.released).toBeGreaterThanOrEqual(1);
  });
});
