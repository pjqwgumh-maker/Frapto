// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { EXIT, signalExitCode } from './exit.ts';

// The numbers are the contract scripts branch on (docs/cli.md, "Exit codes"): they are pinned as literals, not
// through the constants, so that changing a constant cannot move the test with it.
describe('exit codes', () => {
  it('are the documented numbers', () => {
    expect(EXIT.ok).toBe(0);
    expect(EXIT.error).toBe(1);
    expect(EXIT.usage).toBe(2);
    expect(EXIT.relayUnavailable).toBe(3);
    expect(EXIT.limit).toBe(4);
    expect(EXIT.protocol).toBe(5);
    expect(EXIT.interrupted).toBe(130);
    expect(new Set(Object.values(EXIT)).size).toBe(Object.keys(EXIT).length);
  });

  it('a signal ends with 128 plus its number', () => {
    expect(signalExitCode('SIGHUP')).toBe(129);
    expect(signalExitCode('SIGINT')).toBe(130);
    expect(signalExitCode('SIGTERM')).toBe(143);
  });
});
