// SPDX-License-Identifier: Apache-2.0
import type { Reporter, TestModule, Vitest } from 'vitest/node';

/**
 * A full e2e run that ran (almost) nothing must not be green: a broken `include` glob, a renamed directory or a
 * setup that swallows the suite would otherwise pass in CI with zero tests. Applies to a FULL run only (a run
 * filtered by file or by test name, as when developing, is not judged), and counts passed + failed tests.
 */
export const MIN_E2E_TESTS = 85;
export const MIN_E2E_FILES = 10;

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
