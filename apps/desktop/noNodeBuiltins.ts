// SPDX-License-Identifier: Apache-2.0
import { builtinModules } from 'node:module';
import type { Plugin } from 'vite';

const BUILTINS = new Set(builtinModules.filter((m) => !m.startsWith('_')));

/** `fs`, `node:fs`, `fs/promises`, `node:fs/promises`. */
export function isNodeBuiltin(specifier: string): boolean {
  const bare = specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier;
  return BUILTINS.has(bare) || (specifier.startsWith('node:') && /^[a-z][\w/]*$/.test(bare));
}

/**
 * The WebView has no Node. Vite 8 does not stop a build that imports a Node builtin: it swaps in an empty
 * module and prints a warning, so the bundle holds no marker that `check-dist.mjs` could find (review I1).
 * This plugin runs before Vite's own resolver and fails the production build on such an import, naming
 * the importer. It does not apply to the dev server or to vitest (which run Node code in tests).
 */
export function noNodeBuiltins(): Plugin {
  return {
    name: 'frapto:no-node-builtins',
    enforce: 'pre',
    apply: 'build',
    resolveId(source, importer) {
      if (!isNodeBuiltin(source)) return null;
      this.error(
        `Node builtin "${source}" imported${importer ? ` by ${importer}` : ''}: the WebView has no Node modules`,
      );
    },
  };
}
