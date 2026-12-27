// SPDX-License-Identifier: Apache-2.0
//
// The child-process mark: what a valid mark is, that a shell command sees the one it was given, and that the orphan
// sweep ends the marked processes and nothing else. The sweep tests start REAL processes; nothing waits for a
// wall-clock time (a process is waited for by its exit event).

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildChildEnv } from './env.js';
import { execShell } from './exec.js';
import { CHILD_MARK_VAR, isChildMark, markFromEnv, newChildMark, sweepOrphans } from './marker.js';

const linux = process.platform === 'linux';
const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A node process that idles until killed, with the given extra environment. */
function idler(env: Record<string, string>): ChildProcess {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    env: { PATH: process.env['PATH'] ?? '', ...env },
    stdio: 'ignore',
  });
  children.push(c);
  return c;
}
const exited = (c: ChildProcess): Promise<NodeJS.Signals | null> =>
  new Promise((r) =>
    c.exitCode !== null || c.signalCode !== null ? r(c.signalCode) : c.once('exit', (_, s) => r(s)),
  );
const spawned = (c: ChildProcess): Promise<void> => new Promise((r) => c.once('spawn', () => r()));

describe('the child mark', () => {
  it('isChildMark accepts 16-64 hex digits and nothing else', () => {
    expect(isChildMark('0123456789abcdef')).toBe(true);
    expect(isChildMark('a'.repeat(64))).toBe(true);
    expect(isChildMark(newChildMark())).toBe(true);
    for (const bad of [
      'a'.repeat(15),
      'a'.repeat(65),
      '0123456789ABCDEF',
      '0123456789abcdeg',
      '0123456789abcdef\n',
      '',
      undefined,
      null,
      42,
      ['0123456789abcdef'],
    ]) {
      expect(isChildMark(bad)).toBe(false);
    }
  });

  it('newChildMark is 32 hex digits and differs every time', () => {
    const a = newChildMark();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(newChildMark()).not.toBe(a);
  });

  it('markFromEnv returns the mark only when it passes the check', () => {
    const m = newChildMark();
    expect(markFromEnv({ [CHILD_MARK_VAR]: m })).toBe(m);
    expect(markFromEnv({ [CHILD_MARK_VAR]: 'nope' })).toBeUndefined();
    expect(markFromEnv({})).toBeUndefined();
  });

  it('buildChildEnv never copies FRAPTO_ variables, even when listed in the passthrough', () => {
    const m = newChildMark();
    const env = buildChildEnv(
      { PATH: '/usr/bin', [CHILD_MARK_VAR]: m, FRAPTO_TOKEN: 'secret' },
      { passthrough: [CHILD_MARK_VAR, 'FRAPTO_TOKEN'] },
    );
    expect(Object.keys(env).filter((k) => k.startsWith('FRAPTO_'))).toEqual([]);
  });

  it.skipIf(!linux)(
    'a shell command sees FRAPTO_CHILD_MARK with the mark it was given',
    async () => {
      const m = newChildMark();
      const r = await execShell({
        command: 'printf %s "$FRAPTO_CHILD_MARK"',
        cwd: tmpdir(),
        timeoutMs: 30_000,
        signal: new AbortController().signal,
        env: { PATH: process.env['PATH'] ?? '' },
        maxCaptureBytes: 1000,
        childMark: m,
      });
      expect(r.output).toBe(m);
    },
  );

  it.skipIf(!linux)(
    'a shell command with no mark given sees none, and a bad mark is refused',
    async () => {
      const run = (childMark?: string) =>
        execShell({
          command: 'printf %s "[$FRAPTO_CHILD_MARK]"',
          cwd: tmpdir(),
          timeoutMs: 30_000,
          signal: new AbortController().signal,
          // the caller's own value is not a way to set a mark
          env: { PATH: process.env['PATH'] ?? '', [CHILD_MARK_VAR]: 'deadbeefdeadbeef' },
          maxCaptureBytes: 1000,
          ...(childMark !== undefined ? { childMark } : {}),
        });
      expect((await run()).output).toBe('[]');
      expect((await run('not a mark; rm -rf')).output).toBe('[]');
    },
  );
});

describe.skipIf(!linux)('exec.ts and marker.ts agree on what a mark is', () => {
  it('a shell command sees exactly the strings isChildMark accepts', async () => {
    for (const mark of [
      'a'.repeat(15),
      'a'.repeat(16),
      'f'.repeat(64),
      'a'.repeat(65),
      'ABCDEF0123456789',
    ]) {
      const r = await execShell({
        command: 'printf %s "$FRAPTO_CHILD_MARK"',
        cwd: tmpdir(),
        timeoutMs: 30_000,
        signal: new AbortController().signal,
        env: { PATH: process.env['PATH'] ?? '' },
        maxCaptureBytes: 1000,
        childMark: mark,
      });
      expect(r.output, mark).toBe(isChildMark(mark) ? mark : '');
    }
  });
});

