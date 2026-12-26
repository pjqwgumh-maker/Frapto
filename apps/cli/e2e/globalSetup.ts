// SPDX-License-Identifier: Apache-2.0
import { buildRelay, makeTempDir, reapStaleTempDirs } from '@frapto/relay-testkit';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

/**
 * Once per run: the real relay (`go build`, unless FRAPTO_E2E_RELAY_BIN names one) and the CLI bundle (the same
 * vite.config.ts as `pnpm build:cli`, built into a throw-away directory so that the run never depends on, or
 * overwrites, a stale dist/; FRAPTO_E2E_BUNDLE names a prebuilt one). The paths reach the test workers through the
 * environment: workers are forked after this runs.
 */
export default async function setup(): Promise<() => void> {
  reapStaleTempDirs(); // what an earlier run that was SIGKILLed left behind
  process.env['FRAPTO_E2E_RELAY_BIN'] = await buildRelay();
  let dir: string | undefined;
  if (!process.env['FRAPTO_E2E_BUNDLE']) {
    dir = makeTempDir('frapto-e2e-bundle-');
    const root = fileURLToPath(new URL('..', import.meta.url));
    // vite.config.ts fixes the production JSX runtime and NODE_ENV itself, whatever vitest set for this process
    // (apps/cli/src/bundle.test.ts builds with every NODE_ENV and compares the bytes)
    await build({
      root,
      configFile: join(root, 'vite.config.ts'),
      logLevel: 'silent',
      build: { outDir: join(dir, 'out'), emptyOutDir: true },
    });
    process.env['FRAPTO_E2E_BUNDLE'] = join(dir, 'out', 'frapto.mjs');
  }
  return () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  };
}
