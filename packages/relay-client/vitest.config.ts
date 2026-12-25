// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config';

// `pnpm test`: unit tests only (no Go toolchain, no child processes). The real-relay tests are
// *.real.test.ts and run with `pnpm test:real` (see vitest.real.config.ts).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'src/**/*.real.test.ts'],
  },
});
