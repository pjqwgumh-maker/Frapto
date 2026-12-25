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
  // A signal's default action does not run 'exit' handlers. Clean up, remove
  // this handler and re-raise the signal: the process then dies of it, unless
  // another listener (a test runner) handles it. Signals are delivered to a
  // process, not to a worker thread, so e2e must run in forks (not threads).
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

/** What the launcher records about the relay it started (`<root>/relay.pid`, JSON). */
export interface RelayPidRecord {
  pid: number;
  /** The binary it was started from. */
  bin: string;
  /** `ps -o lstart=` at launch; recorded only where there is no /proc to check the environment. */
  start?: string;
}

function readRelayRecord(path: string): RelayPidRecord | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const j = JSON.parse(text) as Partial<RelayPidRecord>;
    if (Number.isInteger(j.pid) && (j.pid as number) > 0) {
      const r: RelayPidRecord = {
        pid: j.pid as number,
        bin: typeof j.bin === 'string' ? j.bin : '',
      };
      if (typeof j.start === 'string') r.start = j.start;
      return r;
    }
  } catch {
    /* an old plain-pid file: handled below */
  }
  const n = Number(text.trim());
  // A bare pid carries no identity, so it can only ever be checked through /proc.
  return Number.isInteger(n) && n > 0 ? { pid: n, bin: '' } : undefined;
}

function psField(pid: number, field: string): string | undefined {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', `${field}=`], { encoding: 'utf8' }).trim();
  } catch {
    return undefined;
  }
}

/**
 * True only when `rec.pid` is certainly the relay the launcher started out of
 * `dir`. With /proc: its environment has FRAPTO_HOME=<dir>/home (decisive when
 * readable). Without: the process start time and the binary in its arguments
 * must both equal what the launcher recorded. When it cannot be verified the
 * answer is no, so a recycled pid (a user's own relay, an editor) is never killed.
 */
export function isRelayOf(rec: RelayPidRecord, dir: string, procfs = true): boolean {
  if (procfs) {
    try {
      const env = readFileSync(`/proc/${rec.pid}/environ`, 'utf8').split('\0');
      return env.includes(`FRAPTO_HOME=${join(dir, 'home')}`);
    } catch {
      /* no /proc, or not ours to read: use the recorded start time */
    }
  }
  if (process.platform === 'win32' || !rec.start || !rec.bin) return false;
  const start = psField(rec.pid, 'lstart');
  const args = psField(rec.pid, 'args');
  return start === rec.start && args !== undefined && args.includes(rec.bin);
}

/**
 * A test run that was SIGKILLed (a stuck worker, a CI cancel) cannot clean up
 * after itself. At the start of the next run, remove marked directories that
 * are older than an hour and whose owner is gone, after stopping the relay
 * still running out of them. Returns what it removed.
 */
export function reapStaleTempDirs(
  o: {
    now?: number;
    root?: string;
    /** Tests only: false skips the /proc check and exercises the fallback. */
    procfs?: boolean;
  } = {},
): string[] {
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
      const relay = readRelayRecord(join(dir, RELAY_PID_FILE));
      if (relay && alive(relay.pid) && isRelayOf(relay, dir, o.procfs ?? true)) {
        try {
          process.kill(relay.pid, 'SIGKILL');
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
