// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config';

// One self-contained ESM file for Node: every dependency is bundled in
// (ssr.noExternal) so `dist/frapto.mjs` runs without node_modules.
export default defineConfig(({ command }) => ({
  ssr: { noExternal: true },
  // React and Ink pick their development build (extra checks, slower) unless NODE_ENV is production; the bundle is
  // the product, so it is fixed at build time and a stray NODE_ENV in someone's shell cannot change it. (Tests, which
  // run through the dev server, keep their own NODE_ENV.)
  ...(command === 'build' ? { define: { 'process.env.NODE_ENV': '"production"' } } : {}),
  build: {
    ssr: 'src/bin.ts',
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
}));
