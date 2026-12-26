// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config';
import { MinTestsReporter } from './minTestsReporter.ts';

// End-to-end tests: the real frapto-relay (go build), a fake upstream provider and the built bundle, as separate
// processes. Forks, not threads: a test that kills a process group or sends a signal must not do it to a worker thread
// (and the testkit's signal cleanup needs a real process). Few at a time: every test starts a relay and a CLI.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['e2e/**/*.e2e.test.ts', 'eval/**/*.test.ts'],
    globalSetup: ['./e2e/globalSetup.ts'],
    reporters: ['default', new MinTestsReporter()],
    pool: 'forks',
    maxWorkers: 3,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
