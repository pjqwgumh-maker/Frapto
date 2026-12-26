// SPDX-License-Identifier: Apache-2.0
//
// The interactive mode in this process (main() on a fake terminal, as the unit tests do) but against the REAL relay
// and the real file system: the approval gate answers y and n, and /undo takes the edit back. The built bundle on a real
// terminal is in pty.e2e.test.ts.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main, type Io } from '../src/main.ts';
import { FakeStdin, FakeStdout, createTerminal } from '../src/tui/testing.tsx';
import {
  call,
  chats,
  disposeAll,
  PAST_APPROVAL_GUARD_MS,
  say,
  scanText,
  startStack,
  type Stack,
} from './helpers.ts';

afterEach(disposeAll);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

class FakeProc extends EventEmitter {
  exits: number[] = [];
  exit = (c: number): void => void this.exits.push(c);
}

function start(s: Stack, cwd: string) {
  const term = createTerminal();
  const stdin = new FakeStdin();
  const stdout = new FakeStdout(100, 40, term);
  const errors: string[] = [];
  const io: Io = {
    stdout: () => undefined,
    stderr: (t) => void errors.push(t),
    env: { ...s.env(), PATH: process.env['PATH'] },
    cwd,
    home: s.home,
    stdinIsTTY: true,
    terminal: { stdin: stdin as never, stdout: stdout as never },
    proc: new FakeProc(),
  };
  const result = main([], io);
  const screen = (): string => term.screen().join('\n');
  return {
    term,
    stdin,
    errors,
    result,
    screen,
    async type(keys: string) {
      stdin.write(keys);
      await sleep(30);
    },
    async until(pred: (x: string) => boolean, what: string) {
      const t0 = Date.now();
      while (Date.now() - t0 < 15_000) {
        if (pred(screen())) return;
        await sleep(15);
      }
      throw new Error(`timed out waiting for ${what}. Screen:\n${screen()}`);
    },
  };
}

const BUGGY = 'let total = 1;\n';
const edit = call('edit_file', {
  path: 'sum.js',
  old_string: 'total = 1',
  new_string: 'total = 0',
});

describe('the TUI against the real relay', () => {
  it('y applies the edit, /undo reverts it, Ctrl-D leaves; the terminal is given back and nothing secret was shown', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY });
    s.up.script([edit, say('Fixed it.')]);
    const t = start(s, cwd);
    await t.until((x) => x.includes('frapto'), 'the welcome');
    await t.type('fix the sum');
    await t.type('\r');
    await t.until((x) => x.includes('Approval needed'), 'the gate');
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    await sleep(PAST_APPROVAL_GUARD_MS);
    await t.type('y');
    await t.until((x) => x.includes('Fixed it.'), 'the answer');
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe('let total = 0;\n');
    await t.until((x) => !/Ctrl-C stops/.test(x), 'the turn to end');
    await t.type('/undo');
    await t.type('\r');
    await t.until((x) => /restored: .*sum\.js/.test(x), 'the undo report');
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    await t.type('\x04');
    expect(await t.result).toBe(0);
    expect(t.stdin.rawMode).toBe(false);
    expect(t.term.cursor().visible).toBe(true);
    expect(t.term.raw.join('')).toContain('\x1b[?2004l');
    expect(scanText('screen', t.term.raw.join('') + t.errors.join(''), s.needles())).toEqual([]);
    // the relay (not a fake of it) carried both requests
    expect(chats(s.up)).toHaveLength(2);
    expect(s.relay.stderr()).toMatch(/status=200/);
  });

  it('n denies: the file is unchanged, the model is told, and the program goes on', async () => {
    const s = await startStack();
    const cwd = s.workspace({ 'sum.js': BUGGY });
    s.up.script([edit, say('Understood, left it.')]);
    const t = start(s, cwd);
    await t.until((x) => x.includes('frapto'), 'the welcome');
    await t.type('fix the sum');
    await t.type('\r');
    await t.until((x) => x.includes('Approval needed'), 'the gate');
    await sleep(PAST_APPROVAL_GUARD_MS);
    await t.type('n');
    await t.until((x) => x.includes('Understood, left it.'), 'the answer');
    expect(readFileSync(join(cwd, 'sum.js'), 'utf8')).toBe(BUGGY);
    expect(JSON.stringify(chats(s.up).at(-1)?.body)).toMatch(/reject|denied|declin/i);
    await t.type('\x04');
    expect(await t.result).toBe(0);
  });
});
