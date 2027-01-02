// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from '@playwright/test';

// Chromium only, headless. Run with PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers and --workers=2.
//
// The page under test is the WEB-MODE build (VITE_WEB_MODE=1: it has the typed-in connection form),
// built into dist-e2e so that `dist/` (what `check:bundle:desktop` inspects) stays the production
// build. `vite preview` serves it with the strict CSP of csp.ts on :4174 (Relay Desktop owns :4173).
export default defineConfig({
  testDir: './e2e/tests',
  outputDir: './test-results',
  fullyParallel: true,
  workers: 2,
  globalSetup: './e2e/global-setup.ts',
  retries: 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: 'http://127.0.0.1:4174',
    headless: true,
    // No trace: one would record typed values (the token field) and request headers.
    trace: 'off',
  },
  webServer: {
    command:
      'pnpm exec vite build --outDir dist-e2e --emptyOutDir && pnpm exec vite preview --outDir dist-e2e --host 127.0.0.1 --port 4174 --strictPort',
    url: 'http://127.0.0.1:4174',
    // VITE_GALLERY: the specimen page /gallery (src/ui/Gallery.tsx) exists in this test build only.
    env: { VITE_WEB_MODE: '1', VITE_GALLERY: '1' },
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
