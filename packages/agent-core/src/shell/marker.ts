// SPDX-License-Identifier: Apache-2.0
//
// The child-process mark: a random identifier that one host (the CLI process, or the process that started a
// `frapto app-server`) puts in the environment of everything it starts, so that after a SIGKILL of the host
// (which can run no handler and leaves its commands behind) whoever started it can find those processes again
// and end them.
//
// WHAT IT IS NOT. The mark is not a secret: it is a random label, it is safe to log, and a process that learns it
// gains nothing (the sweep only ends processes, and only of the user who runs it). It is also not a way to
// set anything: `buildChildEnv` still copies no `FRAPTO_*` variable, whatever `env_passthrough` lists; the
// mark is added by `exec.ts` / `serverProcess.ts` AFTER the environment is built, from a value the caller
// of those functions checked with `isChildMark`.
//
// THE SWEEP is Linux only (it reads `/proc/<pid>/environ`). It ends a process only when ALL of these hold: the
// directory name is a plain decimal pid, it is not the caller's own pid, it is owned by the caller's uid, and its
// environment holds an entry that is EXACTLY `FRAPTO_CHILD_MARK=<mark>`. Anything it cannot read (another user, a
// process that left meanwhile) is skipped without a word. macOS and Windows are UNVERIFIED and not implemented:
// the result says `skipped: 'unsupported'` there.
//
// A process that changed its own environment after it started (`setenv` does not rewrite /proc/<pid>/environ,
// which shows the initial one) is still found by what it was started with; a program that was started WITHOUT the
// mark (a daemon of the command that `exec`s with a clean environment `env -i`) is not found. That is stated in
// docs/cli.md; the sweep is the best available cleanup, not a guarantee.
//
// This file imports only `node:` modules on purpose: `@frapto/app-server-client/node` re-exports `sweepOrphans`.

import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const CHILD_MARK_VAR = 'FRAPTO_CHILD_MARK';

const MARK = /^[0-9a-f]{16,64}$/;

/** A fresh mark: 32 hex digits (128 random bits). */
export function newChildMark(): string {
  return randomBytes(16).toString('hex');
}

/** True for a string of 16 to 64 lower-case hex digits and nothing else (no newline, no `=`, no NUL). */
export function isChildMark(v: unknown): v is string {
  return typeof v === 'string' && MARK.test(v);
}

/** The mark a host was started with, only when it passes the check. */
export function markFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string | undefined {
  const v = env[CHILD_MARK_VAR];
  return isChildMark(v) ? v : undefined;
}

export interface SweepOptions {
  /** Where the process table is. Default `/proc`. A test seam. */
  procDir?: string;
  /** How a process is ended. Default `process.kill(pid, 'SIGKILL')`. A test seam. */
  kill?: (pid: number) => void;
  /** The pid never touched. Default `process.pid`. */
  selfPid?: number;
  /** A test seam: called with a pid after it was found to carry the mark and before it is checked once more. */
  betweenChecks?: (pid: number) => void;
}

export interface SweepResult {
  /** The pids that were sent SIGKILL (a kill that failed is not listed). */
  killed: number[];
  skipped: 'unsupported' | undefined;
}

const PID_DIR = /^[1-9][0-9]*$/;
/** The most of one environment that is read (a longer one is cut; an entry beyond the cut is simply not found). */
const MAX_ENVIRON_BYTES = 1024 * 1024;
/** How far up the parents of the caller are followed (a damaged table, or a loop, ends the walk). */
const MAX_ANCESTORS = 64;

/** True when the environment of `pid` holds exactly the wanted entry and belongs to `uid` (when known). */
function carries(procDir: string, name: string, wanted: string, uid: number | undefined): boolean {
  const file = join(procDir, name, 'environ');
  let fd: number | undefined;
  try {
    if (uid !== undefined && statSync(file).uid !== uid) return false; // another user's process
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(MAX_ENVIRON_BYTES);
    const n = readSync(fd, buf, 0, MAX_ENVIRON_BYTES, 0);
    const parts = buf.toString('latin1', 0, n).split('\0');
    // read up to the cap: the last piece may be the front of a longer entry (which could equal `wanted`): not used
    if (n === MAX_ENVIRON_BYTES) parts.pop();
    return parts.includes(wanted);
  } catch {
    return false; // gone meanwhile, or not readable by this user
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The caller and its parents, by the `stat` file of each (field 4 after the parenthesised name). */
function lineage(procDir: string, selfPid: number): Set<number> {
  const out = new Set<number>([selfPid]);
  let pid = selfPid;
  for (let i = 0; i < MAX_ANCESTORS; i++) {
    let ppid: number;
    try {
      const stat = readFileSync(join(procDir, String(pid), 'stat'), 'latin1');
      ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch {
      break;
    }
    if (!Number.isSafeInteger(ppid) || ppid <= 0 || out.has(ppid)) break;
    out.add(ppid);
    pid = ppid;
  }
  return out;
}

export function sweepOrphans(mark: string, o: SweepOptions = {}): SweepResult {
  const procDir = o.procDir ?? '/proc';
  const selfPid = o.selfPid ?? process.pid;
  const kill = o.kill ?? ((pid: number): void => void process.kill(pid, 'SIGKILL'));
  // a mark that is not one matches nothing (an empty value must never match every process that has the variable)
  if (!isChildMark(mark)) return { killed: [], skipped: undefined };
  let names: string[];
  try {
    names = readdirSync(procDir);
  } catch {
    return { killed: [], skipped: 'unsupported' };
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const wanted = `${CHILD_MARK_VAR}=${mark}`;
  const spared = lineage(procDir, selfPid);
  const killed: number[] = [];
  for (const name of names) {
    if (!PID_DIR.test(name)) continue;
    const pid = Number(name);
    if (!Number.isSafeInteger(pid) || spared.has(pid)) continue;
    if (!carries(procDir, name, wanted, uid)) continue;
    o.betweenChecks?.(pid);
    // once more, right before the kill: a pid that was recycled meanwhile carries something else
    if (!carries(procDir, name, wanted, uid)) continue;
    try {
      kill(pid);
      killed.push(pid);
    } catch {
      // gone between the read and the kill, or not allowed
    }
  }
  return { killed, skipped: undefined };
}
