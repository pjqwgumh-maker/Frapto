// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config';

// Unit tests only. e2e/ belongs to Playwright; scripts/*.test.mjs run under `node --test`
// (root `pnpm test:scripts`).
export default defineConfig({
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['csp.test.ts', 'src/**/*.test.{ts,tsx}'],
  },
});
