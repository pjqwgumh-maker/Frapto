// SPDX-License-Identifier: Apache-2.0
//
// Test support for the shell tests (Linux): finding processes by a marker in their command line, and counting
// this process's descriptors. Not part of the package's public surface. It reads /proc and does not start
// anything, so it needs no `child_process`.

import { readFileSync, readdirSync } from 'node:fs';

export interface Proc {
  pid: number;
  state: string;
  cmdline: string;
}

/** Processes (zombies excluded: they are dead) whose command line contains `marker`. */
export function processesWith(marker: string): Proc[] {
  const found: Proc[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'latin1');
      const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
      if (state === 'Z' || state === 'X') continue;
      const cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ');
      if (cmdline.includes(marker)) found.push({ pid: Number(name), state, cmdline });
    } catch {
      /* gone meanwhile */
    }
  }
  return found.filter((p) => p.pid !== process.pid);
}

/** Ends every process that carries `marker` (a test cleaning up after itself). */
export function killAllWith(marker: string): void {
  for (const p of processesWith(marker)) {
    try {
      process.kill(p.pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
}

/** A marker that is unique to one test: a sleep duration nobody else uses, e.g. `sleep 31.4072`. */
let counter = 0;
export function uniqueSleep(): { marker: string; sleep: string } {
  counter++;
  const frac = `${String(Date.now() % 100000).padStart(5, '0')}${String(counter).padStart(2, '0')}`;
  const marker = `47.${frac}`;
  return { marker, sleep: `sleep ${marker}` };
}

export function openFdCount(): number {
  return readdirSync('/proc/self/fd').length;
}

/** Polls until `fn` is true (at most `ms`). */
export async function waitFor(fn: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return fn();
}
