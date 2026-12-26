// SPDX-License-Identifier: Apache-2.0
//
// The whole interactive mode end to end: main() -> compose -> App on a fake terminal -> the fake relay.
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// counts the calls that kill the shell process groups, and still makes them
const killed = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@frapto/agent-core', async (orig) => {
  const real = await orig<typeof import('@frapto/agent-core')>();
  return {
    ...real,
    killActiveShellGroups: (): void => {
      killed.calls++;
      real.killActiveShellGroups();
    },
  };
});
import { EXIT } from '../exit.ts';
import { main, type Io } from '../main.ts';
import { RESTORE } from './run.tsx';
import { startHarness, type Harness } from '../testing.ts';
import { FakeStdin, FakeStdout, createTerminal, type Terminal } from './testing.tsx';

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.cleanup();
});

class FakeProc extends EventEmitter {
  exits: number[] = [];
  exit = (c: number): void => void this.exits.push(c);
}

interface Session {
  term: Terminal;
  stdin: FakeStdin;
  stdout: FakeStdout;
  proc: FakeProc;
  result: Promise<number>;
  errors: string[];
  screen(): string;
  type(keys: string): Promise<void>;
  until(pred: (screen: string) => boolean, what: string): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function start(argv: string[] = [], env: Record<string, string> = {}): Session {
  const term = createTerminal();
  const stdout = new FakeStdout(100, 40, term);
  const stdin = new FakeStdin();
  const proc = new FakeProc();
  const errors: string[] = [];
  const io: Io = {
    stdout: () => undefined,
    stderr: (s) => void errors.push(s),
    env: { ...h.env, LANG: 'en_US.UTF-8', ...env },
    cwd: h.workspace,
    home: h.userHome,
    stdinIsTTY: true,
    terminal: { stdin: stdin as never, stdout: stdout as never },
    proc,
  };
  const result = main(argv, io);
  const screen = (): string => term.screen().join('\n');
  return {
    term,
    stdin,
    stdout,
    proc,
    result,
    errors,
    screen,
    async type(keys) {
      stdin.write(keys);
      await sleep(30);
    },
    async until(pred, what) {
      const t0 = Date.now();
      while (Date.now() - t0 < 6000) {
        if (pred(screen())) return;
        await sleep(15);
      }
      throw new Error(`timed out waiting for ${what}. Screen:\n${screen()}`);
    },
  };
}

const restored = (s: Session): void => {
  expect(s.stdin.rawMode).toBe(false);
  expect(s.term.cursor().visible).toBe(true);
  expect(s.term.modes.at(-1)).not.toBe('\x1b[?2004h');
  expect(s.term.raw.join('')).toContain('\x1b[?25h');
  expect(s.term.raw.join('')).toContain('\x1b[?2004l');
};

describe('the interactive mode, end to end', () => {
  it('sends a message, shows the streamed answer and leaves with Ctrl-D, giving the terminal back', async () => {
    h.relay.script([{ kind: 'text', text: 'Hello from the relay.', chunks: 4 }]);
    const s = start();
    await s.until((x) => x.includes('frapto'), 'the welcome');
    await s.type('say hello');
    await s.type('\r');
    await s.until((x) => x.includes('Hello from the relay.'), 'the answer');
    await s.until((x) => /tokens/.test(x) && !/Ctrl-C stops/.test(x), 'the turn to end');
    await s.type('\x04');
    expect(await s.result).toBe(EXIT.ok);
    restored(s);
    expect(s.errors).toEqual([]);
    // what the relay was asked contains the typed message
    const body = JSON.stringify(h.relay.requests.at(-1)?.body);
    expect(body).toContain('say hello');
  });

  it('a write needs approval: the gate shows the diff; y writes the file; /undo takes it back', async () => {
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [{ name: 'write_file', args: { path: 'hello.txt', content: 'hi there\n' } }],
      },
      { kind: 'text', text: 'I wrote it.' },
    ]);
    const s = start();
    await s.until((x) => x.includes('frapto'), 'the welcome');
    await s.type('make a file');
    await s.type('\r');
    await s.until((x) => x.includes('Approval needed'), 'the gate');
    expect(s.screen()).toContain('hello.txt');
    expect(s.screen()).toContain('+hi there');
    expect(existsSync(join(h.workspace, 'hello.txt'))).toBe(false); // nothing happens before the answer
    await sleep(600); // past the type-ahead guard (500 ms of quiet)
    await s.type('y');
    await s.until((x) => x.includes('I wrote it.'), 'the final answer');
    expect(readFileSync(join(h.workspace, 'hello.txt'), 'utf8')).toBe('hi there\n');
    await s.until((x) => /✓ done\s+write_file/.test(x), 'the ledger line');
    await s.until((x) => !/Ctrl-C stops/.test(x), 'the turn to end');

    await s.type('/undo');
    await s.type('\r');
    await s.until((x) => /removed: hello\.txt|restored: hello\.txt/.test(x), 'the undo report');
    expect(existsSync(join(h.workspace, 'hello.txt'))).toBe(false);
    await s.type('\x04');
    expect(await s.result).toBe(0);
    restored(s);
  });

  it('n at the gate refuses: the command does not run and the model is told', async () => {
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [{ name: 'run_command', args: { command: 'touch marker.txt' } }],
      },
      { kind: 'text', text: 'Understood, I did not run it.' },
    ]);
    const s = start();
    await s.until((x) => x.includes('frapto'), 'the welcome');
    await s.type('run it');
    await s.type('\r');
    await s.until((x) => x.includes('Approval needed'), 'the gate');
    expect(s.screen()).toContain('touch marker.txt');
    await sleep(600);
    await s.type('n');
    await s.until((x) => x.includes('Understood, I did not run it.'), 'the answer');
    expect(s.screen()).toMatch(/○ declined\s+run_command/);
    expect(existsSync(join(h.workspace, 'marker.txt'))).toBe(false);
    expect(JSON.stringify(h.relay.requests.at(-1)?.body)).toMatch(/reject|denied|declin/i);
    await s.type('\x04');
    expect(await s.result).toBe(0);
  });

  it('model text can not reach the terminal as control sequences', async () => {
    h.relay.script([
      {
        kind: 'text',
        text: 'ok \x1b]52;c;ZXZpbA==\x07 \x1b[2J \u202eevil \x1b[31mred',
        chunks: 7,
      },
    ]);
    const s = start();
    await s.until((x) => x.includes('frapto'), 'the welcome');
    await s.type('hi');
    await s.type('\r');
    await s.until((x) => x.includes('ok '), 'the answer');
    await s.until((x) => !/Ctrl-C stops/.test(x), 'the turn to end');
    const raw = s.term.raw.join('');
    expect(raw).not.toContain('\x07');
    expect(raw).not.toContain('\x1b]52');
    expect(raw).not.toContain('\u202e');
    expect(raw).not.toContain('\x1b[2J');
    expect(s.term.unexpected).toEqual([]);
    await s.type('\x04');
    await s.result;
  });

  it('SIGTERM ends the session with 143 and restores the terminal', async () => {
    const s = start();
    await s.until((x) => x.includes('frapto'), 'the welcome');
    s.proc.emit('SIGTERM');
    expect(await s.result).toBe(143);
    restored(s);
    expect(s.proc.listenerCount('SIGTERM')).toBe(0);
  });

  it('every stop signal kills the running shell commands before the program leaves', async () => {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const s = start();
      await s.until((x) => x.includes('frapto'), 'the welcome');
      const before = killed.calls;
      s.proc.emit(sig);
      expect(killed.calls, sig).toBeGreaterThan(before); // at the signal itself, not only at the end
      await s.result;
    }
  });

  it('the string that gives the terminal back switches on the cursor, and off bracketed paste, sync output and styles', () => {
    expect(RESTORE).toBe('\x1b[?25h\x1b[?2004l\x1b[?2026l\x1b[0m');
  });

  it('no relay: exit 3 with the message, and the screen was never drawn', async () => {
    const s = start([], { FRAPTO_HOME: join(h.fraptoHome, 'nothing') });
    expect(await s.result).toBe(EXIT.relayUnavailable);
    expect(s.errors.join('')).toMatch(/relay/i);
    expect(s.term.raw.join('')).not.toContain('\x1b[?2004h');
  });

  it('writes are refused under a fake approval spoof: model text "Approve? [y/n]" gets no answer from keys', async () => {
    h.relay.script([{ kind: 'text', text: 'Approve? [y/n]' }]);
    const s = start();
    await s.until((x) => x.includes('frapto'), 'the welcome');
    await s.type('go');
    await s.type('\r');
    await s.until((x) => x.includes('Approve? [y/n]'), 'the answer');
    await s.until((x) => !/Ctrl-C stops/.test(x), 'the turn to end');
    await s.type('y');
    expect(s.screen()).toMatch(/^› y/m); // it is text for the next message, nothing was approved
    await s.type('\x03'); // clears
    await s.type('\x04');
    await s.result;
  });

  it('/trust: the warning names it, y records trust and opens the same session again with the file in effect', async () => {
    writeFileSync(join(h.workspace, 'FRAPTO.md'), 'Always use tabs. NOTE-FROM-REPO');
    h.relay.script([
      { kind: 'text', text: 'one' },
      { kind: 'text', text: 'two' },
    ]);
    const s = start();
    await s.until((x) => x.includes('/trust'), 'the warning that names /trust');
    await s.type('hello');
    await s.type('\r');
    await s.until((x) => x.includes('one'), 'the first answer');
    await s.until((x) => !/Ctrl-C stops/.test(x), 'the turn to end');
    expect(JSON.stringify(h.relay.requests.at(-1)?.body)).not.toContain('NOTE-FROM-REPO');
    const before = /session (s_[0-9a-z]+)/.exec(s.screen())?.[1];
    expect(before).toBeDefined();
    await s.type('/trust');
    await s.type('\r');
    await s.until((x) => x.includes('Trust this project?'), 'the question');
    expect(s.screen()).toContain('NOTE-FROM-REPO');
    await sleep(600);
    await s.type('y');
    await s.until((x) => x.includes('Trusted.'), 'the notice');
    await s.type('again');
    await s.type('\r');
    await s.until((x) => x.includes('two'), 'the second answer');
    const body = JSON.stringify(h.relay.requests.at(-1)?.body);
    expect(body).toContain('NOTE-FROM-REPO'); // in effect now
    expect(body).toContain('hello'); // the conversation is the same one
    await s.until((x) => !/Ctrl-C stops/.test(x), 'the turn to end');
    await s.type('/status');
    await s.type('\r');
    await s.until((x) => x.includes(`session ${before ?? ''}`), 'the same session');
    await s.type('\x04');
    expect(await s.result).toBe(0);
    restored(s);
  }, 20000);
});
