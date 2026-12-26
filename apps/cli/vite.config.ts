// SPDX-License-Identifier: Apache-2.0
import { chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { defineConfig, type Plugin } from 'vitest/config';

// One self-contained ESM file for Node: every dependency is bundled in
// (ssr.noExternal) so `dist/frapto.mjs` runs without node_modules.

/**
 * Ink 8 looks at the environment variable DEV at run time: with DEV=true it loads React DevTools (and, when that is
 * installed, connects to a server on localhost) and reads its own package.json. In the product that is a switch anybody
 * could flip by accident (DEV is a common name) and that would pull development code into a program that handles
 * secrets. The branches are removed here, and the build fails when Ink no longer looks the way this expects, so that a
 * new Ink version is looked at again instead of silently shipping its devtools hook.
 */
function inkWithoutDevtools(): Plugin {
  const GUARD = /process\.env\['DEV'\] === 'true'/g;
  const EXPECTED: Record<string, number> = { 'ink/build/reconciler.js': 2, 'ink/build/ink.js': 1 };
  return {
    name: 'frapto:ink-without-devtools',
    enforce: 'pre',
    transform(code, id) {
      const path = id.split('?')[0]!.replaceAll('\\', '/');
      const key = Object.keys(EXPECTED).find((k) => path.endsWith(`/node_modules/${k}`));
      if (key === undefined) return null;
      const found = code.match(GUARD)?.length ?? 0;
      if (found !== EXPECTED[key]) {
        this.error(
          `${key}: expected ${EXPECTED[key]} checks of the DEV environment variable, found ${found}; ` +
            'Ink changed, so review its development hooks and update vite.config.ts',
        );
      }
      const out = code.replace(GUARD, 'false');
      if (/env\[['"]DEV['"]\]/.test(out))
        this.error(`${key}: a DEV check is left after the rewrite`);
      return { code: out, map: null };
    },
  };
}

/**
 * Appends the list of third-party packages to the bundle, as comment lines in the same form as the bundler's own
 * module comments. The bundler writes such a comment before each module, but it drops it when it merges a module's
 * declarations into the previous statement (it did for `environment`, a dependency of ansi-escapes, which is why this
 * exists). scripts/collect-cli-licenses.mjs, check-notice.mjs and check-cli-bundle.mjs read the package list from the
 * bundle; this footer is built from the module ids the bundler itself reports, so the list cannot have a gap.
 * apps/cli/src/bundle.test.ts compares it with those ids independently.
 */
function packageList(): Plugin {
  let root = '';
  return {
    name: 'frapto:package-list',
    apply: 'build',
    configResolved(config) {
      root = config.root;
    },
    renderChunk(code, chunk) {
      const dirs = new Set<string>();
      for (const id of chunk.moduleIds) {
        const p = id.split('?')[0]!.replaceAll('\\', '/');
        const at = p.lastIndexOf('/node_modules/');
        if (at < 0) continue;
        const rest = p.slice(at + '/node_modules/'.length).split('/');
        const name = rest[0]!.startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0]!;
        dirs.add(`${p.slice(0, at)}/node_modules/${name}`);
      }
      const lines = [...dirs]
        .map((d) => `// ${relative(root, d).replaceAll('\\', '/')}/package.json`)
        .sort();
      return {
        code: `${code.replace(/\s+$/, '')}\n\n// Third-party packages in this bundle (written by the build, see vite.config.ts):\n${lines.join('\n')}\n`,
        map: null,
      };
    },
  };
}

/** The file `npm` links as the `frapto` command must be executable, whatever the umask of the build. */
function executableBundle(): Plugin {
  let outDir = '';
  return {
    name: 'frapto:executable-bundle',
    apply: 'build',
    configResolved(config) {
      outDir = join(config.root, config.build.outDir);
    },
    writeBundle(options) {
      if (process.platform === 'win32') return;
      chmodSync(join(options.dir ?? outDir, 'frapto.mjs'), 0o755);
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [inkWithoutDevtools(), packageList(), executableBundle()],
  ssr: { noExternal: true },
  resolve: {
    alias: {
      // Never present in the bundle (see above); if it ever were, an empty module, not a connection to a debugger.
      'react-devtools-core': fileURLToPath(new URL('./src/shims/empty.ts', import.meta.url)),
      // Ink's fallback for a stdout without a size. The real package runs `tput` / `resize` with the whole environment
      // (the relay token among it); the stub reads process.stdout and nothing else. See src/shims/terminal-size.ts.
      'terminal-size': fileURLToPath(new URL('./src/shims/terminal-size.ts', import.meta.url)),
    },
  },
  // React and Ink pick their development build (extra checks, slower) unless NODE_ENV is production; the bundle is
  // the product, so it is fixed at build time and a stray NODE_ENV in someone's shell cannot change it. (Tests, which
  // run through the dev server, keep their own NODE_ENV.) The JSX transform has its own switch, which would otherwise
  // follow NODE_ENV and emit jsxDEV calls (and absolute source paths) into the bundle.
  ...(command === 'build'
    ? {
        define: { 'process.env.NODE_ENV': '"production"' },
        oxc: { jsx: { development: false } },
      }
    : {}),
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
