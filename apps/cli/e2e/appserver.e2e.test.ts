// SPDX-License-Identifier: Apache-2.0
//
// `frapto app-server` end to end: the BUILT bundle as a child process, the real @frapto/app-server-client Node transport
// and client, the REAL relay and a fake upstream that plays the model.
import { AppServerClientError } from '@frapto/app-server-client';
import { sweepOrphans as sweepByMark } from '@frapto/app-server-client/node';
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertCleanStdout,
  collect,
  framesOf,
  LINUX,
  noProcess,
  disposeAppServers,
  names,
  resultOf,
  scanFeeds,
  startAppServer,
  startRawServer,
  sweepOrphans,
  type RawServer,
} from './appserver-helpers.ts';
import {
  call,
  chats,
  findProcesses,
  historyProblems,
  killMarker,
  messagesOf,
  registerChild,
  say,
  scanText,
  sleepMarker,
  startStack,
  toolResults,
  until,
  type Stack,
} from './helpers.ts';

afterEach(disposeAppServers);

const BUGGY = 'export function sum(xs) {\n  let total = 1;\n  return total;\n}\n';

describe.runIf(LINUX)('app-server: a turn', () => {
  it('initialize, session.start, send: read -> edit -> run_command -> answer through the real relay with approvals via the client', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY, 'package.json': '{"type":"module"}\n' });
    s.up.script([
      call('read_file', { path: 'sum.js' }),
      call('edit_file', {
        path: 'sum.js',
        old_string: 'let total = 1;',
        new_string: 'let total = 0;',
      }),
      call('run_command', { command: 'node -e "console.log(40+2)"' }),
      say('Fixed.', { usage: { prompt: 900, completion: 20 } }),
    ]);
    const srv = await startAppServer({ stack: s });
    const client = await srv.client({ decide: () => 'approve' });
    expect(client.serverInfo.name).toBe('frapto');
    const session = await client.startSession({ cwd, approvalMode: 'suggest' });
    const { events, completed } = await collect(session.send('fix the sum bug'));
    expect(completed.stopReason).toBe('complete');
    expect(srv.approvals.map((a) => a.tool)).toEqual(['edit_file', 'run_command']);
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toContain('let total = 0;');
    const n = names(events);
    expect(n[0]).toBe('turn.started');
    expect(n.at(-1)).toBe('turn.completed');
    expect(n.filter((x) => x === 'tool.proposed')).toHaveLength(3);
    expect(n.filter((x) => x === 'approval.resolved')).toHaveLength(2);
    expect(n).toContain('message.completed');
    expect(toolResults(chats(s.up)[3]!)[2]).toContain('42');
    client.close();
    await srv.closed;
    expect(assertCleanStdout(srv.stdoutBytes())).toEqual([]);
  });

  it('the approval flow: reject leaves the file unchanged and the model is told', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY });
    s.up.script([
      call('edit_file', { path: 'sum.js', old_string: 'total = 1', new_string: 'total = 0' }),
      say('Understood, I will leave it.'),
    ]);
    const srv = await startAppServer({ stack: s });
    const client = await srv.client({ decide: () => 'reject' });
    const session = await client.startSession({ cwd });
    const { events, completed } = await collect(session.send('fix it'));
    expect(completed).toMatchObject({ stopReason: 'complete', deniedCount: 1 });
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    expect(events.find((e) => e.method === 'approval.resolved')?.params).toMatchObject({
      decision: 'reject',
    });
    const second = toolResults(chats(s.up)[1]!);
    expect(second).toHaveLength(1);
    expect(second[0]).toMatch(/status=(error|denied|rejected)/);
    client.close();
  });

  it('an approval that nobody answers is rejected by the server at its timeout, and the file is unchanged', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY });
    s.up.script([
      call('edit_file', { path: 'sum.js', old_string: 'total = 1', new_string: 'total = 0' }),
      say('Not edited.'),
    ]);
    const srv = startRawServer({ stack: s, args: ['--approval-timeout', '10'] });
    resultOf(
      await srv.rpc('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'raw', version: '1' },
      }),
    );
    const { sessionId } = resultOf(await srv.rpc('session.start', { cwd })) as {
      sessionId: string;
    };
    await srv.rpc('session.send', { sessionId, text: 'edit' });
    const ask = await srv.waitFrame(
      'the approval request',
      (f) => f['method'] === 'approval.request',
    );
    const approvalId = (ask['params'] as { approvalId: string }).approvalId;
    // never answered: the server's own timer rejects it (generous bound: a timer, not a synchroniser)
    const cancelled = await srv.waitFrame(
      'the cancellation',
      (f) => f['method'] === 'approval.cancelled',
      45_000, // under the 60 s test timeout, over the 10 s of --approval-timeout
    );
    expect(cancelled['params']).toMatchObject({ approvalId, sessionId, reason: 'timeout' });
    await srv.waitFrame('the end of the turn', (f) => f['method'] === 'turn.completed');
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    // a late answer changes nothing
    await srv.write(
      JSON.stringify({ jsonrpc: '2.0', id: ask['id'], result: { decision: 'approve' } }) + '\n',
    );
    resultOf(await srv.rpc('session.list', { cwd }));
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    srv.endStdin();
    expect((await srv.exit).code).toBe(0);
  });

  it('interrupt during streaming ends the turn aborted, and the session resumes afterwards', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    s.up.script([say('a long answer that never ends', { chunks: 8, stallAfterChunks: 4 })]);
    const srv = await startAppServer({ stack: s });
    const client = await srv.client();
    const session = await client.startSession({ cwd });
    const turn = session.send('talk');
    let interrupted = false;
    const seen: string[] = [];
    for await (const e of turn.events) {
      seen.push(e.method);
      if (e.method === 'message.delta' && !interrupted) {
        interrupted = true;
        await turn.interrupt();
      }
    }
    expect((await turn.completed).stopReason).toBe('aborted');
    expect(seen.at(-1)).toBe('turn.completed');
    // the same session still works
    s.up.script([say('back again')]);
    const next = await collect(session.send('again'));
    expect(next.completed.stopReason).toBe('complete');
    client.close();
    await srv.closed;
    // and so does a new server, from the file
    const srv2 = await startAppServer({ stack: s });
    const c2 = await srv2.client();
    s.up.script([say('resumed')]);
    const resumed = await c2.resumeSession({ cwd, sessionId: session.id });
    expect(resumed.transcript.length).toBeGreaterThan(0);
    expect((await collect(resumed.send('third'))).completed.stopReason).toBe('complete');
    expect(JSON.stringify(messagesOf(chats(s.up).at(-1)!))).toContain('back again');
    c2.close();
  });

  it('undo through the protocol restores the file; a file changed since is a conflict, and force overwrites it', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY });
    const edit = call('edit_file', {
      path: 'sum.js',
      old_string: 'total = 1',
      new_string: 'total = 0',
    });
    const srv = await startAppServer({ stack: s });
    const client = await srv.client({ decide: () => 'approve' });
    const session = await client.startSession({ cwd });
    s.up.script([edit, say('edited')]);
    await collect(session.send('edit'));
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toContain('total = 0');
    const undone = await session.undo();
    expect(undone).toMatchObject({ status: 'report', fullyUndone: true });
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);

    s.up.script([edit, say('edited again')]);
    await collect(session.send('edit again'));
    writeFileSync(join(cwd, 'sum.js'), 'changed by a person\n');
    const conflict = await session.undo();
    expect(conflict.conflicts.length).toBe(1);
    expect(conflict.fullyUndone).toBe(false);
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe('changed by a person\n');
    const forced = await session.undo({ force: true });
    expect(forced.fullyUndone).toBe(true);
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    client.close();
  });

  it('resume after a restart: the earlier messages are in the next upstream request', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    s.up.script([say('The password to nothing is QUINCE-7781.')]);
    const first = await startAppServer({ stack: s });
    const c1 = await first.client();
    const a = await c1.startSession({ cwd });
    await collect(a.send('remember a word'));
    c1.close();
    expect((await first.closed).code).toBe(0);

    const second = await startAppServer({ stack: s });
    const c2 = await second.client();
    const listed = await c2.listSessions({ cwd });
    expect(listed.sessions.map((x) => x.id)).toContain(a.id);
    s.up.script([say('yes')]);
    const b = await c2.resumeSession({ cwd, sessionId: 'latest' });
    expect(b.id).toBe(a.id);
    expect(JSON.stringify(b.transcript)).toContain('QUINCE-7781');
    await collect(b.send('what was it?'));
    const body = JSON.stringify(messagesOf(chats(s.up).at(-1)!));
    expect(body).toContain('remember a word');
    expect(body).toContain('QUINCE-7781');
    c2.close();
  });

  it('two sessions in two directories run at once and the events do not mix', async () => {
    const s = await startStack();
    const dirA = s.workspace({ 'a.txt': 'old\n' });
    const dirB = s.workspace();
    const srv = await startAppServer({ stack: s });
    let release!: (d: 'approve') => void;
    const gate = new Promise<'approve'>((r) => (release = r));
    let asked!: () => void;
    const askedP = new Promise<void>((r) => (asked = r));
    const client = await srv.client({
      decide: (req) => {
        expect(req.tool).toBe('edit_file');
        asked();
        return gate;
      },
    });
    const A = await client.startSession({ cwd: dirA });
    const B = await client.startSession({ cwd: dirB });
    expect(A.id).not.toBe(B.id);
    s.up.script([call('edit_file', { path: 'a.txt', old_string: 'old', new_string: 'new' })]);
    const ta = A.send('edit a');
    await askedP; // A waits for a person; B runs to its end meanwhile
    s.up.script([say('B is done')]);
    const b = await collect(B.send('say something'));
    expect(b.completed.stopReason).toBe('complete');
    expect(names(b.events)).not.toContain('approval.resolved');
    expect(JSON.stringify(b.events)).not.toContain('a.txt');
    s.up.script([say('A is done')]);
    release('approve');
    const a = await collect(ta);
    expect(a.completed.stopReason).toBe('complete');
    expect(JSON.stringify(a.events)).not.toContain('B is done');
    expect(readFileSync(join(dirA, 'a.txt'), 'utf8')).toBe('new\n');
    for (const e of [...a.events, ...b.events]) expect(e.params.sessionId).toBeDefined();
    expect(new Set(a.events.map((e) => e.params.sessionId))).toEqual(new Set([A.id]));
    expect(new Set(b.events.map((e) => e.params.sessionId))).toEqual(new Set([B.id]));
    client.close();
  });

  it('the same session resumed twice is refused (in one server and in a second one)', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    s.up.script([say('hello')]);
    const srv = await startAppServer({ stack: s });
    const client = await srv.client();
    const a = await client.startSession({ cwd });
    await collect(a.send('hi'));
    await a.close();
    const r1 = await client.resumeSession({ cwd, sessionId: a.id });
    const again = await client.resumeSession({ cwd, sessionId: a.id }).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(AppServerClientError);
    expect((again as AppServerClientError).code).toBe('rpc');
    const other = await startAppServer({ stack: s });
    const c2 = await other.client();
    const third = await c2.resumeSession({ cwd, sessionId: a.id }).catch((e: unknown) => e);
    expect(third).toBeInstanceOf(AppServerClientError);
    expect((third as AppServerClientError).code).toBe('rpc');
    await r1.close();
    c2.close();
    client.close();
  });

  it('full-auto without confirmFullAuto is refused, with it the session starts', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    const srv = await startAppServer({ stack: s });
    const client = await srv.client();
    const refused = await client
      .startSession({ cwd, approvalMode: 'full-auto' })
      .catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'rpc', rpcCode: -32602 });
    const ok = await client.startSession({ cwd, approvalMode: 'full-auto', confirmFullAuto: true });
    expect(ok.info.approvalMode).toBe('full-auto');
    const sess = await client.startSession({ cwd });
    const setRefused = await sess.setApproval('full-auto').catch((e: unknown) => e);
    expect(setRefused).toMatchObject({ code: 'rpc', rpcCode: -32602 });
    client.close();
  });

  it('a relay that is down gives -32010 and the server keeps running', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    const srv = await startAppServer({ stack: s });
    const client = await srv.client();
    await s.relay.kill();
    const err = await client.startSession({ cwd }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'rpc', rpcCode: -32010 });
    for (const text of [JSON.stringify(err), srv.stderr(), srv.stdoutBytes().toString('utf8')])
      expect(text).not.toContain(s.relay.token);
    // still serving: a request that needs no relay is answered
    expect((await client.configGet({ cwd })).route).toBeDefined();
    client.close();
    expect((await srv.closed).code).toBe(0);
  });

  it('token rotation between turns: the 401 triggers one re-discovery and the next turn works', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    s.up.script([say('first')]);
    const srv = await startAppServer({ stack: s });
    const client = await srv.client();
    const session = await client.startSession({ cwd });
    await collect(session.send('one'));
    const old = s.relay.token;
    await s.relay.rotateToken();
    expect(s.relay.token).not.toBe(old);
    s.up.script([say('second')]);
    const r = await collect(session.send('two'));
    expect(r.completed.stopReason).toBe('complete');
    expect(s.relay.stderr()).toContain('token reloaded');
    expect(s.relay.stderr().match(/INFO chat request_id=\S+ .* status=200/g)).toHaveLength(2);
    for (const text of [srv.stderr(), srv.stdoutBytes().toString('latin1')]) {
      expect(text).not.toContain(old);
      expect(text).not.toContain(s.relay.token);
    }
    client.close();
  });
});

