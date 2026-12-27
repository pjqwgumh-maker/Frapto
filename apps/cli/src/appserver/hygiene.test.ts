// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { MAX_WARNING_CHARS } from '@frapto/app-server-protocol';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { guardStdout, type ProcLike } from './hygiene.ts';

const TOKEN = 'frl_' + 'Q'.repeat(43);

class FakeStream extends EventEmitter {
  chunks: (string | Uint8Array)[] = [];
  full = false;
  write(chunk: string | Uint8Array, a?: unknown, b?: unknown): boolean {
    this.chunks.push(chunk);
    const cb = typeof a === 'function' ? a : b;
    if (typeof cb === 'function') (cb as () => void)();
    return !this.full;
  }
  text(): string {
    return this.chunks.map((c) => (typeof c === 'string' ? c : Buffer.from(c).toString())).join('');
  }
}
function fakeProc(env: Record<string, string | undefined> = {}) {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: FakeStream;
    stderr: FakeStream;
    env: Record<string, string | undefined>;
  };
  proc.stdout = new FakeStream();
  proc.stderr = new FakeStream();
  proc.env = env;
  const realWrite = proc.stdout.write;
  return { proc: proc as unknown as ProcLike & typeof proc, realWrite };
}
function fakeConsole() {
  const c: Record<string, (...a: unknown[]) => void> = {};
  const calls: string[] = [];
  for (const m of ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir'])
    c[m] = () => void calls.push(`REAL ${m}`);
  return { console: c, calls };
}

describe('guardStdout', () => {
  it('console.* and process.stdout.write after startup go to stderr', () => {
    const { proc } = fakeProc();
    const { console: con, calls } = fakeConsole();
    const g = guardStdout(proc, { console: con });
    for (const m of ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir'])
      con[m]!(`hello from ${m}`, { a: 1 });
    expect(calls).toEqual([]);
    expect(proc.stdout.write('plain text\n')).toBe(true);
    proc.stdout.write(new TextEncoder().encode('bytes\n'));
    let called = 0;
    proc.stdout.write('with callback', () => called++);
    proc.stdout.write('with encoding and callback', 'utf8', () => called++);
    expect(called).toBe(2);
    // nothing reached the real stdout: that is the frame sink's alone
    expect(proc.stdout.chunks).toEqual([]);
    const err = proc.stderr.text();
    for (const m of ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir'])
      expect(err).toContain(`hello from ${m}`);
    expect(err).toContain('plain text\n');
    expect(err).toContain('bytes\n');
    expect(g.frameSink.write(new TextEncoder().encode('{"a":1}\n'))).toBe(true);
    expect(proc.stdout.text()).toBe('{"a":1}\n');
  });

  it('nothing but the frame writer holds the real stdout write', () => {
    const { proc, realWrite } = fakeProc();
    const { console: con } = fakeConsole();
    const g = guardStdout(proc, { console: con });
    // a dependency that takes the write function AFTER the guard gets the redirect, not the real one
    const late = proc.stdout.write.bind(proc.stdout);
    late('late binding');
    expect(proc.stdout.chunks).toEqual([]);
    expect(proc.stdout.write).not.toBe(realWrite);
    // the sink is the only way in; it passes the bytes through and says whether the stream is full
    proc.stdout.full = true;
    expect(g.frameSink.write(new TextEncoder().encode('x\n'))).toBe(false);
    expect(proc.stdout.text()).toBe('x\n');
    let drained = 0;
    g.frameSink.onDrain(() => drained++);
    proc.stdout.emit('drain');
    proc.stdout.emit('drain');
    expect(drained).toBe(1);
  });

  it('refuses to be installed twice (the second would take the redirect for the real write)', () => {
    const { proc } = fakeProc();
    const { console: con } = fakeConsole();
    guardStdout(proc, { console: con });
    expect(() => guardStdout(proc, { console: con })).toThrow(/already/);
  });

  it('warnings from node (process.emitWarning) go to stderr redacted, in one line', () => {
    const { proc } = fakeProc({ FRAPTO_RELAY_TOKEN: TOKEN });
    const nodeDefault = (): void => void proc.stdout.write('NODE DEFAULT PRINTER');
    proc.on('warning', nodeDefault);
    const { console: con } = fakeConsole();
    guardStdout(proc, { console: con });
    const w = new Error(`careful ${TOKEN}\nsecond line`);
    w.name = 'DeprecationWarning';
    proc.emit('warning', w);
    expect(proc.stdout.chunks).toEqual([]);
    const err = proc.stderr.text();
    expect(err).not.toContain(TOKEN);
    expect(err).not.toContain('NODE DEFAULT');
    expect(err.trim().split('\n')).toHaveLength(1);
    expect(err).toMatch(/^frapto: warning: DeprecationWarning: careful /);
    // a warning that is not an error object
    proc.emit('warning', { name: 5, message: { toString: () => TOKEN } });
    expect(proc.stderr.text()).not.toContain(TOKEN);
  });

  it('text written to stderr is redacted (the token of the environment, token-shaped strings, and a later redactor)', () => {
    const { proc } = fakeProc({ FRAPTO_RELAY_TOKEN: ` ${TOKEN}\n` });
    const { console: con } = fakeConsole();
    const g = guardStdout(proc, { console: con });
    con['log']!(`one ${TOKEN}`);
    proc.stdout.write(`two frl_${'z'.repeat(30)}`);
    con['error']!('three my-other-secret-value');
    g.setRedact((s) => s.replaceAll('my-other-secret-value', '[redacted]'));
    con['error']!('four my-other-secret-value');
    const err = proc.stderr.text();
    expect(err).not.toContain(TOKEN);
    expect(err).not.toContain('frl_zzz');
    expect(err).toContain('three my-other-secret-value'); // not known yet: the default does not guess
    expect(err).toContain('four [redacted]');
  });

  it('control characters in what is written to stderr are neutralised (no escape sequences)', () => {
    const { proc } = fakeProc();
    const { console: con } = fakeConsole();
    guardStdout(proc, { console: con });
    con['log']!('a\u001b[31mred\u001b]0;title\u0007 b\u0000');
    const err = proc.stderr.text();
    expect(err).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(err).toContain('red');
  });

  it('a stdout error is handed to the listener (also one that came before it was set); the stream keeps a listener', () => {
    const { proc } = fakeProc();
    const { console: con } = fakeConsole();
    const g = guardStdout(proc, { console: con });
    expect(proc.stdout.listenerCount('error')).toBe(1); // an unhandled 'error' event would throw
    const early = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    proc.stdout.emit('error', early);
    const seen: unknown[] = [];
    g.onError((e) => void seen.push(e));
    expect(seen).toEqual([early]);
    const later = new Error('later');
    proc.stdout.emit('error', later);
    expect(seen).toEqual([early, later]);
    // a listener that throws does not break the stream's emit
    g.onError(() => {
      throw new Error('bad listener');
    });
    expect(() => proc.stdout.emit('error', new Error('x'))).not.toThrow();
  });

  it('restore puts everything back', () => {
    const { proc, realWrite } = fakeProc();
    const { console: con, calls } = fakeConsole();
    const origLog = con['log'];
    const g = guardStdout(proc, { console: con });
    g.restore();
    expect(proc.stdout.write).toBe(realWrite);
    expect(con['log']).toBe(origLog);
    con['log']!('x');
    expect(calls).toEqual(['REAL log']);
    expect(proc.stdout.listenerCount('error')).toBe(0);
    g.restore(); // idempotent
    expect(() => guardStdout(proc, { console: con })).not.toThrow();
  });
});

// The same, in a real process (the fakes above cannot show what node itself does with console and warnings).
describe('guardStdout in a real process', () => {
  const hygiene = fileURLToPath(new URL('./hygiene.ts', import.meta.url));
  function run(body: string, env: Record<string, string> = {}) {
    const script = `
      import { guardStdout } from ${JSON.stringify(hygiene)};
      const g = guardStdout(process);
      const enc = new TextEncoder();
      ${body}
    `;
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', ...env },
      timeout: 20_000,
    });
  }

  it('only the frames reach the real stdout; console, process.stdout.write and warnings reach stderr', () => {
    const r = run(
      `
      const early = process.stdout.write.bind(process.stdout); // a dependency that bound it after the guard
      console.log('log line'); console.info('info line'); console.debug('debug line'); console.dir({ a: 1 });
      process.stdout.write('direct\\n'); early('bound later\\n');
      process.emitWarning('a warning ${TOKEN}', 'CustomWarning');
      g.frameSink.write(enc.encode('{"jsonrpc":"2.0"}\\n'));
      await new Promise((r) => setTimeout(r, 50));
    `,
      { FRAPTO_RELAY_TOKEN: TOKEN },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('{"jsonrpc":"2.0"}\n');
    for (const w of ['log line', 'info line', 'debug line', 'direct', 'bound later', '{"a":1}'])
      expect(r.stderr, w).toContain(w);
    expect(r.stderr).toContain('CustomWarning');
    expect(r.stderr).not.toContain(TOKEN);
  });

  it('a crash prints nothing on stdout (the stack and the message go to stderr)', () => {
    const r = run(`
      process.on('uncaughtException', (e) => { console.error('crash: ' + e.message); process.exit(1); });
      setTimeout(() => { throw new Error('boom'); }, 5);
      setTimeout(() => {}, 1000);
    `);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('crash: boom');
  });

  it('an uncaught exception without any handler prints on stderr only', () => {
    const r = run(`setTimeout(() => { throw new Error('boom'); }, 5);`);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe('');
  });

  it('pending() says whether standard output still holds bytes the reader has not taken', () => {
    const { proc } = fakeProc();
    const out = proc.stdout as FakeStream & { writableLength: number };
    const g = guardStdout(proc, { console: fakeConsole().console as never });
    out.writableLength = 0;
    expect(g.pending()).toBe(false);
    out.writableLength = 5;
    expect(g.pending()).toBe(true);
    g.restore();
  });
});

describe('the copy of MAX_WARNING_CHARS in hygiene.ts', () => {
  it('has the value of the protocol constant (the file cannot import it: it loads first)', () => {
    const src = readFileSync(fileURLToPath(new URL('./hygiene.ts', import.meta.url)), 'utf8');
    const m = /^const MAX_WARNING_CHARS = ([\d_]+);/m.exec(src);
    expect(m, 'the constant is no longer spelled as a plain number').not.toBeNull();
    expect(Number(m![1]!.replaceAll('_', ''))).toBe(MAX_WARNING_CHARS);
  });

  it('a warning longer than that is cut to it (plus the fixed prefix)', () => {
    const { proc } = fakeProc();
    guardStdout(proc, { console: fakeConsole().console });
    const w = Object.assign(new Error('x'.repeat(5000)), { name: 'W' });
    proc.emit('warning', w);
    const line = proc.stderr.text();
    expect(line.startsWith('frapto: warning: ')).toBe(true);
    expect(line.length).toBeLessThanOrEqual('frapto: warning: '.length + MAX_WARNING_CHARS + 1);
    expect(line).toContain('x'.repeat(100));
  });
});
