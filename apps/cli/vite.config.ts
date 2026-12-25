// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config';

// One self-contained ESM file for Node: every dependency is bundled in
// (ssr.noExternal) so `dist/frapto.mjs` runs without node_modules.
export default defineConfig({
  ssr: { noExternal: true },
  build: {
    ssr: 'src/main.ts',
    target: 'node22',
    outDir: 'dist',
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    rollupOptions: {
      output: {
        format: 'es',
        entryFileNames: 'frapto.mjs',
        inlineDynamicImports: true,
        banner: '#!/usr/bin/env node',
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'], // e2e/ has its own config
  },
});
