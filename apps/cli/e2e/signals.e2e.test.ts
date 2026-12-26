// SPDX-License-Identifier: Apache-2.0
//
// Stop signals: SIGINT / SIGTERM / SIGHUP while the model streams and while a command runs. The whole process tree
// must be gone, the exit code is 128 + the signal, and the session that is left behind resumes.
import { afterEach, describe, expect, it } from 'vitest';
import {
  call,
  chats,
  disposeAll,
  findProcesses,
  historyProblems,
  isAlive,
  killMarker,
  messagesOf,
  say,
  sleepMarker,
  startStack,
  until,
} from './helpers.ts';

const markers: string[] = [];
afterEach(async () => {
  for (const m of markers.splice(0)) killMarker(m); // the safety net: a passing test leaves nothing to kill
  await disposeAll();
});

describe('signals', () => {
  it('SIGINT during a stream exits 130 within 2 seconds, closes the request, leaves no process and writes a session that resumes', async () => {
    const s = await startStack();
    const cwd = s.workspace();
    s.up.script([say('streaming words', { chunks: 8, stallAfterChunks: 3 })]);
    const p = s.spawn(['-p', 'first question'], { cwd });
    await until('the stream to start', 15_000, () => chats(s.up).length > 0);
    await new Promise((r) => setTimeout(r, 400)); // some of the answer has arrived
    const t0 = Date.now();
    p.child.kill('SIGINT');
    const r = await p.done;
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.code).toBe(130);
    expect(r.stdout).toBe('');
    expect(isAlive(p.pid)).toBe(false);
    // the relay was told to stop: the upstream request is closed from the other side
    await until('the upstream request to close', 5000, () => chats(s.up)[0]?.aborted);

    s.up.script([say('resumed fine')]);
    const again = await s.run(['-p', '--resume', 'latest', 'second question'], { cwd });
    expect(again).toMatchObject({ code: 0, stdout: 'resumed fine\n' });
    const msgs = messagesOf(chats(s.up).at(-1)!);
    expect(msgs.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      'first question',
      'second question',
    ]);
    expect(historyProblems(msgs)).toEqual([]);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)(
    '%s while a command (with a grandchild) runs: exit %i, the whole tree is dead, no new model call, the session resumes',
    async (sig, code) => {
      const s = await startStack();
      const cwd = s.workspace();
      const marker = sleepMarker();
      markers.push(marker);
      // `sleep` is a grandchild of the CLI (CLI -> sh -c -> sleep): the shell does not exec it because more follows
      s.up.script([
        call('run_command', { command: `sleep ${marker}; echo done` }),
        say('unreachable'),
      ]);
      const p = s.spawn(['-p', '--approval', 'full-auto', 'run the thing'], { cwd });
      await until('the sleep to start', 20_000, () => findProcesses(`sleep\0${marker}`).length > 0);
      const [sleeper] = findProcesses(`sleep\0${marker}`);
      expect(sleeper).toBeDefined();
      const t0 = Date.now();
      p.child.kill(sig);
      const r = await p.done;
      expect(r.code).toBe(code);
      expect(r.stdout).toBe('');
      expect(Date.now() - t0).toBeLessThan(5000);
      // whole tree dead: the CLI, the shell, the sleep
      await until('the sleep to be gone', 3000, () => findProcesses(marker).length === 0);
      expect(isAlive(sleeper!)).toBe(false);
      expect(isAlive(p.pid)).toBe(false);
      expect(chats(s.up)).toHaveLength(1);

      // the interrupted tool call has an answer in the history, so the next turn is valid
      s.up.script([say('after the signal')]);
      const again = await s.run(['-p', '--resume', 'latest', 'and now?'], { cwd });
      expect(again).toMatchObject({ code: 0, stdout: 'after the signal\n' });
      const msgs = messagesOf(chats(s.up).at(-1)!);
      expect(historyProblems(msgs)).toEqual([]);
      expect(msgs.some((m) => m.role === 'tool')).toBe(true);
    },
    60_000,
  );

  it('a second signal does not wait for the clean stop', async () => {
    const s = await startStack();
    s.up.script([{ kind: 'hang' }]);
    const p = s.spawn(['-p', 'hi'], { cwd: s.workspace() });
    await until('the request', 15_000, () => chats(s.up).length > 0);
    p.child.kill('SIGTERM');
    p.child.kill('SIGTERM');
    const r = await p.done;
    expect(r.code).toBe(143);
  });
});
