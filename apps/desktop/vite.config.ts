// SPDX-License-Identifier: Apache-2.0
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { csp, devCsp } from './csp.ts';
import { noNodeBuiltins } from './noNodeBuiltins.ts';

// `vite preview` (E2E, and what Tauri bundles) is served under the strict policy; only `vite dev`
// gets the dev variant (see csp.ts). Relay Desktop owns :4173 / :5173, so Desktop takes :4174 / :5174.
// Unit tests use vitest.config.ts.
export default defineConfig({
  plugins: [noNodeBuiltins(), react(), tailwindcss()],
  build: { assetsInlineLimit: 0 }, // never inline fonts or images as data: URLs
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    headers: { 'Content-Security-Policy': devCsp },
  },
  preview: {
    host: '127.0.0.1',
    port: 4174,
    strictPort: true,
    headers: { 'Content-Security-Policy': csp },
  },
});
