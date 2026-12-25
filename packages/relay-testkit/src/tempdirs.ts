// SPDX-License-Identifier: Apache-2.0
//
// Temp directories and process-end cleanup for the testkit. The marker, the
// "owner is gone" test and the age limit follow
// apps/relay-desktop/e2e/support/tempdirs.ts (copied, not imported: that
// harness is not touched by this plan). Differences: the reaper also finds
// a relay by the pid file the launcher writes (a relay's argv does not
// contain its directory, so `pgrep -f <dir>` would find nothing), it
// never follows a symlink, and cleanup also runs on SIGINT / SIGTERM.

import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Proves a directory is ours: only marked directories are ever reaped. */
const MARKER = '.frapto-testkit-owner';
/** Written by the launcher next to the relay's home: the pid of the relay it started. */
export const RELAY_PID_FILE = 'relay.pid';
const MAX_AGE_MS = 60 * 60 * 1000;

const tracked = new Set<string>();
const cleanups = new Set<() => void>();
let installed = false;

function runCleanups(): void {
  for (const f of [...cleanups]) {
    try {
      f();
    } catch {
      /* best effort: the process is ending */
    }
  }
  for (const d of [...tracked]) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    tracked.delete(d);
  }
}

function install(): void {
  if (installed) return;
  installed = true;
  // 'exit' covers process.exit(), a normal end and an uncaught exception.
  process.on('exit', runCleanups);
  // A signal's default action does not run 'exit' handlers. Clean up, then
  // let the signal do what it would have done (die of it) unless someone
  // else (a test runner) has a handler of their own.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const h = () => {
      runCleanups();
      process.removeListener(sig, h);
      process.kill(process.pid, sig);
    };
    process.on(sig, h);
  }
}

/**
 * Registers `fn` to run when this process ends (exit, uncaught error, SIGINT,
 * SIGTERM, SIGHUP). Returns a function that unregisters it.
 */
export function onProcessEnd(fn: () => void): () => void {
  install();
  cleanups.add(fn);
  return () => cleanups.delete(fn);
}

/** `mkdtemp` under the OS temp dir (mode 0700), marked with our pid and removed when the process ends. */
export function makeTempDir(prefix: string): string {
  install();
  const dir = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(dir, MARKER), String(process.pid));
  tracked.add(dir);
  return dir;
}

/** Removes a directory made by `makeTempDir` now (and forgets it). */
export function removeTempDir(dir: string): void {
  tracked.delete(dir);
  rmSync(dir, { recursive: true, force: true });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readPid(path: string): number | undefined {
  try {
    const n = Number(readFileSync(path, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** True when `pid` is a relay started out of `dir` (so a recycled pid is never killed by mistake). */
function isRelayOf(pid: number, dir: string): boolean {
  try {
    const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    return env.includes(`FRAPTO_HOME=${join(dir, 'home')}`);
  } catch {
    /* no /proc (macOS): fall back to the command name */
  }
  if (process.platform === 'win32') return false;
  try {
    const args = execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' });
    return args.includes('frapto-relay');
  } catch {
    return false;
  }
}

/**
 * A test run that was SIGKILLed (a stuck worker, a CI cancel) cannot clean up
 * after itself. At the start of the next run, remove marked directories that
 * are older than an hour and whose owner is gone, after stopping the relay
 * still running out of them. Returns what it removed.
 */
export function reapStaleTempDirs(o: { now?: number; root?: string } = {}): string[] {
  const now = o.now ?? Date.now();
  const root = o.root ?? tmpdir();
  const reaped: string[] = [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return reaped;
  }
  for (const name of names) {
    const dir = join(root, name);
    try {
      // lstat: a symlink (planted in a shared /tmp) is never followed or removed.
      const st = lstatSync(dir);
      if (!st.isDirectory()) continue;
      const owner = readPid(join(dir, MARKER)); // no marker: not ours
      if (owner === undefined) continue;
      if (now - st.mtimeMs < MAX_AGE_MS) continue;
      if (alive(owner)) continue;
      const relay = readPid(join(dir, RELAY_PID_FILE));
      if (relay !== undefined && alive(relay) && isRelayOf(relay, dir)) {
        try {
          process.kill(relay, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
      rmSync(dir, { recursive: true, force: true });
      reaped.push(dir);
    } catch {
      /* unreadable or vanished: leave it alone */
    }
  }
  return reaped;
}
