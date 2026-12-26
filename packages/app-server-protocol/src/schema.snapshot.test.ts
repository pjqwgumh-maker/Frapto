// SPDX-License-Identifier: Apache-2.0
// The committed spec/app-server.schema.json equals what the definitions emit. `pnpm gen:appserver` runs this file with
// FRAPTO_UPDATE_SCHEMA=1, which WRITES the file (and never skips); without it the test only reads and compares, and a
// difference or a missing file fails with the command that fixes it. `pnpm gen:appserver:check` removes the file first, so
// a generator that silently did nothing leaves no file, and git then sees a deleted one.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { compareSnapshot, renderProtocolSchema } from './protocol';

const FILE = fileURLToPath(new URL('../../../spec/app-server.schema.json', import.meta.url));

describe('spec/app-server.schema.json', () => {
  test('the committed schema equals the emitted schema', () => {
    const emitted = renderProtocolSchema();
    if (process.env['FRAPTO_UPDATE_SCHEMA'] === '1') {
      writeFileSync(FILE, emitted, { encoding: 'utf8' });
    }
    const committed = existsSync(FILE) ? readFileSync(FILE, 'utf8') : undefined;
    const result = compareSnapshot(committed, emitted);
    expect(result.ok, result.ok ? '' : result.hint).toBe(true);
  });
});