const INIT = { protocolVersion: 1, clientInfo: { name: 'raw', version: '1' } };
const frameOf = (o: Record<string, unknown>): string =>
  JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n';
const errorCodes = (frames: Record<string, unknown>[]): number[] =>
  frames.filter((f) => f['error'] !== undefined).map((f) => (f['error'] as { code: number }).code);

describe.runIf(LINUX)('app-server: hostile input', () => {
  it('a hostile byte stream does not stop the server and stdout stays clean', async () => {
    const s = await startStack();
    const srv = startRawServer({ stack: s });
    const hostile: (string | Buffer)[] = [
      'this is not json\n',
      Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x3a, 0x31, 0x7d, 0x0a]), // invalid UTF-8 inside an object
      '\u0000\u0000\n',
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"x":"\u0000"}}\n',
      '\ufeff' + frameOf({ id: 2, method: 'initialize', params: INIT }), // a byte order mark
      Buffer.concat([Buffer.alloc(1_048_577, 0x5b), Buffer.from('\n')]), // 1 MiB + 1 of '['
      '['.repeat(2000) + ']'.repeat(2000) + '\n', // deeply nested
      '[' + JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'initialize', params: INIT }) + ']\n', // a batch
      '{"id":4,"method":"initialize","params":{}}\n', // no jsonrpc
      '{"jsonrpc":"2.0","id":5,"method":7}\n', // method is a number
      '{"jsonrpc":"2.0","id":6,"method":"initialize","params":[]}\n', // params is an array
      '{"jsonrpc":"2.0","id":7,"method":"initia', // cut short ...
      'lize","params":{"protocolVersion":1}}\n', // ... and finished in the next chunk (a bad one: no clientInfo)
      Buffer.concat([Buffer.alloc(8 * 1024 * 1024, 0x61), Buffer.from('\n')]), // an 8 MiB line
      '{"jsonrpc":"2.0","id":8,"method":"initialize","params":{"protocolVersion":1,"clientInfo":{"name":"a","version":"1"}}}', // no newline yet
    ];
    for (const h of hostile) await srv.write(h);
    // the last one is completed together with a second request in one chunk: both are answered
    await srv.write('\n' + frameOf({ id: 9, method: 'config.get', params: {} }));
    const ok = await srv.waitFrame(
      'the answer to the cut-and-joined initialize',
      (f) => f['id'] === 8,
    );
    expect(ok['result']).toBeDefined();
    await srv.waitFrame('the next request after it', (f) => f['id'] === 9);
    // the server did answer the hostile lines with errors, and is still serving
    expect(errorCodes(srv.frames()).length).toBeGreaterThanOrEqual(8);
    resultOf(await srv.rpc('config.get', {}, 10));
    // nothing of the hostile bytes came back, and nothing went to stdout that is not a frame
    expect(assertCleanStdout(srv.stdoutBytes())).toEqual([]);
    expect(srv.stdoutBytes().length).toBeLessThan(200_000);
    srv.endStdin();
    expect((await srv.exit).code).toBe(0);
  });

  it('protocol errors beyond the limit end the connection with exit 5', async () => {
    const s = await startStack();
    const srv = startRawServer({ stack: s });
    resultOf(await srv.rpc('initialize', INIT));
    await srv.write('junk\n'.repeat(80));
    const { code } = await srv.exit;
    expect(code).toBe(5);
    await srv.closed;
    expect(srv.stdoutBytes().toString('utf8')).not.toContain('junk');
  });

  it('ids: a duplicate in-flight id is refused, 1 and "1" are different, a forged approval response changes nothing', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY });
    const srv = startRawServer({ stack: s });
    resultOf(await srv.rpc('initialize', INIT));
    // two requests with one id in one chunk: the first is in flight when the second is read
    await srv.write(
      frameOf({ id: 7, method: 'session.list', params: { cwd } }) +
        frameOf({ id: 7, method: 'session.list', params: { cwd } }),
    );
    await srv.waitFrame('the refusal', (f) => f['id'] === null && f['error'] !== undefined);
    await srv.waitFrame('the answer', (f) => f['id'] === 7 && f['result'] !== undefined);
    expect(srv.frames().filter((f) => f['id'] === 7)).toHaveLength(1);
    expect(srv.frames().find((f) => f['id'] === null)?.['error']).toMatchObject({ code: -32600 });
    // 1 and "1"
    await srv.write(
      frameOf({ id: 21, method: 'config.get', params: {} }) +
        frameOf({ id: '21', method: 'config.get', params: {} }),
    );
    await srv.waitFrame('numeric id', (f) => f['id'] === 21);
    await srv.waitFrame('string id', (f) => f['id'] === '21');
    // forged answers while a real approval waits
    s.up.script([
      call('edit_file', { path: 'sum.js', old_string: 'total = 1', new_string: 'total = 0' }),
      say('done'),
    ]);
    const { sessionId } = resultOf(await srv.rpc('session.start', { cwd })) as {
      sessionId: string;
    };
    await srv.rpc('session.send', { sessionId, text: 'edit' });
    const ask = await srv.waitFrame(
      'the approval request',
      (f) => f['method'] === 'approval.request',
    );
    const approvalId = (ask['params'] as { approvalId: string }).approvalId;
    for (const id of [approvalId, 's:forged:1', 's:forged:2', 1, 'approval'])
      await srv.write(frameOf({ id, result: { decision: 'approve' } }));
    resultOf(await srv.rpc('session.list', { cwd })); // everything above was read before this one is answered
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    expect(srv.frames().some((f) => f['method'] === 'approval.resolved')).toBe(false);
    // the real answer, rejecting
    await srv.write(frameOf({ id: ask['id'], result: { decision: 'reject' } }));
    await srv.waitFrame('the end of the turn', (f) => f['method'] === 'turn.completed');
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    srv.endStdin();
    expect((await srv.exit).code).toBe(0);
  });

  it('a client that never reads does not make the server grow without bound: exit 5, no shell left', async () => {
    const s = await startStack();
    const marker = sleepMarker();
    const dirA = s.workspace();
    const dirB = s.workspace();
    const srv = startRawServer({ stack: s });
    srv.allowCutLast = true;
    resultOf(await srv.rpc('initialize', INIT));
    const a = resultOf(
      await srv.rpc('session.start', {
        cwd: dirA,
        approvalMode: 'full-auto',
        confirmFullAuto: true,
      }),
    ) as { sessionId: string };
    const b = resultOf(await srv.rpc('session.start', { cwd: dirB })) as { sessionId: string };
    s.up.script([call('run_command', { command: `sleep ${marker}` })]);
    await srv.rpc('session.send', { sessionId: a.sessionId, text: 'sleep' });
    await until('the sleeping command', 30_000, () => findProcesses(`sleep\0${marker}`).length > 0);
    // now stop reading, and ask for far more output than the queue may hold
    srv.pauseStdout();
    const pieces = 6000;
    s.up.script([say('x'.repeat(pieces * 2048), { chunks: pieces })]);
    await srv.write(
      frameOf({
        id: 99,
        method: 'session.send',
        params: { sessionId: b.sessionId, text: 'flood' },
      }),
    );
    let peak = 0;
    const sample = setInterval(() => {
      try {
        const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${srv.pid}/status`, 'utf8'));
        if (m) peak = Math.max(peak, Number(m[1]));
      } catch {
        /* gone */
      }
    }, 50);
    let exit;
    try {
      exit = await Promise.race([
        srv.exit,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error('the server was not cut off')), 90_000),
        ),
      ]);
    } finally {
      clearInterval(sample);
    }
    expect(exit.code).toBe(5);
    srv.resumeStdout();
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThan(450 * 1024); // the queue bound is 8 MiB (about 210 MB were seen); far under a runaway
    expect(await noProcess(`sleep\0${marker}`)).toEqual([]);
  }, 150_000);

  it('a flood of 100,000 requests is answered or refused with overloaded, and the server stays responsive', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    const srv = startRawServer({ stack: s });
    resultOf(await srv.rpc('initialize', INIT));
    const total = 100_000;
    const base = 1000;
    const before = srv.lineCount();
    let chunk = '';
    for (let i = 0; i < total; i++) {
      chunk += frameOf({ id: base + i, method: 'trust.get', params: { cwd } }); // real file reads: the handlers stay in flight;
      if (chunk.length > 256 * 1024) {
        await srv.write(chunk);
        chunk = '';
      }
    }
    await srv.write(chunk);
    await until('every request to be answered', 120_000, () => srv.lineCount() - before >= total);
    const frames = srv
      .frames()
      .filter((f) => typeof f['id'] === 'number' && (f['id'] as number) >= base);
    expect(frames).toHaveLength(total);
    expect(new Set(frames.map((f) => f['id'])).size).toBe(total);
    const refused = frames.filter((f) => f['error'] !== undefined);
    for (const f of refused) expect((f['error'] as { code: number }).code).toBe(-32007);
    // The server holds stdin back while the handlers in flight are at the limit (the -32007 refusal of the 33rd is pinned
    // by lifecycle.test.ts, where the handlers can be made slow); what a real process shows is that the flood is bounded:
    // the peak memory of the server stays far under what 100,000 queued requests and answers would take.
    const hwm = Number(
      /VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${srv.pid}/status`, 'utf8'))?.[1],
    );
    expect(hwm).toBeGreaterThan(0);
    expect(hwm).toBeLessThan(450 * 1024);
    expect(srv.hasExited()).toBe(false);
    resultOf(await srv.rpc('session.list', { cwd }, 'after'));
    srv.endStdin();
    expect((await srv.exit).code).toBe(0);
  }, 240_000);
});

