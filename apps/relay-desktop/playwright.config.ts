// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from '@playwright/test';

// Chromium only, headless. Run with PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers.
export default defineConfig({
  testDir: './e2e/tests',
  outputDir: './test-results',
  fullyParallel: true,
  workers: 2,
  globalSetup: './e2e/support/globalSetup.ts',
  globalTeardown: './e2e/support/globalTeardown.ts',
  retries: process.env['CI'] ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    headless: true,
    // A trace is kept only for a test that failed once and was retried.
    trace: 'on-first-retry',
  },
  webServer: {
    command:
      'pnpm exec vite build && pnpm exec vite preview --host 127.0.0.1 --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    // The e2e build includes the design gallery; a normal build does not.
    env: { VITE_GALLERY: '1' },
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
