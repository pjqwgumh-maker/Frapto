// SPDX-License-Identifier: Apache-2.0
import type { Reporter, TestModule, Vitest } from 'vitest/node';

/**
 * A full e2e run that ran (almost) nothing must not be green: a broken `include` glob, a renamed directory or a
 * setup that swallows the suite would otherwise pass in CI with zero tests. Applies to a FULL run only (a run
 * filtered by file or by test name, as when developing, is not judged), and counts passed + failed tests.
 *
 * Task 16b (sandbox.e2e.test.ts, 16 tests; media.e2e.test.ts, 27): MEASURED with `bun` taken off the PATH (/root/.bun/bin and
 * /usr/local/bin removed from it): 247 passed, 7 skipped (the seven tests of the single-file binary in bundle.e2e.test.ts) in 18 files;
 * with bun a full run counts 254. The floor is 247, the no-bun count, so CI (no bun) is exactly at it. The older figures below
 * ("five tests" skipped, 206) were not measured without bun and are superseded by this one.
 *
 * Task 16a (mcp.e2e.test.ts, 22 tests; mcp-exit.e2e.test.ts, 5, and Phase 3b-2's others): a full run now counts 211 tests in 16
 * files with `bun` installed, 206 without it (the five tests of the single-file binary skip); the floor below is the count without
 * bun (the 206 is the documented 211 - 5: bun is on this host's PATH twice, so it could not be taken off to count).
 * Earlier: What a full run on Linux counts (Task 18, compaction.e2e.test.ts, and Task 16's appserver.e2e.test.ts and compaction tests): 183 tests
 * in 14 files with `bun` installed, 178 without it (the five tests of the single-file binary skip). eval/eval.test.ts, the evaluation harness's tests, is one of the 14 files:
 * e2e/vitest.config.ts adds it to the include. The floor is the count without bun, so that CI, which has no bun, is not
 * red for that, and it is raised with every test that is added: run `pnpm e2e:cli` with and without `bun` on the PATH, read "Tests N passed" of the cli e2e run, and set the floor to the count without bun. Tests that skip for any other reason (a missing
 * python3 for the pty tests) also lower the count and fail the run here on purpose rather than pass quietly.
 */
export const MIN_E2E_TESTS = 247;
export const MIN_E2E_FILES = 18;

export class MinTestsReporter implements Reporter {
  private vitest: Vitest | undefined;

  onInit(vitest: Vitest): void {
    this.vitest = vitest;
  }

  async onTestRunEnd(modules: ReadonlyArray<TestModule>): Promise<void> {
    const v = this.vitest;
    if (v === undefined || v.config.testNamePattern !== undefined || v.config.watch) return;
    const all = await v.getRootProject().globTestFiles();
    if (modules.length < all.testFiles.length) return; // a filtered run
    let ran = 0;
    for (const m of modules)
      for (const t of m.children.allTests()) {
        const state = t.result().state;
        if (state === 'passed' || state === 'failed') ran++;
      }
    if (ran < MIN_E2E_TESTS || modules.length < MIN_E2E_FILES) {
      process.stderr.write(
        `\nfrapto e2e: only ${ran} tests in ${modules.length} files ran; a full run has at least ${MIN_E2E_TESTS} in ${MIN_E2E_FILES}. ` +
          `Is the suite (include glob, setup) intact?\n`,
      );
      process.exitCode = 1;
    }
  }
}
