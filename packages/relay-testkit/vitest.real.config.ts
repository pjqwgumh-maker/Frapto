// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'vitest/config';

// Tests against the real frapto-relay binary (needs Go, or FRAPTO_E2E_RELAY_BIN). Child processes
// need the forks pool (the default); a relay is killed and restarted, so give it room.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.real.test.ts'],
    pool: 'forks',
    testTimeout: 60_000,
    hookTimeout: 300_000,
  },
});
