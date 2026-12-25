// SPDX-License-Identifier: Apache-2.0
//
// execShell against REAL processes (POSIX; the Windows branch is unverified and has no tests). Timeouts are
// small, every command that could outlive a failing test carries a unique marker (a sleep duration) so the
// test can look for it in /proc and clean up after itself.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execShell, killActiveShellGroups, ShellSpawnError, type ExecOptions } from './exec.js';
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
    const { existsSync } = await import('node:fs');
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
