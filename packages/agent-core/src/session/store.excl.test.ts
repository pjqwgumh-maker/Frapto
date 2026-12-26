// SPDX-License-Identifier: Apache-2.0
//
// A new session never reuses an id that already has a file (O_EXCL). With a random id that is a one-in-2^80 event,
// so the test makes the random source repeat: the second session must get another id and the first file must be
// left exactly as it was.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixed = vi.hoisted(() => ({ repeat: 0 }));
vi.mock('node:crypto', async (orig) => {
  const real = await orig<typeof import('node:crypto')>();
  return {
    ...real,
    randomBytes: (n: number): Buffer =>
      fixed.repeat > 0 && n === 10 && fixed.repeat-- > 0
        ? Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        : real.randomBytes(n),
  };
});

const { SessionWriter } = await import('./store.js');
const { projectHash } = await import('./projectHash.js');
const { createRedactor } = await import('../redact.js');

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-excl-')));
  mkdirSync(join(base, 'data'));
  mkdirSync(join(base, 'proj'));
});
afterEach(() => {
  fixed.repeat = 0;
  rmSync(base, { recursive: true, force: true });
});

const open = (): ReturnType<typeof SessionWriter.create> =>
  SessionWriter.create({
    dataDir: join(base, 'data'),
    root: join(base, 'proj'),
    route: 'frapto/auto',
    approval: 'suggest',
    cliVersion: '0.0.0-test',
    redact: createRedactor([]),
  });

describe('SessionWriter.create: O_EXCL', () => {
  it.skipIf(process.platform === 'win32')(
    'an id that already has a file is skipped, the file is not touched',
    async () => {
      fixed.repeat = 2; // the first session and the first try of the second one draw the same id
      const first = await open();
      const dir = join(base, 'data', 'sessions', projectHash(join(base, 'proj')));
      const file = join(dir, `${first.id}.jsonl`);
      const before = readFileSync(file, 'utf8');
      first.close(); // its lock is released; only the file is left in the way
      const second = await open();
      expect(second.id).not.toBe(first.id);
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(
        readdirSync(dir)
          .filter((f) => f.endsWith('.jsonl'))
          .sort(),
      ).toEqual([`${first.id}.jsonl`, `${second.id}.jsonl`].sort());
      second.close();
    },
  );
});
