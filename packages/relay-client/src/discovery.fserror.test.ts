// SPDX-License-Identifier: Apache-2.0
// A failure after open() (EIO and the like) must still surface as a RelayUnavailableError with fixed text.
import { describe, expect, it, vi } from 'vitest';

const SENTINEL = 'frl_SENTINELtokenValue0123456789abcdefghijklmnopqrstuv';

vi.mock('node:fs/promises', () => ({
  open: async () => ({
    stat: async () => {
      throw Object.assign(new Error(`EIO: i/o error, fstat '/secret/${SENTINEL}'`), {
        code: 'EIO',
      });
    },
    read: async () => {
      throw new Error('unreachable');
    },
    close: async () => undefined,
  }),
}));

describe('discoverRelay: errors after open', () => {
  it('maps an fstat failure to bad_file without quoting it', async () => {
    const { discoverRelay } = await import('./discovery');
    const { RelayUnavailableError } = await import('./errors');
    const err = await discoverRelay({
      env: { FRAPTO_HOME: '/tmp/frapto-fs-error-test' },
      platform: 'linux',
      home: '/h',
      fetch: async () => {
        throw new Error('no request expected');
      },
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RelayUnavailableError);
    expect((err as InstanceType<typeof RelayUnavailableError>).reason).toBe('bad_file');
    expect((err as Error).message).not.toContain(SENTINEL);
    expect((err as Error).message).not.toContain('/secret');
  });
});
