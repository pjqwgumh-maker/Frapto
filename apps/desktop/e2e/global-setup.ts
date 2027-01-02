// SPDX-License-Identifier: Apache-2.0
import { buildRelay, reapStaleTempDirs } from '@frapto/relay-testkit';

/**
 * Builds the real relay once per run (the testkit's `go build ./cmd/frapto-relay`; the directory is removed when
 * this process ends, also on SIGINT / SIGTERM) and hands the path to the workers through the environment.
 * `FRAPTO_E2E_RELAY_BIN` set beforehand (a prebuilt binary, e.g. in CI) skips the build. Go is not changed.
 */
export default async function globalSetup(): Promise<void> {
  reapStaleTempDirs(); // what a run that was SIGKILLed left behind
  process.env['FRAPTO_E2E_RELAY_BIN'] = await buildRelay();
}
