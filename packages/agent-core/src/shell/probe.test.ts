// SPDX-License-Identifier: Apache-2.0
//
// runProbe: the one small start-a-program-and-look function the sandbox self-test uses (Linux/POSIX).

import { describe, expect, it } from 'vitest';
import { runProbe } from './exec.js';

const posix = process.platform === 'linux';
const d = describe.skipIf(!posix);

d('runProbe', () => {
  it('returns the exit code and output without a shell', async () => {
    const r = await runProbe('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3'], 5000);
    expect(r).toMatchObject({ exitCode: 3, timedOut: false, spawnFailed: false });
    expect(r.stdout).toBe('out\n');
    expect(r.stderr).toBe('err\n');
  });

  it('passes arguments as an argv: metacharacters are plain text', async () => {
    const r = await runProbe('/bin/echo', ['a;b', '$(id)', '`id`'], 5000);
    expect(r.stdout).toBe('a;b $(id) `id`\n');
  });

  it('gives the program a minimal environment, never the caller secrets', async () => {
    process.env['FRAPTO_PROBE_SECRET_TEST'] = 'hunter2';
    try {
      const r = await runProbe('/usr/bin/env', [], 5000);
      expect(r.stdout).not.toContain('hunter2');
      expect(r.stdout).not.toContain('FRAPTO_PROBE_SECRET_TEST');
    } finally {
      delete process.env['FRAPTO_PROBE_SECRET_TEST'];
    }
  });

  it('ends a program that outlives the timeout and says so', async () => {
    const r = await runProbe('/bin/sleep', ['30'], 100);
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).not.toBe(0);
  });

  it('reports a program that cannot start instead of throwing', async () => {
    const r = await runProbe('/nonexistent/frapto-probe', [], 1000);
    expect(r.spawnFailed).toBe(true);
    expect(r.exitCode).not.toBe(0);
  });

  it('caps what it keeps of the output', async () => {
    const r = await runProbe('/bin/sh', ['-c', 'head -c 3000000 /dev/zero | tr "\\0" x'], 5000);
    expect(r.stdout.length).toBeLessThanOrEqual(64 * 1024);
  });
});