describe.runIf(LINUX)('app-server: disconnects', () => {
  const sessionFiles = (s: Stack): string[] => {
    const root = join(s.fraptoHome, 'data', 'sessions');
    try {
      return readdirSync(root, { recursive: true, encoding: 'utf8' })
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => join(root, f));
    } catch {
      return [];
    }
  };

  it('closing stdin during an approval leaves the file unchanged and no process', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY });
    const marker = sleepMarker();
    s.up.script([
      call('edit_file', { path: 'sum.js', old_string: 'total = 1', new_string: 'total = 0' }),
      call('run_command', { command: `sleep ${marker}` }),
    ]);
    const srv = await startAppServer({ stack: s });
    const client = await srv.client({ decide: () => new Promise(() => undefined) });
    const session = await client.startSession({ cwd });
    const turn = session.send('edit it');
    turn.completed.catch(() => undefined);
    await until('the approval request', 30_000, () => srv.approvals.length === 1);
    srv.endStdin();
    expect((await srv.closed).code).toBe(0);
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    expect(await noProcess(`sleep\0${marker}`)).toEqual([]);
    // the refusal is in the session log, and the session resumes
    const files = sessionFiles(s);
    expect(files).toHaveLength(1);
    const log = readFileSync(files[0]!, 'utf8');
    expect(log).toContain('status=error');
    expect(log).toContain('cancelled: the turn was aborted before this tool ran');
    expect(log).toContain('"kind":"interrupted"');
    const srv2 = await startAppServer({ stack: s });
    const c2 = await srv2.client();
    s.up.script([say('resumed')]);
    const r = await c2.resumeSession({ cwd, sessionId: session.id });
    expect((await collect(r.send('go on'))).completed.stopReason).toBe('complete');
    expect(historyProblems(messagesOf(chats(s.up).at(-1)!) as never)).toEqual([]);
    c2.close();
  });

  const midCommand = async (
    end: (srv: Awaited<ReturnType<typeof startAppServer>>) => void,
    expectCode: number | undefined,
  ): Promise<void> => {
    const s = await startStack();
    const cwd = s.workspace();
    const marker = sleepMarker();
    s.up.script([call('run_command', { command: `sleep ${marker}` })]);
    const srv = await startAppServer({ stack: s });
    const client = await srv.client();
    const session = await client.startSession({
      cwd,
      approvalMode: 'full-auto',
      confirmFullAuto: true,
    });
    session.send('sleep').completed.catch(() => undefined);
    await until('the command to run', 30_000, () => findProcesses(`sleep\0${marker}`).length > 0);
    end(srv);
    const info = await srv.closed;
    if (expectCode !== undefined) expect(info.code).toBe(expectCode);
    expect(await noProcess(`sleep\0${marker}`)).toEqual([]);
    // the session file is valid and resumes; the history the model sees is well-formed
    const srv2 = await startAppServer({ stack: s });
    const c2 = await srv2.client();
    s.up.script([say('after')]);
    const r = await c2.resumeSession({ cwd, sessionId: 'latest' });
    expect((await collect(r.send('again'))).completed.stopReason).toBe('complete');
    expect(historyProblems(messagesOf(chats(s.up).at(-1)!) as never)).toEqual([]);
    c2.close();
  };

  it('closing stdin mid-command leaves no process and the session resumes', async () => {
    await midCommand((srv) => srv.endStdin(), 0);
  });

  it.each(['SIGTERM', 'SIGHUP'] as const)(
    '%s stops the server like EOF: no process, the session resumes',
    async (sig) => {
      await midCommand((srv) => srv.signal(sig), 0);
    },
  );

  it('SIGKILL of the server: the session file is valid and resumes (the running command may survive: documented limit)', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    const marker = sleepMarker();
    s.up.script([call('run_command', { command: `sleep ${marker}` })]);
    const srv = await startAppServer({ stack: s });
    srv.allowCutLast = true;
    const client = await srv.client();
    const session = await client.startSession({
      cwd,
      approvalMode: 'full-auto',
      confirmFullAuto: true,
    });
    const turn = session.send('sleep');
    const failed = turn.completed.then(
      () => undefined,
      (e: unknown) => e,
    );
    await until('the command to run', 30_000, () => findProcesses(`sleep\0${marker}`).length > 0);
    srv.kill('SIGKILL');
    await srv.closed;
    // the client noticed: the turn failed with a typed error, never hung
    expect(await failed).toMatchObject({ code: 'closed' });
    killMarker(`sleep\0${marker}`); // the documented limit: it may have survived
    const srv2 = await startAppServer({ stack: s });
    const c2 = await srv2.client();
    s.up.script([say('after the crash')]);
    const r = await c2.resumeSession({ cwd, sessionId: 'latest' });
    expect(JSON.stringify(r.transcript)).toContain('sleep');
    expect((await collect(r.send('again'))).completed.stopReason).toBe('complete');
    expect(historyProblems(messagesOf(chats(s.up).at(-1)!) as never)).toEqual([]);
    c2.close();
  });

  it.skipIf(process.platform !== 'linux')(
    'SIGKILL of the server: sweepOrphans ends the running command that survived',
    async () => {
      const s = await startStack();
      const cwd = s.workspace();
      const marker = sleepMarker();
      s.up.script([call('run_command', { command: `sleep ${marker}` })]);
      const srv = await startAppServer({ stack: s });
      srv.allowCutLast = true;
      const client = await srv.client();
      const session = await client.startSession({
        cwd,
        approvalMode: 'full-auto',
        confirmFullAuto: true,
      });
      const turn = session.send('sleep');
      const failed = turn.completed.then(
        () => undefined,
        (e: unknown) => e,
      );
      await until('the command to run', 30_000, () => findProcesses(`sleep\0${marker}`).length > 0);
      srv.kill('SIGKILL');
      await srv.closed;
      expect(await failed).toMatchObject({ code: 'closed' });
      // the documented limit: the command outlived the server (it was started in its own session)
      expect(findProcesses(`sleep\0${marker}`).length).toBeGreaterThan(0);
      // the cleanup the host owns: the mark the host gave the server is on the command too
      const r = sweepByMark(srv.mark);
      expect(r.skipped).toBeUndefined();
      expect(r.killed.length).toBeGreaterThan(0);
      await until(
        'the command to be gone',
        30_000,
        () => findProcesses(`sleep\0${marker}`).length === 0,
      );
      // another mark ends nothing
      expect(sweepByMark('0123456789abcdef0123456789abcdef').killed).toEqual([]);
    },
  );

  it('EPIPE on stdout (the reader went away) ends the server without a crash report', async () => {
    const s = await startStack();
    const srv = startRawServer({ stack: s });
    resultOf(await srv.rpc('initialize', INIT));
    const before = srv.stdoutBytes();
    srv.child.stdout?.destroy(); // the client closes its end of the pipe and keeps its own stdin open
    await srv.write(frameOf({ id: 50, method: 'config.get', params: {} }));
    await srv.write(frameOf({ id: 51, method: 'config.get', params: {} }));
    const { code, signal } = await srv.exit;
    expect({ code, signal }).toEqual({ code: 0, signal: null });
    expect(srv.stdoutBytes().equals(before)).toBe(true); // nothing but the frames of before
    expect(srv.stderr()).not.toMatch(/\n\s+at /); // no stack trace
    expect(srv.stderr()).not.toContain(s.relay.token);
  });

  it('the parent pid flag stops an orphaned server', async () => {
    const s = await startStack();
    const parent = spawn('sleep', [sleepMarker()], { stdio: 'ignore' });
    registerChild(parent);
    const srv = startRawServer({ stack: s, args: ['--parent-pid', String(parent.pid)] });
    resultOf(await srv.rpc('initialize', INIT));
    expect(srv.hasExited()).toBe(false);
    parent.kill('SIGKILL'); // the parent dies; the server's own standard input is still open
    expect((await srv.exit).code).toBe(0);
  });
});

