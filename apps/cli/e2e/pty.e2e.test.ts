// SPDX-License-Identifier: Apache-2.0
//
// The interactive mode of the BUILT bundle on a real pseudo terminal, against the real relay: the approval gate, /undo
// (also after the session was closed and resumed), and the terminal that is given back on every way out.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  call,
  chats,
  disposeAll,
  findProcesses,
  isAlive,
  killMarker,
  PAST_APPROVAL_GUARD_MS,
  say,
  sleepMarker,
  startStack,
  until,
  type Stack,
} from './helpers.ts';
import { spawnPty, type PtySession } from './pty.ts';

const markers: string[] = [];
afterEach(async () => {
  for (const m of markers.splice(0)) killMarker(m);
  await disposeAll();
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const idle = (x: string): boolean => !/Ctrl-C stops/.test(x);

async function start(s: Stack, cwd: string, args: string[] = []): Promise<PtySession> {
  const p = await spawnPty(args, { cwd, env: s.env() });
  await p.until((x) => x.includes('frapto'), 'the welcome');
  // the first frame is drawn before raw mode is on; keys typed in between would be lost (final review C-1)
  await p.ready();
  return p;
}

async function send(p: PtySession, text: string): Promise<void> {
  await p.write(text);
  await p.write('\r');
}

const BUGGY = 'let total = 1;\n';
const edit = call('edit_file', {
  path: 'sum.js',
  old_string: 'total = 1',
  new_string: 'total = 0',
});

/** The terminal is the person's again: cooked mode, cursor shown, bracketed paste and synchronized output off. */
function expectRestored(
  p: PtySession,
  exit: { tty: { icanon: boolean; echo: boolean } | undefined },
): void {
  expect(exit.tty).toEqual({ icanon: true, echo: true });
  const raw = p.raw();
  expect(raw.lastIndexOf('\x1b[?25h')).toBeGreaterThan(raw.lastIndexOf('\x1b[?25l'));
  expect(raw.lastIndexOf('\x1b[?2004l')).toBeGreaterThan(raw.lastIndexOf('\x1b[?2004h'));
  expect(raw.lastIndexOf('\x1b[?2026l')).toBeGreaterThanOrEqual(raw.lastIndexOf('\x1b[?2026h'));
}

describe('the TUI on a real terminal', () => {
  it('shows the gate, y applies the edit, /undo restores the file, Ctrl-D leaves and gives the terminal back', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY });
    s.up.script([edit, say('Changed it.')]);
    const p = await start(s, cwd);
    await send(p, 'fix the sum');
    await p.until((x) => x.includes('Approval needed'), 'the gate');
    expect(p.screen()).toContain('sum.js');
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY); // nothing before the answer
    await sleep(PAST_APPROVAL_GUARD_MS); // past the type-ahead guard
    await p.write('y');
    await p.until((x) => x.includes('Changed it.'), 'the answer');
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe('let total = 0;\n');
    await p.until(idle, 'the turn to end');
    await send(p, '/undo');
    await p.until((x) => /restored: sum\.js/.test(x), 'the undo report');
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    await p.write('\x04');
    const exit = await p.exit;
    expect(exit.code).toBe(0);
    expectRestored(p, exit);
  });

  it('n refuses: the file is unchanged and the model is told', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY });
    s.up.script([edit, say('Understood.')]);
    const p = await start(s, cwd);
    await send(p, 'fix the sum');
    await p.until((x) => x.includes('Approval needed'), 'the gate');
    await sleep(PAST_APPROVAL_GUARD_MS);
    await p.write('n');
    await p.until((x) => x.includes('Understood.'), 'the answer');
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    expect(JSON.stringify(chats(s.up).at(-1)?.body)).toMatch(/reject|denied|declin/i);
    await p.write('\x04');
    expect((await p.exit).code).toBe(0);
  });

  it('/undo works after the program was closed and started again with --resume; a file the user changed afterwards is reported, not overwritten', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY, 'other.js': 'let n = 1;\n' });
    s.up.script([
      edit,
      call('edit_file', { path: 'other.js', old_string: 'n = 1', new_string: 'n = 2' }),
      say('Changed both.'),
    ]);
    let p = await start(s, cwd);
    await send(p, 'fix both');
    for (let i = 0; i < 2; i++) {
      await p.until((x) => x.includes('Approval needed'), `gate ${i + 1}`);
      await sleep(PAST_APPROVAL_GUARD_MS);
      await p.write('y');
      await p.until((x) => !/Approval needed/.test(x), `gate ${i + 1} to close`);
    }
    await p.until((x) => x.includes('Changed both.'), 'the answer');
    await p.until(idle, 'the turn to end');
    await p.write('\x04');
    expect((await p.exit).code).toBe(0);

    // the person edits one of the files by hand while the program is closed
    writeFileSync(join(cwd, 'other.js'), 'let n = 2; // my own change\n');

    p = await start(s, cwd, ['--resume']);
    expect(p.screen()).toMatch(/Resumed session s_\w+/);
    await send(p, '/undo');
    await p.until((x) => /not undone: other\.js/.test(x), 'the conflict report');
    expect(p.screen()).toMatch(/changed after the agent wrote it/);
    expect(p.screen()).toMatch(/restored: sum\.js/);
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    expect(readFileSync(join(cwd, 'other.js'), 'utf8')).toBe('let n = 2; // my own change\n'); // never overwritten
    await p.write('\x04');
    expect((await p.exit).code).toBe(0);
  });
});

