// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from '@playwright/test';

// Chromium only, headless. Run with PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers.
export default defineConfig({
  testDir: './e2e/tests',
  outputDir: './test-results',
  fullyParallel: true,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4173', headless: true },
  webServer: {
    command:
      'pnpm exec vite build && pnpm exec vite preview --host 127.0.0.1 --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
