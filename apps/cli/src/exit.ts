// SPDX-License-Identifier: Apache-2.0
//
// Exit codes. They are part of the command's contract (scripts branch on them), so they are few, distinct and
// documented here and in docs/cli.md:
//
//   0    ok: the task finished (a tool call that was refused is NOT a failure: the model was told and went on)
//   1    error: the run failed (model or relay error, session or checkpoint trouble, an unexpected exception)
//   2    usage: the command line or the configuration file is not valid; nothing was run
//   3    relay unavailable: no relay found, not running, not healthy, or it went away during the run
//   4    limit: stopped by the tool-call limit, the token budget, the turn's time limit or the context window
//   5    protocol: the app-server ended the connection (the client broke the protocol over and over, or stopped reading)
//   130  interrupted by SIGINT (Ctrl-C); 129 SIGHUP and 143 SIGTERM follow the 128+signal convention
import { killActiveServerGroups, killActiveShellGroups } from '@frapto/agent-core';

export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  relayUnavailable: 3,
  limit: 4,
  protocol: 5,
  interrupted: 130,
} as const;

export type ExitCode = number;

export type StopSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';
export const STOP_SIGNALS: readonly StopSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const SIGNAL_NUMBER: Record<StopSignal, number> = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

/** The shell convention: a process that ends because of a signal exits with 128 + its number. */
export function signalExitCode(signal: StopSignal): number {
  return 128 + SIGNAL_NUMBER[signal];
}

/**
 * Everything this process started that must not outlive it, ended at once (SIGKILL of every group): the shell commands
 * and the MCP servers. For the ends that do not wait for a clean stop (a second signal, a crash). It is safe to call
 * from a signal handler and more than once.
 */
export function killEveryChild(): void {
  try {
    killActiveShellGroups();
  } finally {
    killActiveServerGroups();
  }
}
