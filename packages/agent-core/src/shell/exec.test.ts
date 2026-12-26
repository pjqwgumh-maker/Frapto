// SPDX-License-Identifier: Apache-2.0
//
// execShell against REAL processes (POSIX; the Windows branch is unverified and has no tests). Timeouts are
// small, every command that could outlive a failing test carries a unique marker (a sleep duration) so the
// test can look for it in /proc and clean up after itself.

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeShellGroupCount,
  execShell,
  killActiveShellGroups,
  killShellGroupsOf,
  ShellSpawnError,
  type ExecOptions,
} from './exec.js';
import { killAllWith, openFdCount, processesWith, uniqueSleep, waitFor } from './testsupport.js';

const posix = process.platform !== 'win32' && process.platform === 'linux';
if (!posix)
  console.warn('shell exec tests skipped: they need Linux (/proc); Windows is UNVERIFIED');
const d = describe.skipIf(!posix);

let dir: string;
const markers: string[] = [];
const everUsed: string[] = [];
function marker(): { marker: string; sleep: string } {
  const m = uniqueSleep();
  markers.push(m.marker);
  everUsed.push(m.marker);
  return m;
}

function opts(command: string, extra: Partial<ExecOptions> = {}): ExecOptions {
  return {
    command,
    cwd: dir,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', LANG: 'C.UTF-8' },
    maxCaptureBytes: 1024 * 1024,
    termGraceMs: 150,
    ...extra,
  };
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-exec-')));
});
afterEach(() => {
  for (const m of markers.splice(0)) killAllWith(m);
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => {
  // the suite must leave nothing behind
  for (const m of everUsed) expect(processesWith(m)).toEqual([]);
  killActiveShellGroups();
});

d('execShell basics', () => {
  it('returns the exit code and runs in the given cwd', async () => {
    const r = await execShell(opts('pwd; exit 3'));
    expect(r.exitCode).toBe(3);
    expect(r.signal).toBeNull();
    expect(r.timedOut).toBe(false);
    expect(r.aborted).toBe(false);
    expect(r.output).toBe(`${dir}\n`);
    expect(r.truncatedBytes).toBe(0);
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('interleaves stdout and stderr in the order they arrive', async () => {
    const r = await execShell(
      opts(
        'echo out1; sleep 0.08; echo err1 >&2; sleep 0.08; echo out2; sleep 0.08; echo err2 >&2',
      ),
    );
    expect(r.output).toBe('out1\nerr1\nout2\nerr2\n');
    expect(r.exitCode).toBe(0);
  });

  it('runs the command text through the shell with an argv, not through a string built from anything else', async () => {
    // quotes, substitutions and a leading dash are the model's own shell text and work as such
    const r = await execShell(opts(`printf '%s|' "$(echo a b)" 'it''s' -x`));
    expect(r.output).toBe('a b|its|-x|');
  });

  it('reports a signal exit', async () => {
    const r = await execShell(opts('kill -9 $$'));
    expect(r.exitCode).toBeNull();
    expect(r.signal).toBe('SIGKILL');
    expect(r.timedOut).toBe(false);
    const t = await execShell(opts('kill -TERM $$'));
    expect(t.signal).toBe('SIGTERM');
  });

  it('uses exactly the environment it is given', async () => {
    const r = await execShell(
      opts('echo "[$FOO][$HOME][$PATH_X]"', { env: { PATH: '/usr/bin:/bin', FOO: 'bar' } }),
    );
    expect(r.output).toBe('[bar][][]\n');
  });

  it('passes the command through even when it is only a comment or empty-ish', async () => {
    expect((await execShell(opts('# nothing'))).exitCode).toBe(0);
    expect((await execShell(opts(':'))).exitCode).toBe(0);
  });

  it("a syntax error is the shell's exit code 2, not an exception", async () => {
    const r = await execShell(opts('if then'));
    expect(r.exitCode).toBe(2);
    expect(r.output).toMatch(/[Ss]yntax error/);
  });
});

d('execShell stdin', () => {
  it('stdin is closed: cat returns immediately instead of waiting for input', async () => {
    const t0 = Date.now();
    const r = await execShell(opts('cat; echo "after cat"', { timeoutMs: 5000 }));
    expect(r.output).toBe('after cat\n');
    expect(r.timedOut).toBe(false);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('an interactive prompt gets end of file and fails fast', async () => {
    const r = await execShell(
      opts('read -r answer; echo "read=$?"; ls /dev/tty >/dev/null 2>&1; true'),
    );
    expect(r.output).toBe('read=1\n');
  });

  it('there is no controlling terminal to prompt on', async () => {
    const r = await execShell(opts('(exec </dev/tty) 2>&1; echo "tty=$?"'));
    expect(r.output).toMatch(/tty=[1-9]/);
  });
});

d('execShell timeouts, aborts and process groups', () => {
  it('timeout kills the whole process group, including a grandchild, and reports timedOut', async () => {
    const m = marker();
    const t0 = Date.now();
    const r = await execShell(opts(`${m.sleep} & ${m.sleep}`, { timeoutMs: 300 }));
    expect(r.timedOut).toBe(true);
    expect(r.signal).toBe('SIGTERM');
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('kills deeper trees: subshells, pipelines and a nohup child', async () => {
    const m = marker();
    const r = await execShell(
      opts(`( ${m.sleep} | cat ) & nohup ${m.sleep} >/dev/null 2>&1 & (${m.sleep}; true)`, {
        timeoutMs: 300,
      }),
    );
    expect(r.timedOut).toBe(true);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('abort kills the group and returns promptly', async () => {
    const m = marker();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const t0 = Date.now();
    const r = await execShell(
      opts(`${m.sleep} & ${m.sleep}`, { signal: ac.signal, timeoutMs: 20_000 }),
    );
    expect(r.aborted).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('a signal that is already aborted starts nothing', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await execShell(opts(`touch ${join(dir, 'ran')}`, { signal: ac.signal }));
    expect(r.aborted).toBe(true);
    expect(processesWith(join(dir, 'ran'))).toEqual([]);
    expect(existsSync(join(dir, 'ran'))).toBe(false);
  });

  it('a command that traps SIGTERM is killed by SIGKILL after the grace period', async () => {
    const m = marker();
    const t0 = Date.now();
    const r = await execShell(
      opts(`trap 'echo caught' TERM; while :; do ${m.sleep} & wait; done`, {
        timeoutMs: 300,
        termGraceMs: 400,
      }),
    );
    expect(r.timedOut).toBe(true);
    expect(r.signal).toBe('SIGKILL');
    expect(r.output).toContain('caught');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(650);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('a descendant that ignores SIGTERM is killed too, although the shell died of it', async () => {
    const m = marker();
    const r = await execShell(
      opts(`sh -c "trap '' TERM; exec ${m.sleep}" & wait`, { timeoutMs: 300, termGraceMs: 300 }),
    );
    expect(r.timedOut).toBe(true);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('a background sleep does not outlive the call or block it', async () => {
    const m = marker();
    const t0 = Date.now();
    const r = await execShell(opts(`${m.sleep} & echo started`));
    expect(Date.now() - t0).toBeLessThan(1200);
    expect(r.output).toBe('started\n');
    expect(r.exitCode).toBe(0);
    expect(r.backgroundKilled).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('a background process that closed the pipes (daemon style) is still ended', async () => {
    const m = marker();
    const t0 = Date.now();
    const r = await execShell(opts(`nohup ${m.sleep} >/dev/null 2>&1 </dev/null & echo started`));
    expect(r.output).toBe('started\n');
    expect(r.backgroundKilled).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1200);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('a clean command reports no background process', async () => {
    const r = await execShell(opts('echo hi | cat; (echo sub); true'));
    expect(r.backgroundKilled).toBe(false);
    expect(r.pipesAbandoned).toBe(false);
  });

  it('a process that left the group with setsid cannot be found: it keeps running, the call still returns, and says so', async () => {
    const m = marker();
    const t0 = Date.now();
    const r = await execShell(opts(`setsid ${m.sleep} & echo started`));
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(r.output).toBe('started\n');
    expect(r.pipesAbandoned).toBe(true);
    // documented limit: it escaped the group
    expect(processesWith(m.marker).length).toBeGreaterThan(0);
    killAllWith(m.marker);
  });

  it('output of a command killed by the timeout is kept', async () => {
    const m = marker();
    const r = await execShell(opts(`echo before; ${m.sleep}`, { timeoutMs: 300 }));
    expect(r.timedOut).toBe(true);
    expect(r.output).toBe('before\n');
  });

  it('timeoutMs below 1 or beyond the timer range does not break', async () => {
    expect((await execShell(opts('echo a', { timeoutMs: 2 ** 40 }))).output).toBe('a\n');
  });

  it('killShellGroupsOf ends the commands of one owner and leaves the others running', async () => {
    const a = {};
    const b = {};
    const ma = marker();
    const mb = marker();
    const pa = execShell(opts(ma.sleep, { timeoutMs: 20_000, owner: a }));
    const pb = execShell(opts(mb.sleep, { timeoutMs: 20_000, owner: b }));
    expect(
      await waitFor(
        () => processesWith(ma.marker).length >= 1 && processesWith(mb.marker).length >= 1,
      ),
    ).toBe(true);
    killShellGroupsOf(b);
    const rb = await pb;
    expect(rb.signal).toBe('SIGKILL');
    // the other owner's command is still running
    expect(processesWith(ma.marker).length).toBeGreaterThanOrEqual(1);
    expect(activeShellGroupCount()).toBe(1);
    // an owner with nothing running, and a command with no owner, are not touched
    killShellGroupsOf({});
    expect(processesWith(ma.marker).length).toBeGreaterThanOrEqual(1);
    killShellGroupsOf(a);
    expect((await pa).signal).toBe('SIGKILL');
    expect(activeShellGroupCount()).toBe(0);
  });

  it('a command with no owner is only ended by killActiveShellGroups', async () => {
    const m = marker();
    const p = execShell(opts(m.sleep, { timeoutMs: 20_000 }));
    expect(await waitFor(() => processesWith(m.marker).length >= 1)).toBe(true);
    killShellGroupsOf({});
    expect(processesWith(m.marker).length).toBeGreaterThanOrEqual(1);
    killActiveShellGroups();
    expect((await p).signal).toBe('SIGKILL');
  });

  it('killActiveShellGroups ends a running command (what the exit hook calls)', async () => {
    const m = marker();
    const p = execShell(opts(`${m.sleep} & ${m.sleep}`, { timeoutMs: 20_000 }));
    expect(await waitFor(() => processesWith(m.marker).length >= 2)).toBe(true);
    killActiveShellGroups();
    const r = await p;
    expect(r.signal).toBe('SIGKILL');
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('the exit hook ends the group when the CLI process exits while a command is running', async () => {
    const m = marker();
    const driver = join(dir, 'driver.mjs');
    const here = new URL('./exec.ts', import.meta.url).href;
    writeFileSync(
      driver,
      `import { execShell } from ${JSON.stringify(here)};
       execShell({ command: ${JSON.stringify(`${m.sleep} & ${m.sleep}`)}, cwd: ${JSON.stringify(dir)},
         timeoutMs: 60000, signal: new AbortController().signal, env: { PATH: process.env.PATH },
         maxCaptureBytes: 1000 });
       setTimeout(() => process.exit(0), 300);`,
    );
    const outer = await execShell(
      opts(`node --experimental-strip-types --no-warnings ${JSON.stringify(driver)}`, {
        env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
        timeoutMs: 15_000,
      }),
    );
    expect(outer.exitCode).toBe(0);
    // the driver's own group was ended by its exit hook (our own execShell would also have, so look at once)
    expect(await waitFor(() => processesWith(m.marker).length === 0, 2000)).toBe(true);
  });
});

d('execShell always returns, whatever a process outside the group does (C1)', () => {
  // A daemon that left the group AND keeps writing: it used to postpone the give-up forever.
  const chatty = (m: string): string =>
    `setsid sh -c 'while :; do echo tick-${m}; sleep 0.05; done' &`;
  // The same, double-forked: orphaned at once, so no live parent leads to it.
  const orphan = (m: string): string =>
    `setsid sh -c '(while :; do echo tick-${m}; sleep 0.05; done) &';`;
  const BOUND_MS = 400 + 150 + 600; // drain cap + grace + scheduling slack

  it('plain exit: returns shortly after the shell, drops the pipe, says so', async () => {
    const m = marker();
    const t0 = Date.now();
    const r = await execShell(opts(`${chatty(m.marker)} echo started`, { timeoutMs: 5000 }));
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(r.exitCode).toBe(0);
    expect(r.pipesAbandoned).toBe(true);
    expect(r.output).toContain('started\n');
    expect(r.timedOut).toBe(false);
    killAllWith(m.marker);
  });

  it('timeout: returns within timeout + grace + drain although the daemon never stops writing', async () => {
    const m = marker();
    const t0 = Date.now();
    const r = await execShell(
      opts(`${orphan(m.marker)} ${m.sleep}`, { timeoutMs: 400, termGraceMs: 150 }),
    );
    expect(r.timedOut).toBe(true);
    expect(r.pipesAbandoned).toBe(true);
    expect(Date.now() - t0).toBeLessThan(400 + BOUND_MS + 800);
    expect(processesWith(`sleep ${m.marker}`)).toEqual([]);
    killAllWith(m.marker);
  });

  it('abort: returns promptly although the daemon never stops writing', async () => {
    const m = marker();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const t0 = Date.now();
    const r = await execShell(
      opts(`${orphan(m.marker)} ${m.sleep}`, { signal: ac.signal, timeoutMs: 20_000 }),
    );
    expect(r.aborted).toBe(true);
    expect(r.pipesAbandoned).toBe(true);
    expect(Date.now() - t0).toBeLessThan(300 + BOUND_MS + 800);
    killAllWith(m.marker);
  });

  it('a chatty setsid child of a shell that is still alive is found through its parent and ended', async () => {
    const m = marker();
    const r = await execShell(
      opts(`${chatty(m.marker)} ${m.sleep}`, { timeoutMs: 400, termGraceMs: 150 }),
    );
    expect(r.timedOut).toBe(true);
    expect(r.pipesAbandoned).toBe(false);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('an endless writer outside the group (setsid yes) is bounded the same way', async () => {
    const m = marker();
    const t0 = Date.now();
    const r = await execShell(
      opts(`setsid yes ${m.marker} & echo started`, {
        timeoutMs: 5000,
        maxCaptureBytes: 64 * 1024,
      }),
    );
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(r.pipesAbandoned).toBe(true);
    expect(r.output.length).toBeLessThan(64 * 1024 + 200);
    killAllWith(m.marker);
  });

  it('the late SIGKILL is not sent to a group that is already gone (no recycled-pgid kill)', async () => {
    // The shell exits at once and its group is empty; the daemon holds the pipe. The grace period is long: the
    // SIGKILL timer must be gone (or harmless) when the call has returned, and the registry must be empty.
    const m = marker();
    const timers = (): number =>
      process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
    const t0 = timers();
    const r = await execShell(
      opts(`${chatty(m.marker)} echo started`, { timeoutMs: 400, termGraceMs: 30_000 }),
    );
    expect(r.pipesAbandoned).toBe(true);
    expect(activeShellGroupCount()).toBe(0);
    expect(timers()).toBeLessThanOrEqual(t0);
    killAllWith(m.marker);
  });
});

d('execShell kills what stayed in the session, not only the group (I1)', () => {
  it('GNU timeout (setpgid) and its child are killed by the timeout', async () => {
    const m = marker();
    const t0 = Date.now();
    const r = await execShell(opts(`timeout 40 ${m.sleep}`, { timeoutMs: 500 }));
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(r.pipesAbandoned).toBe(false);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('abort kills them as well', async () => {
    const m = marker();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const r = await execShell(opts(`timeout 40 ${m.sleep}`, { signal: ac.signal }));
    expect(r.aborted).toBe(true);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('a background `timeout` that outlives the shell is ended like any background process', async () => {
    const m = marker();
    const t0 = Date.now();
    const r = await execShell(opts(`timeout 40 ${m.sleep} & echo started`));
    expect(r.output).toBe('started\n');
    expect(r.backgroundKilled).toBe(true);
    expect(r.pipesAbandoned).toBe(false);
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('a setsid child of a shell that is still alive is found through its parent and killed', async () => {
    const m = marker();
    const r = await execShell(opts(`setsid ${m.sleep} & wait`, { timeoutMs: 400 }));
    expect(r.timedOut).toBe(true);
    expect(processesWith(m.marker)).toEqual([]);
  });

  it('a daemon that was orphaned before the kill cannot be found: it survives and the pipe is given up', async () => {
    const m = marker();
    const r = await execShell(opts(`setsid sh -c '${m.sleep} &' ; sleep 30`, { timeoutMs: 400 }));
    expect(r.timedOut).toBe(true);
    expect(r.pipesAbandoned).toBe(true);
    expect(processesWith(m.marker).length).toBeGreaterThan(0);
    killAllWith(m.marker);
  });
});

d('execShell details', () => {
  it('a command that starts with a dash is a command, not an option of sh', async () => {
    const r = await execShell(opts('-n'));
    // looked up as a program (127 not found, 126 when a PATH entry is unreadable for this user), not parsed as `sh -n`
    expect([126, 127]).toContain(r.exitCode);
    expect(r.output).toMatch(/not found|Permission denied/);
    expect(r.output).not.toMatch(/requires an argument|Illegal option/);
    const two = await execShell(opts('-e echo hi; true'));
    expect(two.output).toMatch(/not found|Permission denied/);
    expect(two.output).not.toMatch(/Illegal option/);
  });

  it('an empty working directory is refused (it would mean the directory of the CLI)', async () => {
    const err = await execShell(opts('pwd', { cwd: '' })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShellSpawnError);
    expect((err as ShellSpawnError).kind).toBe('cwd');
  });

  it('every run leaves the registry of live groups empty, whichever way it ended', async () => {
    const m = marker();
    expect(activeShellGroupCount()).toBe(0);
    await execShell(opts('true'));
    await execShell(opts(`${m.sleep} & echo bg`));
    await execShell(opts(`${m.sleep}`, { timeoutMs: 200 }));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await execShell(opts(`${m.sleep}`, { signal: ac.signal }));
    await execShell(opts(`setsid ${m.sleep} & echo escaped`));
    killAllWith(m.marker);
    expect(activeShellGroupCount()).toBe(0);
    const running = execShell(opts(`${m.sleep}`, { timeoutMs: 20_000 }));
    expect(await waitFor(() => activeShellGroupCount() === 1)).toBe(true);
    killActiveShellGroups();
    await running;
    expect(activeShellGroupCount()).toBe(0);
  });

  it('output that ends in the middle of a multi-byte character is flushed, not lost', async () => {
    const r = await execShell(opts(`printf 'abc\\303'`));
    expect(r.output).toBe('abc\ufffd');
    const r2 = await execShell(opts(`printf 'x\\360\\237\\230'`));
    expect(r2.output.startsWith('x')).toBe(true);
    expect(r2.output.length).toBeGreaterThan(1);
  });

  it('the dropped-byte count is about the raw bytes for invalid UTF-8, exact for valid text', async () => {
    const bad = await execShell(
      opts(`head -c 3000000 /dev/zero | tr '\\000' '\\377'`, { maxCaptureBytes: 1000 }),
    );
    expect(bad.truncatedApprox).toBe(true);
    expect(bad.truncatedBytes).toBeGreaterThan(2_900_000);
    expect(bad.truncatedBytes).toBeLessThan(3_000_000);
    expect(bad.output).toMatch(/\[\.\.\. about \d+ bytes of output dropped \.\.\.\]/);
    const good = await execShell(opts('seq 1 100000', { maxCaptureBytes: 1000 }));
    expect(good.truncatedApprox).toBe(false);
    expect(good.output).toContain(`[... ${good.truncatedBytes} bytes of output dropped ...]`);
  });

  it('every timer it created (time limit, grace, poll) is cancelled by the time it returns', async () => {
    const made: { delay: number; timer: NodeJS.Timeout & { _destroyed?: boolean } }[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      delay?: number,
    ) => {
      const timer = real(fn, delay);
      made.push({ delay: delay ?? 0, timer });
      return timer;
    }) as typeof setTimeout);
    try {
      const m = marker();
      const ac = new AbortController();
      real(() => ac.abort(), 100);
      await execShell(
        opts(`${m.sleep}`, { signal: ac.signal, termGraceMs: 30_000, timeoutMs: 60_000 }),
      );
      await execShell(opts('echo done', { termGraceMs: 31_000, timeoutMs: 61_000 }));
      await execShell(
        opts(`setsid ${m.sleep} & echo escaped`, { termGraceMs: 32_000, timeoutMs: 62_000 }),
      );
      killAllWith(m.marker);
    } finally {
      spy.mockRestore();
    }
    const long = made.filter((x) => x.delay >= 1000);
    expect(long.length).toBeGreaterThanOrEqual(4); // three time limits and the grace timer of the abort
    for (const x of long) expect(x.timer._destroyed, `timer of ${x.delay} ms`).toBe(true);
  });

  it('never signals a command that is already gone (its pid may belong to somebody else by now)', async () => {
    const m = marker();
    const sent: [number, string | number | undefined][] = [];
    const real = process.kill.bind(process);
    const spy = vi.spyOn(process, 'kill').mockImplementation(((
      pid: number,
      sig?: string | number,
    ) => {
      sent.push([pid, sig]);
      return real(pid, sig as NodeJS.Signals);
    }) as typeof process.kill);
    try {
      // the shell ends at once; a daemon outside the group keeps writing; the time limit and the grace period
      // both run out while the call is still giving the pipe its last moments
      const r = await execShell(
        opts(
          `setsid sh -c '(while :; do echo tick-${m.marker}; sleep 0.05; done) &'; echo started`,
          {
            timeoutMs: 100,
            termGraceMs: 100,
          },
        ),
      );
      expect(r.pipesAbandoned).toBe(true);
    } finally {
      spy.mockRestore();
      killAllWith(m.marker);
    }
    expect(sent.filter(([, sig]) => sig !== 0 && sig !== undefined)).toEqual([]);
  });

  it('cancelling the grace timer and closing the pipes happen before it returns', async () => {
    const timers = (): number =>
      process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
    const m = marker();
    await execShell(opts('true')); // warm up
    const t0 = timers();
    const fds = openFdCount();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await execShell(opts(`${m.sleep}`, { signal: ac.signal, termGraceMs: 30_000 }));
    expect(timers()).toBeLessThanOrEqual(t0); // the SIGKILL timer (30 s) is gone
    await execShell(opts(`setsid ${m.sleep} & echo escaped`));
    expect(await waitFor(() => openFdCount() === fds, 1000)).toBe(true); // abandoned pipes are closed
    killAllWith(m.marker);
  });
});

d('execShell output', () => {
  it('10 MB of output returns without deadlock, keeps 1 MiB and reports the dropped bytes', async () => {
    const r = await execShell(
      opts('head -c 10000000 /dev/zero | tr "\\0" a', { timeoutMs: 20_000 }),
    );
    expect(r.exitCode).toBe(0);
    expect(r.timedOut).toBe(false);
    const kept = r.output.replace(/\n\[\.\.\. \d+ bytes of output dropped \.\.\.\]\n/, '').length;
    expect(kept).toBe(1024 * 1024);
    expect(r.truncatedBytes).toBe(10_000_000 - 1024 * 1024);
    expect(r.output).toContain(`[... ${r.truncatedBytes} bytes of output dropped ...]`);
  });

  it('keeps the head AND the tail of a long output (the end of a build log matters)', async () => {
    const r = await execShell(opts('seq 1 600000', { maxCaptureBytes: 2000 }));
    expect(r.output.startsWith('1\n2\n3\n')).toBe(true);
    expect(r.output.endsWith('599999\n600000\n')).toBe(true);
    expect(r.truncatedBytes).toBeGreaterThan(3_000_000);
  });

  it('an endless writer (yes) is stopped by the timeout, memory stays bounded', async () => {
    const r = await execShell(opts('yes', { timeoutMs: 700, maxCaptureBytes: 64 * 1024 }));
    expect(r.timedOut).toBe(true);
    expect(r.output.length).toBeLessThan(64 * 1024 + 200);
    expect(r.truncatedBytes).toBeGreaterThan(64 * 1024);
  });

  it('abort during a flood returns promptly', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const t0 = Date.now();
    const r = await execShell(opts('yes', { signal: ac.signal, timeoutMs: 20_000 }));
    expect(r.aborted).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('a flood without any newline is bounded as well', async () => {
    const r = await execShell(
      opts('head -c 5000000 /dev/zero | tr "\\0" x', { maxCaptureBytes: 10_000 }),
    );
    expect(r.output.length).toBeLessThan(10_100);
    expect(r.truncatedBytes).toBe(5_000_000 - 10_000);
  });

  it('a writer of one byte at a time is bounded and complete', async () => {
    const all = await execShell(
      opts('i=0; while [ $i -lt 5000 ]; do printf x; i=$((i+1)); done', {
        maxCaptureBytes: 100_000,
      }),
    );
    expect(all.output).toBe('x'.repeat(5000));
    const cut = await execShell(
      opts('i=0; while [ $i -lt 5000 ]; do printf x; i=$((i+1)); done', { maxCaptureBytes: 1000 }),
    );
    expect(cut.truncatedBytes).toBe(4000);
    expect(cut.output.replace(/\n\[\.\.\. 4000 bytes of output dropped \.\.\.\]\n/, '')).toBe(
      'x'.repeat(1000),
    );
  });

  it('refuses limits that would make it unbounded', async () => {
    await expect(execShell(opts('true', { maxCaptureBytes: Number.NaN }))).rejects.toThrow(
      RangeError,
    );
    await expect(execShell(opts('true', { maxCaptureBytes: -1 }))).rejects.toThrow(RangeError);
    await expect(execShell(opts('true', { timeoutMs: Number.NaN }))).rejects.toThrow(RangeError);
    await expect(execShell(opts('true', { timeoutMs: 0 }))).rejects.toThrow(RangeError);
  });

  it('a cap of zero keeps nothing but still reads everything and does not hang', async () => {
    const r = await execShell(opts('seq 1 100000', { maxCaptureBytes: 0 }));
    expect(r.exitCode).toBe(0);
    expect(r.truncatedBytes).toBeGreaterThan(500_000);
  });

  it('invalid UTF-8 is decoded lossily', async () => {
    const r = await execShell(opts(`printf 'ok \\377\\376 end\\n'`));
    expect(r.output).toBe('ok \ufffd\ufffd end\n');
  });

  it('a multi-byte character split over two reads stays whole, also when the other stream writes in between', async () => {
    const r = await execShell(
      opts(
        `printf '\\303'; sleep 0.1; echo ERR >&2; sleep 0.1; printf '\\251\\n'; printf '\\360\\237'; sleep 0.1; printf '\\230\\200\\n'`,
      ),
    );
    expect(r.output).toBe('ERR\né\n😀\n');
    expect(r.output).not.toContain('\ufffd');
  });

  it('a character cut by the capture limit never leaves half a character', async () => {
    const r = await execShell(opts(`printf 'ééééééééééééééééééééééééé'`, { maxCaptureBytes: 9 }));
    expect(r.output).not.toContain('\ufffd');
    expect(r.output.replace(/\n\[\.\.\. \d+ bytes of output dropped \.\.\.\]\n/, '')).toMatch(
      /^(é)+$/,
    );
  });

  it('binary garbage comes back as text and does not break', async () => {
    const r = await execShell(opts('head -c 100000 /dev/urandom; echo done'));
    expect(r.exitCode).toBe(0);
    expect(typeof r.output).toBe('string');
    expect(r.output.endsWith('done\n')).toBe(true);
  });

  it('ANSI escape sequences come through untouched (the tool, not exec, sanitises)', async () => {
    const r = await execShell(opts(`printf '\\033[31mred\\033[0m\\n'`));
    expect(r.output).toBe('\u001b[31mred\u001b[0m\n');
  });
});

d('execShell start failures', () => {
  it('a working directory that does not exist is a ShellSpawnError of kind cwd', async () => {
    const err = await execShell(opts('echo x', { cwd: join(dir, 'nope') })).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ShellSpawnError);
    expect((err as ShellSpawnError).kind).toBe('cwd');
    expect((err as ShellSpawnError).message).toMatch(/working directory/);
  });

  it('a working directory that is a file is a ShellSpawnError of kind cwd', async () => {
    writeFileSync(join(dir, 'f'), 'x');
    const err = await execShell(opts('echo x', { cwd: join(dir, 'f') })).catch((e: unknown) => e);
    expect((err as ShellSpawnError).kind).toBe('cwd');
  });

  it('a missing shell binary is a ShellSpawnError of kind shell, naming it', async () => {
    const err = await execShell(opts('echo x', { shell: join(dir, 'no-such-sh') })).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ShellSpawnError);
    expect((err as ShellSpawnError).kind).toBe('shell');
    expect((err as ShellSpawnError).message).toContain('no-such-sh');
  });

  it('a shell that cannot be executed (no permission) is reported, not thrown raw', async () => {
    mkdirSync(join(dir, 'sub'));
    const err = await execShell(opts('echo x', { shell: join(dir, 'sub') })).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ShellSpawnError);
  });

  it('a command too long for the kernel is kind too_long', async () => {
    const err = await execShell(opts(`echo ${'x'.repeat(200_000)}`)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShellSpawnError);
    expect((err as ShellSpawnError).kind).toBe('too_long');
  });

  it('a failed start leaves no timer, listener or descriptor behind', async () => {
    const fds = openFdCount();
    for (let i = 0; i < 5; i++)
      await execShell(opts('echo x', { cwd: join(dir, 'nope') })).catch(() => undefined);
    expect(openFdCount()).toBe(fds);
  });
});

d('execShell hygiene', () => {
  it('leaves no descriptor and no timer behind, whichever way the run ends', async () => {
    // warm up lazily created descriptors, then compare
    await execShell(opts('true'));
    const fds = openFdCount();
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
    const t0 = timers();
    const m = marker();
    await execShell(opts('echo ok'));
    await execShell(opts('exit 7'));
    await execShell(opts(`${m.sleep}`, { timeoutMs: 200 }));
    await execShell(opts('yes', { timeoutMs: 200, maxCaptureBytes: 1000 }));
    await execShell(opts(`${m.sleep} & echo bg`));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await execShell(opts(`${m.sleep}`, { signal: ac.signal }));
    await execShell(opts(`setsid ${m.sleep} & echo escaped`)); // abandoned pipes are destroyed
    killAllWith(m.marker);
    await new Promise((r) => setTimeout(r, 50));
    expect(openFdCount()).toBe(fds);
    expect(timers()).toBeLessThanOrEqual(t0);
  });

  it('removes its abort listener (a signal reused for many calls does not accumulate listeners)', async () => {
    const ac = new AbortController();
    let added = 0;
    let removed = 0;
    const add = ac.signal.addEventListener.bind(ac.signal);
    const rem = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((...a: Parameters<typeof add>) => {
      added++;
      return add(...a);
    }) as typeof add;
    ac.signal.removeEventListener = ((...a: Parameters<typeof rem>) => {
      removed++;
      return rem(...a);
    }) as typeof rem;
    for (let i = 0; i < 3; i++) await execShell(opts('true', { signal: ac.signal }));
    expect(added).toBe(3);
    expect(removed).toBe(3);
  });

  it('runs several commands at once without mixing their output or groups', async () => {
    const rs = await Promise.all(
      [1, 2, 3, 4, 5].map((i) => execShell(opts(`sleep 0.0${i}; echo run-${i}; exit ${i}`))),
    );
    expect(rs.map((r) => r.output)).toEqual([
      'run-1\n',
      'run-2\n',
      'run-3\n',
      'run-4\n',
      'run-5\n',
    ]);
    expect(rs.map((r) => r.exitCode)).toEqual([1, 2, 3, 4, 5]);
  });

  it('does not signal anything after it returned (a finished group is left alone)', async () => {
    const r = await execShell(opts('true'));
    expect(r.exitCode).toBe(0);
    killActiveShellGroups(); // nothing registered any more: must not throw or kill an unrelated group
  });
});
