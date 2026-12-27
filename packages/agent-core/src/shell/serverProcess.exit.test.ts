// SPDX-License-Identifier: Apache-2.0
//
// The `exit` hook of serverProcess.ts, in a separate Node process (the hook belongs to the process that exits): a
// host that ends normally while servers are running leaves none of them (or their grandchildren) behind. The module
// loads bare with node (it imports nothing of the package).

import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeFakeServer } from '../mcp/fakeServer.js';
import { killAllWith, processesWith, uniqueSleep, waitFor } from './testsupport.js';

let dir: string;
let m: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-srvexit-')));
  m = uniqueSleep().marker;
});
afterEach(() => {
  killAllWith(m);
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux')('the exit hook', () => {
  it('the exit hook kills live servers', async () => {
    const script = writeFakeServer(join(dir, 'bin'));
    const driver = join(dir, 'driver.mjs');
    const here = new URL('./serverProcess.ts', import.meta.url).href;
    writeFileSync(
      driver,
      `import { spawnServer, activeServerCount } from ${JSON.stringify(here)};
       const s = spawnServer({ name: 'x', command: process.execPath,
         args: [${JSON.stringify(script)}, 'grandchild', ${JSON.stringify(m)}], cwd: ${JSON.stringify(dir)},
         env: { PATH: process.env.PATH }, mark: 'a'.repeat(32) });
       for await (const c of s.stdout) { if (Buffer.from(c).toString().includes('gc:')) break; }
       if (activeServerCount() !== 1) process.exit(9);
       process.exit(0);`,
    );
    execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', driver], {
      timeout: 15_000,
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
    });
    expect(await waitFor(() => processesWith(m).length === 0, 3000)).toBe(true);
  });
});
