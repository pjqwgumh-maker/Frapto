// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config';

// Unit tests only. e2e/tests belongs to Playwright; scripts/*.test.mjs run under `node --test`
// (root `pnpm test:scripts`). The one file here under e2e/ is a guard over the test sources themselves
// (e2e/no-fixed-sleeps.test.ts): Playwright does not pick it up (its testDir is e2e/tests).
export default defineConfig({
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['csp.test.ts', 'src/**/*.test.{ts,tsx}', 'e2e/*.test.ts'],
    // Vitest swaps every stylesheet for an empty one unless told otherwise. The design tests read the real
    // stylesheets as text (`./x.css?raw`), so they must come through.
    css: { include: [/\.css(\?.*)?$/] },
  },
});
