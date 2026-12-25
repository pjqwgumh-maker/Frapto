// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config';

// End-to-end tests run the built dist/frapto.mjs (pnpm build:cli first).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['e2e/**/*.e2e.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
