// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Proves a directory is ours: only marked directories are ever reaped. */
const MARKER = '.frapto-e2e-owner';
const MAX_AGE_MS = 60 * 60 * 1000;

/** `mkdtemp` under the OS temp dir, marked with the pid of the process that made it. */
export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(dir, MARKER), String(process.pid));
  return dir;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * A test run that was SIGKILLed (a stuck worker, a CI cancel) cannot clean up
 * after itself. At the start of the next run, remove marked directories that
 * are older than an hour and whose owner is gone, after stopping any relay
 * still running out of them. Returns what it removed.
 */
export function reapStaleTempDirs(now = Date.now()): string[] {
  const reaped: string[] = [];
  let names: string[];
  try {
    names = readdirSync(tmpdir());
  } catch {
    return reaped;
  }
  for (const name of names) {
    if (!name.startsWith('frapto-e2e-')) continue;
    const dir = join(tmpdir(), name);
    try {
      const pid = Number(readFileSync(join(dir, MARKER), 'utf8'));
      if (now - statSync(dir).mtimeMs < MAX_AGE_MS) continue;
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) continue;
      if (process.platform !== 'win32') {
        try {
          // The relay was started with FRAPTO_HOME inside this directory; its config path is argv.
          const out = execFileSync('pgrep', ['-f', dir], { encoding: 'utf8' });
          for (const p of out
            .split('\n')
            .map(Number)
            .filter((n) => n > 0 && n !== process.pid)) {
            try {
              process.kill(p, 'SIGKILL');
            } catch {
              /* gone */
            }
          }
        } catch {
          /* pgrep found nothing (exit 1) or is missing */
        }
      }
      rmSync(dir, { recursive: true, force: true });
      reaped.push(dir);
    } catch {
      /* no marker (not ours) or unreadable: leave it alone */
    }
  }
  return reaped;
}
