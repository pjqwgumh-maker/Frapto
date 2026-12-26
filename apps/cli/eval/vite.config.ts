// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vite';

// The evaluation harness as one ESM file that plain `node` runs (`pnpm --filter frapto eval`). It cannot run as
// TypeScript directly: the workspace packages it uses (@frapto/relay-testkit, ...) import each other without file
// extensions, which Node's own type stripping does not resolve. Nothing is added to the dependencies: this is the same
// Vite that builds the CLI. `vite` itself stays external (the harness builds the CLI bundle with it when asked to);
// everything else, the workspace packages included, is bundled. The output is not published (package.json `files`).
export default defineConfig({
  ssr: { noExternal: [/^@frapto\//], external: ['vite'] },
  build: {
    ssr: 'eval/run.ts',
    target: 'node22',
    outDir: 'eval/dist',
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    rollupOptions: {
      output: { format: 'es', entryFileNames: 'run.mjs', codeSplitting: false },
    },
  },
});