describe.skipIf(!linux)('sweepOrphans', () => {
  it('ends marked processes and nothing else', async () => {
    const mark = newChildMark();
    const marked = idler({ [CHILD_MARK_VAR]: mark });
    const bystander = idler({});
    await Promise.all([spawned(marked), spawned(bystander)]);
    const dead = exited(marked);
    const r = sweepOrphans(mark);
    expect(r.skipped).toBeUndefined();
    expect(r.killed).toContain(marked.pid);
    expect(r.killed).not.toContain(bystander.pid);
    expect(await dead).toBe('SIGKILL');
    expect(bystander.exitCode).toBeNull();
    expect(bystander.signalCode).toBeNull();
  });

  it('ignores a process with another mark', async () => {
    const other = idler({ [CHILD_MARK_VAR]: newChildMark() });
    await spawned(other);
    const r = sweepOrphans(newChildMark());
    expect(r.killed).not.toContain(other.pid);
    expect(other.signalCode).toBeNull();
    expect(other.exitCode).toBeNull();
  });

  it('matches the mark exactly: a longer or prefixed value is another mark', () => {
    const dir = mkdtempSync(join(tmpdir(), 'frapto-t2-'));
    dirs.push(dir);
    const mark = 'a'.repeat(32);
    const put = (pid: number, entry: string): void => {
      mkdirSync(join(dir, String(pid)));
      writeFileSync(join(dir, String(pid), 'environ'), entry);
    };
    put(11, `PATH=/bin\0${CHILD_MARK_VAR}=${mark}\0HOME=/x\0`); // match
    put(12, `${CHILD_MARK_VAR}=${mark}b\0`); // longer
    put(13, `X${CHILD_MARK_VAR}=${mark}\0`); // other variable name
    put(14, `${CHILD_MARK_VAR}=${'b'.repeat(32)}\0${CHILD_MARK_VAR}x=${mark}\0`); // other
    put(15, `${CHILD_MARK_VAR}=${mark}`); // last entry without a final NUL: still a match
    mkdirSync(join(dir, 'self')); // not a pid
    const killed: number[] = [];
    const r = sweepOrphans(mark, { procDir: dir, kill: (p) => void killed.push(p), selfPid: 1 });
    expect(r.killed.sort()).toEqual([11, 15]);
    expect(killed.sort()).toEqual([11, 15]);
  });

  it('never kills its own pid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'frapto-t2-'));
    dirs.push(dir);
    const mark = newChildMark();
    for (const pid of [21, 22]) {
      mkdirSync(join(dir, String(pid)));
      writeFileSync(join(dir, String(pid), 'environ'), `${CHILD_MARK_VAR}=${mark}\0`);
    }
    const killed: number[] = [];
    const r = sweepOrphans(mark, { procDir: dir, kill: (p) => void killed.push(p), selfPid: 21 });
    expect(killed).toEqual([22]);
    expect(r.killed).toEqual([22]);
  });

  it('refuses a mark that is not a valid mark and touches nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'frapto-t2-'));
    dirs.push(dir);
    mkdirSync(join(dir, '31'));
    writeFileSync(join(dir, '31', 'environ'), `${CHILD_MARK_VAR}=\0`);
    const killed: number[] = [];
    const r = sweepOrphans('', { procDir: dir, kill: (p) => void killed.push(p) });
    expect(killed).toEqual([]);
    expect(r.killed).toEqual([]);
  });

  it('skips what it cannot read and carries on', () => {
    const dir = mkdtempSync(join(tmpdir(), 'frapto-t2-'));
    dirs.push(dir);
    const mark = newChildMark();
    mkdirSync(join(dir, '41')); // no environ file: gone meanwhile or not ours
    mkdirSync(join(dir, '42'));
    writeFileSync(join(dir, '42', 'environ'), `${CHILD_MARK_VAR}=${mark}\0`);
    const killed: number[] = [];
    const r = sweepOrphans(mark, {
      procDir: dir,
      kill: (p) => {
        killed.push(p);
        throw new Error('ESRCH');
      },
      selfPid: 1,
    });
    expect(killed).toEqual([42]);
    expect(r.killed).toEqual([]); // a kill that failed is not counted
  });

  it('reports unsupported where /proc is missing', () => {
    const r = sweepOrphans(newChildMark(), { procDir: join(tmpdir(), 'frapto-t2-no-such-proc') });
    expect(r).toEqual({ killed: [], skipped: 'unsupported' });
  });
});