describe('the terminal is given back on every way out', () => {
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)(
    '%s while a command (with a grandchild) runs in the TUI: exit %i, tree dead, cooked mode back, cursor shown',
    async (sig, code) => {
      const s = await startStack();
      const cwd = s.workspace();
      const marker = sleepMarker();
      markers.push(marker);
      s.up.script([
        call('run_command', { command: `sleep ${marker}; echo done` }),
        say('unreachable'),
      ]);
      const p = await start(s, cwd, ['--approval', 'full-auto']);
      await send(p, 'run it');
      await until('the sleep to start', 20_000, () => findProcesses(`sleep\0${marker}`).length > 0);
      const [sleeper] = findProcesses(`sleep\0${marker}`);
      p.signal(sig);
      const exit = await p.exit;
      expect(exit.code).toBe(code);
      expectRestored(p, exit);
      await until('the sleep to be gone', 3000, () => findProcesses(marker).length === 0);
      expect(isAlive(sleeper!)).toBe(false);
      expect(isAlive(p.pid)).toBe(false);
      expect(p.term.unexpected).toEqual([]);
    },
    60_000,
  );

  it('positive control: a program that is killed (SIGKILL) cannot restore anything, and the checks see it', async () => {
    const s = await startStack();
    s.up.script([say('x')]);
    const p = await start(s, s.workspace());
    p.signal('SIGKILL');
    const exit = await p.exit;
    expect(exit.code).toBe(-1);
    expect(exit.signal).toBe(9);
    expect(exit.tty).toEqual({ icanon: false, echo: false }); // still in raw mode
    expect(() => expectRestored(p, exit)).toThrow();
    expect(isAlive(p.pid)).toBe(false);
  });

  it('closing the terminal window (the pty is hung up) ends the program with 129 and no process stays behind', async () => {
    const s = await startStack();
    const marker = sleepMarker();
    markers.push(marker);
    s.up.script([
      call('run_command', { command: `sleep ${marker}; echo done` }),
      say('unreachable'),
    ]);
    const p = await start(s, s.workspace(), ['--approval', 'full-auto']);
    await send(p, 'run it');
    await until('the sleep to start', 20_000, () => findProcesses(`sleep\0${marker}`).length > 0);
    p.hangup();
    const exit = await p.exit;
    expect(exit.code).toBe(129);
    await until('the sleep to be gone', 3000, () => findProcesses(marker).length === 0);
    expect(isAlive(p.pid)).toBe(false);
  });

  it('Ctrl-C while the model streams stops the turn and the program stays usable; Ctrl-D then leaves cleanly', async () => {
    const s = await startStack();
    s.up.script([say('slow words', { chunks: 6, stallAfterChunks: 3 }), say('second turn works')]);
    const p = await start(s, s.workspace());
    await send(p, 'talk');
    await until('the request', 15_000, () => chats(s.up).length > 0);
    await sleep(500);
    await p.write('\x03');
    await p.until(idle, 'the turn to stop');
    await send(p, 'again');
    await p.until((x) => x.includes('second turn works'), 'the next answer');
    await p.until(idle, 'the turn to end');
    await p.write('\x04');
    const exit = await p.exit;
    expect(exit.code).toBe(0);
    expectRestored(p, exit);
    expect(existsSync(s.base)).toBe(true);
  });
});
