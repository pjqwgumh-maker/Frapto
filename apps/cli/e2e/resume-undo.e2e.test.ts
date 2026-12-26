// SPDX-License-Identifier: Apache-2.0
//
// A session across processes: --resume brings the earlier conversation back, only one process may hold a session, and
// a rotated relay token is found again once. (/undo after a resume, on a real terminal, is in pty.e2e.test.ts.)
import { discoverRelay } from '@frapto/relay-client';
import { runTurn, type AgentEvent, type Approver } from '@frapto/agent-core';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.ts';
import { compose, type Runtime } from '../src/compose.ts';
import { runUndo } from '../src/undo.ts';
import {
  call,
  chats,
  disposeAll,
  historyProblems,
  messagesOf,
  say,
  scanText,
  startStack,
  until,
  type Stack,
} from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) rt.dispose();
  await disposeAll();
});

const approveAll: Approver = { request: () => Promise.resolve('approve') };

describe('--resume', () => {
  it('latest and an explicit id both bring the conversation back: the upstream sees the earlier messages', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'a.txt': 'file text\n' });
    s.up.script([call('read_file', { path: 'a.txt' }), say('It says: file text.')]);
    const first = await s.run(['-p', '--output-format', 'json', 'read a.txt please'], { cwd });
    expect(first.code).toBe(0);
    const id = (JSON.parse(first.stdout) as { session_id: string }).session_id;
    expect(id).toMatch(/^s_/);

    for (const which of ['latest', id]) {
      s.up.script([say(`second answer via ${which.slice(0, 6)}`)]);
      const n = chats(s.up).length;
      const r = await s.run(
        ['-p', '--output-format', 'json', '--resume', which, 'and what did I ask?'],
        { cwd },
      );
      expect(r.code, r.stderr).toBe(0);
      const doc = JSON.parse(r.stdout) as { session_id: string; result: string };
      expect(doc.session_id).toBe(id);
      expect(doc.result).toContain('second answer');
      const body = chats(s.up)[n]!;
      const text = JSON.stringify(body.body);
      expect(text).toContain('read a.txt please');
      expect(text).toContain('file text');
      expect(text).toContain('and what did I ask?');
      expect(historyProblems(messagesOf(body))).toEqual([]);
    }
    // one session file for all three processes; every line is JSON
    const files = readdirSync(join(s.fraptoHome, 'data', 'sessions'), {
      recursive: true,
      encoding: 'utf8',
    }).filter((f) => f.endsWith('.jsonl'));
    expect(files).toHaveLength(1);
    for (const line of readFileSync(join(s.fraptoHome, 'data', 'sessions', files[0]!), 'utf8')
      .trim()
      .split('\n'))
      expect(() => JSON.parse(line)).not.toThrow();
  });

  it('a session that does not exist is a usage error (exit 2), and --resume cannot be combined with --no-session', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    expect((await s.run(['-p', '--resume', 's_doesnotexist', 'x'], { cwd })).code).toBe(2);
    expect((await s.run(['-p', '--resume', 'latest', '--no-session', 'x'], { cwd })).code).toBe(2);
    expect(chats(s.up)).toHaveLength(0);
  });

  it('a second process on a session that is in use is refused at once (exit 1), the first is not disturbed and the lock is freed after it', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    s.up.script([say('one')]);
    const first = await s.run(['-p', '--output-format', 'json', 'q1'], { cwd });
    const id = (JSON.parse(first.stdout) as { session_id: string }).session_id;

    s.up.script([{ kind: 'hang' }]);
    const holder = s.spawn(['-p', '--resume', id, 'q2'], { cwd });
    await until('the holder to ask the model', 15_000, () => chats(s.up).length > 1);
    const n = chats(s.up).length;
    for (const which of [id, 'latest']) {
      const r = await s.run(['-p', '--resume', which, 'q3'], { cwd });
      expect(r.code).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/another frapto process is using this session/);
      expect(scanText('stderr', r.stderr, s.needles())).toEqual([]);
    }
    expect(chats(s.up)).toHaveLength(n); // the refused ones never reached the model
    expect(holder.child.exitCode).toBeNull(); // and the holder was not disturbed

    holder.child.kill('SIGINT');
    expect((await holder.done).code).toBe(130);
    s.up.script([say('three')]);
    const again = await s.run(['-p', '--resume', id, 'q4'], { cwd });
    expect(again.code, again.stderr).toBe(0);
  });
});

