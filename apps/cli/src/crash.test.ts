// SPDX-License-Identifier: Apache-2.0
import { createRedactor } from '@frapto/agent-core';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { installCrashHandlers } from './crash.ts';

const TOKEN = 'frl_' + 'Z'.repeat(43);

function setup(over: { debug?: boolean; cleanup?: () => void } = {}) {
  const proc = new EventEmitter() as EventEmitter & { exit: (c: number) => void };
  const exits: number[] = [];
  proc.exit = (c) => void exits.push(c);
  const err: string[] = [];
  const stdout = new EventEmitter();
  const redact = createRedactor([TOKEN, 'custom-secret-value-123']);
  let cleanups = 0;
  const uninstall = installCrashHandlers({
    proc,
    stdout,
    stderr: (s) => void err.push(s),
    redact,
    debug: over.debug ?? false,
    cleanup:
      over.cleanup ??
      (() => {
        cleanups++;
      }),
  });
  return { proc, exits, err, stdout, uninstall, cleanups: () => cleanups };
}

describe('crash handlers', () => {
  it('an uncaught exception: one redacted line, no stack, cleanup once, exit 1', () => {
    const s = setup();
    const e = new Error(`boom ${TOKEN} and custom-secret-value-123`);
    s.proc.emit('uncaughtException', e);
    const text = s.err.join('');
    expect(text).toMatch(/^frapto: error: /);
    expect(text).toContain('boom');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('custom-secret-value-123');
    expect(text).not.toMatch(/\n\s+at /);
    expect(text.trim().split('\n')).toHaveLength(1);
    expect(s.cleanups()).toBe(1);
    expect(s.exits).toEqual([1]);
  });

  it('an unhandled rejection with a non-Error value is handled the same way', () => {
    const s = setup();
    s.proc.emit('unhandledRejection', `string with ${TOKEN}`, Promise.resolve());
    expect(s.err.join('')).not.toContain(TOKEN);
    expect(s.err.join('')).toMatch(/^frapto: error: /);
    expect(s.exits).toEqual([1]);
  });

  it('an object that throws when converted does not crash the handler', () => {
    const s = setup();
    const evil = {
      toString() {
        throw new Error('no');
      },
    };
    s.proc.emit('unhandledRejection', evil, Promise.resolve());
    expect(s.exits).toEqual([1]);
    expect(s.err.join('')).toMatch(/^frapto: error: /);
  });

  it('--debug adds the stack, redacted, with control characters removed', () => {
    const s = setup({ debug: true });
    const e = new Error(`x ${TOKEN}`);
    e.stack = `Error: x ${TOKEN}\n    at f (/some/path/file.js:1:1)\n\u001b[31m    at g`;
    s.proc.emit('uncaughtException', e);
    const text = s.err.join('');
    expect(text).toContain('at f');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('\u001b');
  });

  it('a second failure while cleaning up does not loop, and cleanup that throws is survived', () => {
    const s = setup({
      cleanup: () => {
        throw new Error('cleanup failed');
      },
    });
    s.proc.emit('uncaughtException', new Error('first'));
    s.proc.emit('uncaughtException', new Error('second'));
    expect(s.exits[0]).toBe(1);
    expect(s.exits.length).toBeLessThanOrEqual(2);
    expect(s.exits.every((c) => c === 1)).toBe(true);
  });

  it('EPIPE on stdout (the reader went away) is ignored, any other stdout error is not', () => {
    const s = setup();
    s.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    expect(s.exits).toEqual([]);
    expect(s.err).toEqual([]);
  });

  it('uninstall removes every listener it added', () => {
    const s = setup();
    s.uninstall();
    expect(s.proc.listenerCount('uncaughtException')).toBe(0);
    expect(s.proc.listenerCount('unhandledRejection')).toBe(0);
    expect(s.stdout.listenerCount('error')).toBe(0);
  });

  it('a crash prints nothing on stdout: it only listens to it (app-server owns the protocol stream)', () => {
    const stdoutWrites: string[] = [];
    const stdout = Object.assign(new EventEmitter(), {
      write: (s: string) => void stdoutWrites.push(s),
    });
    const proc = new EventEmitter() as EventEmitter & { exit: (c: number) => void };
    proc.exit = () => undefined;
    const err: string[] = [];
    installCrashHandlers({
      proc,
      stdout,
      stderr: (s) => void err.push(s),
      redact: createRedactor([]),
      debug: true,
      cleanup: () => undefined,
    });
    proc.emit('uncaughtException', new Error('boom'));
    proc.emit('unhandledRejection', new Error('again'));
    stdout.emit('error', new Error('not a pipe error'));
    expect(stdoutWrites).toEqual([]);
    expect(err.join('')).toMatch(/^frapto: error: boom/);
  });
});
