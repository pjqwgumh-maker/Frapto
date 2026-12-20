// SPDX-License-Identifier: Apache-2.0
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Task 5 adds the CSP headers (csp.ts), the dev server pin and the test setup.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: { assetsInlineLimit: 0 }, // never inline fonts or images as data: URLs
  test: { include: ['src/**/*.test.{ts,tsx}'] }, // e2e/ belongs to Playwright
});
