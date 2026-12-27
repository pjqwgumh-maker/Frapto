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
import { readFileSync, readdirSync, statSync } from 'node:fs';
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
}

export interface SweepResult {
  /** The pids that were sent SIGKILL (a kill that failed is not listed). */
  killed: number[];
  skipped: 'unsupported' | undefined;
}

const PID_DIR = /^[1-9][0-9]*$/;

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
  const killed: number[] = [];
  for (const name of names) {
    if (!PID_DIR.test(name)) continue;
    const pid = Number(name);
    if (!Number.isSafeInteger(pid) || pid === selfPid) continue;
    let environ: string;
    try {
      const file = join(procDir, name, 'environ');
      if (uid !== undefined && statSync(file).uid !== uid) continue; // another user's process
      environ = readFileSync(file, 'latin1');
    } catch {
      continue; // gone meanwhile, or not readable by this user
    }
    if (!environ.split('\0').includes(wanted)) continue;
    try {
      kill(pid);
      killed.push(pid);
    } catch {
      // gone between the read and the kill, or not allowed
    }
  }
  return { killed, skipped: undefined };
}
