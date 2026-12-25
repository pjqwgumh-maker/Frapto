// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Builds the real relay once per run (same `go build` as relay/test/e2e). The
 * path goes to the workers through the environment; `FRAPTO_E2E_RELAY_BIN`
 * set beforehand skips the build (a prebuilt binary, e.g. in CI).
 */
export default function globalSetup(): void {
  if (process.env['FRAPTO_E2E_RELAY_BIN']) return;
  const dir = mkdtempSync(join(tmpdir(), 'frapto-e2e-bin-'));
  const out = join(dir, process.platform === 'win32' ? 'frapto-relay.exe' : 'frapto-relay');
  execFileSync('go', ['build', '-o', out, './cmd/frapto-relay'], {
    cwd: resolve(import.meta.dirname, '..', '..', '..', '..', 'relay'),
    stdio: 'inherit',
  });
  process.env['FRAPTO_E2E_RELAY_BIN'] = out;
  process.env['FRAPTO_E2E_BIN_DIR'] = dir;
}