describe('the relay token rotates while a session is open', () => {
  it('a 401 on the second turn discovers the relay again exactly once and the turn succeeds', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    let discoveries = 0;
    const rt = await compose({
      args: parseArgs(['-p', 'x'], { stdinIsTTY: false }),
      env: { ...s.env(), PATH: process.env['PATH'] },
      cwd,
      version: '0.0.0-e2e',
      approver: approveAll,
      home: s.home,
      discover: (o) => {
        discoveries++;
        return discoverRelay({ env: o.env, home: s.home });
      },
    });
    runtimes.push(rt);
    const turn = async (text: string): Promise<AgentEvent[]> => {
      const events: AgentEvent[] = [];
      await runTurn(rt.deps, rt.state, text, new AbortController().signal, (e) => events.push(e));
      return events;
    };
    s.up.script([say('first')]);
    const e1 = await turn('one');
    expect(e1.some((e) => e.type === 'error')).toBe(false);
    expect(discoveries).toBe(1);
    const oldToken = s.relay.token;

    await s.relay.rotateToken();
    expect(s.relay.token).not.toBe(oldToken);
    s.up.script([say('second')]);
    const e2 = await turn('two');
    expect(JSON.stringify(e2)).toContain('second');
    expect(e2.some((e) => e.type === 'error')).toBe(false);
    expect(discoveries).toBe(2); // the first discovery and exactly one more
    // neither token is anywhere in what the turns produced
    expect(scanText('events', JSON.stringify([...e1, ...e2]), [oldToken, s.relay.token])).toEqual(
      [],
    );
    // and the third turn needs no discovery at all
    s.up.script([say('third')]);
    await turn('three');
    expect(discoveries).toBe(2);
  });
});

describe('/undo of a resumed session (no terminal)', () => {
  async function open(s: Stack, cwd: string, argv: string[]): Promise<Runtime> {
    const rt = await compose({
      args: parseArgs(argv, { stdinIsTTY: false }),
      env: { ...s.env(), PATH: process.env['PATH'] },
      cwd,
      version: '0.0.0-e2e',
      approver: approveAll,
      home: s.home,
    });
    runtimes.push(rt);
    return rt;
  }

  it('restores the file of the last turn of the earlier process; a file the user changed since is reported and kept', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'a.js': 'let a = 1;\n', 'b.js': 'let b = 1;\n' });
    let rt = await open(s, cwd, ['-p', 'x']);
    s.up.script([
      call('edit_file', { path: 'a.js', old_string: 'a = 1', new_string: 'a = 2' }),
      call('edit_file', { path: 'b.js', old_string: 'b = 1', new_string: 'b = 2' }),
      say('done'),
    ]);
    await runTurn(rt.deps, rt.state, 'edit both', new AbortController().signal, () => undefined);
    expect(readFileSync(join(cwd, 'a.js'), 'utf8')).toBe('let a = 2;\n');
    rt.dispose(); // the process "ends"
    writeFileSync(join(cwd, 'b.js'), 'let b = 2; // by hand\n');

    rt = await open(s, cwd, ['-p', '--resume', 'latest', 'x']);
    const out = await runUndo(rt, {});
    expect(out.kind).toBe('partial');
    const text = out.lines.join('\n');
    expect(text).toMatch(/restored: .*a\.js/);
    expect(text).toMatch(/not undone: .*b\.js/);
    expect(readFileSync(join(cwd, 'a.js'), 'utf8')).toBe('let a = 1;\n');
    expect(readFileSync(join(cwd, 'b.js'), 'utf8')).toBe('let b = 2; // by hand\n');
  });
});