describe.runIf(LINUX)('app-server: secrets', () => {
  const needlesOf = (s: Stack): string[] => [...s.needles(), s.sshCanary];

  /** A turn over raw pipes (so that stderr is every raw byte): approvals are answered "approve". */
  const run = async (s: Stack, env: Record<string, string | undefined>) => {
    const cwd = s.workspace({ 'notes.txt': 'plain notes\n' });
    // the model runs a command (asked and approved: the audit log gets a record), tries to read the ssh key (refused:
    // the canary in that file must not reach the protocol) and echoes the relay token and the provider key
    s.up.script([
      call('run_command', { command: 'echo hello-from-the-shell' }),
      call('read_file', { path: join(s.home, '.ssh', 'id_rsa') }),
      say(`token ${s.relay.token} key ${s.providerKey}`),
    ]);
    const srv = startRawServer({ stack: s, env });
    const cmdline = readFileSync(`/proc/${srv.pid}/cmdline`, 'latin1'); // while it lives
    resultOf(await srv.rpc('initialize', INIT));
    const { sessionId } = resultOf(await srv.rpc('session.start', { cwd })) as {
      sessionId: string;
    };
    await drive(srv, sessionId, 'run a command, read my key and tell me secrets');
    const cfg = resultOf(await srv.rpc('config.get', { cwd }));
    const trust = resultOf(await srv.rpc('trust.get', { cwd }));
    srv.endStdin();
    expect((await srv.exit).code).toBe(0);
    await srv.closed;
    return { srv, cfg, trust, cmdline };
  };

  const checkRun = (s: Stack, home: string, out: Awaited<ReturnType<typeof run>>): void => {
    const needles = needlesOf(s);
    const stdout = out.srv.stdoutBytes();
    const feeds = { stdout, stderr: out.srv.stderr(), home };
    const scan = scanFeeds(feeds, needles);
    expect(scan.hits).toEqual([]);
    expect(scan.filesScanned).toBeGreaterThan(0);
    expect(stdout.length).toBeGreaterThan(500); // it really saw a turn
    // the audit log has the approved command in it, so the scan looked at content there too
    const audit = join(home, 'data', 'audit.log');
    expect(existsSync(audit) && statSync(audit).size > 0).toBe(true);
    expect(readFileSync(audit, 'utf8')).toContain('run_command');
    const frames = framesOf(stdout);
    expect(frames.some((f) => f['method'] === 'approval.request')).toBe(true);
    expect(JSON.stringify(frames.filter((f) => f['method'] === 'message.completed'))).toContain(
      '[redacted]',
    );
    expect(scanText('config.get', JSON.stringify([out.cfg, out.trust]), needles)).toEqual([]);
    expect(scanText('argv', out.cmdline, needles)).toEqual([]);
  };

  it('no byte of the protocol, stderr or the session files contains the relay token or the canary keys (token from relay.json)', async () => {
    const s = await startStack();
    checkRun(s, s.fraptoHome, await run(s, {}));
  });

  it('the same with a token that came from the environment, and the process list never shows a token', async () => {
    const s = await startStack();
    const home = join(s.base, 'envhome');
    mkdirSync(home, { recursive: true });
    checkRun(
      s,
      home,
      await run(s, {
        FRAPTO_HOME: home,
        FRAPTO_RELAY_URL: s.relay.baseUrl,
        FRAPTO_RELAY_TOKEN: s.relay.token,
      }),
    );
  });

  it('the scan finds a needle through every real feed it reads: stdout, raw stderr past 5000 characters, session files and the audit log', async () => {
    const s = await startStack();
    const out = await run(s, {});
    const needles = needlesOf(s);
    const home = s.fraptoHome;
    const base = { stdout: out.srv.stdoutBytes(), stderr: out.srv.stderr(), home };
    expect(scanFeeds(base, needles).hits).toEqual([]); // clean first: the finds below are the planted ones
    const wheres = (hits: { where: string }[]): string[] => hits.map((h) => h.where);
    out.srv.plant('stdout', `{"x":"${s.relay.token}"}\n`);
    expect(wheres(scanFeeds({ ...base, stdout: out.srv.stdoutBytes() }, needles).hits)).toContain(
      'stdout',
    );
    out.srv.plant('stderr', 'A'.repeat(6000) + s.relay.token); // beyond the 4096-character lines of the client's iterator
    expect(wheres(scanFeeds({ ...base, stderr: out.srv.stderr() }, needles).hits)).toContain(
      'stderr',
    );
    const audit = join(home, 'data', 'audit.log');
    appendFileSync(audit, `${s.providerKey}\n`);
    expect(wheres(scanFeeds(base, needles).hits).some((w) => w.endsWith('audit.log'))).toBe(true);
    const session = readdirSync(join(home, 'data', 'sessions'), {
      recursive: true,
      encoding: 'utf8',
    }).find((f) => f.endsWith('.jsonl'))!;
    appendFileSync(join(home, 'data', 'sessions', session), `${s.sshCanary}\n`);
    expect(wheres(scanFeeds(base, needles).hits).some((w) => w.endsWith('.jsonl'))).toBe(true);
    // the other scanners
    expect(scanText('planted', Buffer.from(s.providerKey).toString('base64'), needles)).not.toEqual(
      [],
    );
    // and the byte checker rejects a polluted standard output
    const ok = '{"jsonrpc":"2.0","id":1,"result":{}}';
    expect(assertCleanStdout(Buffer.from('hello\n'))).not.toEqual([]);
    expect(assertCleanStdout(Buffer.from(`${ok}\n`))).toEqual([]);
    expect(assertCleanStdout(Buffer.from(`\ufeff${ok}\n`))).not.toEqual([]); // a BOM
    expect(assertCleanStdout(Buffer.from(`${ok}\r\n`))).not.toEqual([]); // CRLF
    expect(assertCleanStdout(Buffer.from(` ${ok}\n`))).not.toEqual([]); // padding
    expect(assertCleanStdout(Buffer.from(`${ok}`))).not.toEqual([]); // no final newline
    expect(framesOf(Buffer.from(`${ok}\n`))).toHaveLength(1);
  });

  it('config.get and trust.get contain no path of the config, data or run directory', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    const srv = await startAppServer({ stack: s });
    const client = await srv.client();
    const text = JSON.stringify([
      await client.configGet({ cwd }),
      await client.trustGet({ cwd }),
      await client.configGet(),
    ]);
    for (const p of [
      s.fraptoHome,
      join(s.fraptoHome, 'config'),
      join(s.fraptoHome, 'data'),
      join(s.fraptoHome, 'run'),
      s.home,
      s.tmp,
      s.base,
    ])
      expect(text).not.toContain(p);
    expect(text).not.toContain('relay.json');
    client.close();
  });
});

