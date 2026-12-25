// SPDX-License-Identifier: Apache-2.0
import { rmSync } from 'node:fs';

export default function globalTeardown(): void {
  const dir = process.env['FRAPTO_E2E_BIN_DIR'];
  if (dir) rmSync(dir, { recursive: true, force: true });
}
