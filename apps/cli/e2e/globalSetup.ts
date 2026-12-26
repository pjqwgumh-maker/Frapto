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
    const nodeEnv = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try {
      await build({
        root,
        configFile: join(root, 'vite.config.ts'),
        // vitest runs globalSetup with NODE_ENV=test, and the JSX transform would then emit the development runtime
        mode: 'production',
        logLevel: 'silent',
        build: { outDir: join(dir, 'out'), emptyOutDir: true },
      });
    } finally {
      if (nodeEnv === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = nodeEnv;
    }
    process.env['FRAPTO_E2E_BUNDLE'] = join(dir, 'out', 'frapto.mjs');
  }
  return () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  };
}
