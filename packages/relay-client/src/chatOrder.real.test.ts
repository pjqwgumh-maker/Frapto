// SPDX-License-Identifier: Apache-2.0
//
// The real-relay chat tests must not depend on the order they run in (3a followup: "real-relay test order
// dependence"). Their relay and fake upstream are shared by the whole file, and one test kills and restarts the
// relay, rotates its token or leaves a stalled upstream response behind. This runs the file again, in child
// processes, with vitest's own shuffle on three fixed seeds, and fails if any order fails. The orders must also
// differ (a silent change of vitest's flag would otherwise make this check nothing).
//
// Needs Go like the file it runs; part of `pnpm test:real` only.
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SEEDS = [1, 2, 3];
const pkgDir = join(import.meta.dirname, '..');

function vitestBin(): string {
  const req = createRequire(import.meta.url);
  const pkgJson = req.resolve('vitest/package.json');
  const bin = (req(pkgJson) as { bin: Record<string, string> }).bin['vitest'];
  if (bin === undefined) throw new Error('vitest has no bin');
  return join(pkgJson, '..', bin);
}

function runShuffled(seed: number): Promise<{ code: number | null; out: string }> {
  // Nothing of the outer run (worker ids, pool settings) may reach the inner one.
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(VITEST|TINYPOOL|FORCE_COLOR|NO_COLOR)/i.test(k)) env[k] = v;
  }
  env['CI'] = '1';
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [
        vitestBin(),
        'run',
        '--config',
        'vitest.real.config.ts',
        '--reporter=verbose',
        '--sequence.shuffle',
        `--sequence.seed=${seed}`,
        'src/chat.real.test.ts',
      ],
      { cwd: pkgDir, env, timeout: 240_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : null;
        if (error !== null && code === null) reject(error);
        else resolve({ code, out: `${stdout}\n${stderr}` });
      },
    );
    child.once('error', reject);
  });
}

/** The tests of the run in the order they finished (the file runs them one after the other). */
const order = (out: string): string[] =>
  [...out.matchAll(/^\s*[✓×↓]\s+src\/chat\.real\.test\.ts > (.+?)(?:\s+\d+ms)?$/gm)].map(
    (m) => m[1]!,
  );

describe('the real chat tests in a shuffled order', () => {
  it('the real tests pass in any order (shuffled, 3 seeds)', async () => {
    const orders: string[][] = [];
    for (const seed of SEEDS) {
      const r = await runShuffled(seed);
      const tests = order(r.out);
      expect(r.code, `seed ${seed}:\n${r.out.slice(-2000)}`).toBe(0);
      expect(r.out).toMatch(/Tests\s+\d+ passed \(\d+\)/);
      expect(r.out).not.toMatch(/\d+ (failed|skipped|todo)/);
      expect(tests.length, `seed ${seed}`).toBeGreaterThanOrEqual(8);
      orders.push(tests);
    }
    // all the same tests, and not all in the same order
    const sorted = (xs: string[]) => [...xs].sort();
    for (const o of orders) expect(sorted(o)).toEqual(sorted(orders[0]!));
    expect(new Set(orders.map((o) => o.join('\n'))).size).toBeGreaterThan(1);
  }, 720_000);
});