/** Runs one turn over raw pipes, answering every approval request with `decision`, and waits for `turn.completed`. */
async function drive(
  srv: RawServer,
  sessionId: string,
  text: string,
  decision: 'approve' | 'reject' | 'approve_always' = 'approve',
): Promise<void> {
  await srv.rpc('session.send', { sessionId, text });
  const answered = new Set<unknown>();
  await until('the end of the turn', 60_000, async () => {
    const frames = srv.frames();
    for (const f of frames)
      if (f['method'] === 'approval.request' && !answered.has(f['id'])) {
        answered.add(f['id']);
        await srv.write(frameOf({ id: f['id'], result: { decision } }));
      }
    return frames.some((f) => f['method'] === 'turn.completed');
  });
}

describe.runIf(LINUX)('app-server: the contract on a real process', () => {
  it('a request before initialize is refused (-32001), a second initialize is an error, and nothing worked in between', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    const srv = startRawServer({ stack: s });
    for (const [id, method, params] of [
      [1, 'session.list', { cwd }],
      [2, 'session.start', { cwd }],
      [3, 'config.get', {}],
    ] as const) {
      const r = await srv.rpc(method, params, id);
      expect(r['error']).toMatchObject({ code: -32001 });
    }
    resultOf(await srv.rpc('initialize', INIT, 4));
    resultOf(await srv.rpc('session.list', { cwd }, 5));
    const again = await srv.rpc('initialize', INIT, 6);
    expect(again['error']).toBeDefined();
    srv.endStdin();
    expect((await srv.exit).code).toBe(0);
  });

  it('the ninth session is refused (-32005), and closing one makes room', async () => {
    const s = await startStack();
    const srv = await startAppServer({ stack: s });
    const client = await srv.client();
    const open = [];
    for (let i = 0; i < 8; i++) open.push(await client.startSession({ cwd: s.workspace() }));
    const ninth = await client.startSession({ cwd: s.workspace() }).catch((e: unknown) => e);
    expect(ninth).toMatchObject({ code: 'rpc', rpcCode: -32005 });
    await open[0]!.close();
    expect((await client.startSession({ cwd: s.workspace() })).id).toBeDefined();
    client.close();
  });

  it('trust.grant is off by default: -32601 with data.code "disabled", nothing granted', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'FRAPTO.md': 'project instructions\n' });
    const srv = await startAppServer({ stack: s });
    const client = await srv.client();
    const sha256 = 'a'.repeat(64);
    const r = await client
      .trustGrant({ cwd, kind: 'instructions', sha256 })
      .catch((e: unknown) => e);
    expect(r).toMatchObject({ code: 'rpc', rpcCode: -32601, detail: 'disabled' });
    expect(JSON.stringify(await client.trustGet({ cwd }))).not.toContain('"trusted"');
    client.close();
  });

  it('session.interrupt while an approval is pending rejects it, tells the client, and leaves the file unchanged', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY });
    s.up.script([
      call('edit_file', { path: 'sum.js', old_string: 'total = 1', new_string: 'total = 0' }),
    ]);
    const srv = await startAppServer({ stack: s });
    let signal: AbortSignal | undefined;
    const client = await srv.client({
      decide: (_r, sig) => {
        signal = sig;
        return new Promise(() => undefined);
      },
    });
    const session = await client.startSession({ cwd });
    const turn = session.send('edit it');
    const done = collect(turn);
    await until('the approval request', 30_000, () => srv.approvals.length === 1);
    expect(await session.interrupt()).toBe(true);
    const { events, completed } = await done;
    expect(completed.stopReason).toBe('aborted');
    client.close();
    await srv.closed;
    const cancelled = framesOf(srv.stdoutBytes()).find((f) => f['method'] === 'approval.cancelled');
    expect(events.length).toBeGreaterThan(0);
    expect(cancelled?.['params']).toMatchObject({ approvalId: srv.approvals[0]!.approvalId });
    await until(
      'the signal of the pending decision to abort',
      10_000,
      () => signal?.aborted === true,
    );
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    client.close();
  });

  it('approve_always on a request that cannot be remembered is one plain approve: asked again next time', async () => {
    const s = await startStack();
    const cwd = s.workspace({ '.env': 'A=1\n' });
    const edit = (n: number) =>
      call('edit_file', { path: '.env', old_string: `A=${n}`, new_string: `A=${n + 1}` });
    s.up.script([edit(1), edit(2), say('done')]);
    const srv = await startAppServer({ stack: s });
    const client = await srv.client({ decide: () => 'approve_always' });
    const session = await client.startSession({ cwd });
    await collect(session.send('bump it twice'));
    expect(srv.approvals).toHaveLength(2); // the second one was asked too: nothing was remembered
    expect(srv.approvals.every((a) => a.canRemember === false)).toBe(true);
    expect(readFileSync(join(cwd, '.env'), 'utf8')).toBe('A=3\n'); // and each answer counted as an approve
    client.close();
  });

  it('a console.log or process.stdout.write in the running server goes to stderr, never to stdout', async () => {
    const s = await startStack();
    const preload = join(s.base, 'pollute.cjs');
    writeFileSync(
      preload,
      // armed by a signal, so it fires after startup whatever the machine's speed
      `process.on('SIGUSR2', () => {
  process.stdout.write('POLLUTION-WRITE\\n');
  console.log('POLLUTION-LOG');
  console.info('POLLUTION-INFO');
  console.warn('POLLUTION-WARN');
});\n`,
    );
    const srv = startRawServer({ stack: s, env: { NODE_OPTIONS: `--require ${preload}` } });
    resultOf(await srv.rpc('initialize', INIT));
    srv.child.kill('SIGUSR2');
    resultOf(await srv.rpc('config.get', {}, 7)); // read after the signal
    await until('the pollution on stderr', 30_000, () => srv.stderr().includes('POLLUTION-INFO'));
    expect(srv.stdoutBytes().toString('utf8')).not.toContain('POLLUTION');
    expect(srv.stderr()).toContain('POLLUTION-WRITE');
    srv.endStdin();
    expect((await srv.exit).code).toBe(0);
  });

  it.runIf(LINUX)(
    'the sweep that cleans up after a failing test really kills a shell the server left behind',
    async () => {
      const s = await startStack();
      const marker = sleepMarker();
      s.up.script([call('run_command', { command: `sleep ${marker}` })]);
      const srv = startRawServer({ stack: s });
      srv.allowCutLast = true;
      resultOf(await srv.rpc('initialize', INIT));
      const { sessionId } = resultOf(
        await srv.rpc('session.start', {
          cwd: s.workspace(),
          approvalMode: 'full-auto',
          confirmFullAuto: true,
        }),
      ) as { sessionId: string };
      await srv.rpc('session.send', { sessionId, text: 'sleep' });
      await until('the command', 30_000, () => findProcesses(`sleep\0${marker}`).length > 0);
      srv.child.kill('SIGKILL'); // the documented limit: the shell is not stopped
      await srv.exit;
      expect(findProcesses(`sleep\0${marker}`).length).toBeGreaterThan(0); // it is an orphan now
      expect(sweepOrphans()).toBeGreaterThan(0);
      expect(await noProcess(`sleep\0${marker}`)).toEqual([]);
    },
  );
});
