// SPDX-License-Identifier: Apache-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest';

const shells = vi.fn();
const servers = vi.fn();
vi.mock('@frapto/agent-core', () => ({
  killActiveShellGroups: () => shells(),
  killActiveServerGroups: () => servers(),
}));

const { killEveryChild } = await import('./exit.ts');

beforeEach(() => {
  shells.mockReset();
  servers.mockReset();
});

describe('killEveryChild', () => {
  it('ends the shell command groups and the MCP server groups', () => {
    killEveryChild();
    expect(shells).toHaveBeenCalledTimes(1);
    expect(servers).toHaveBeenCalledTimes(1);
  });

  it('ends the servers even when ending the shell commands throws, and does not hide the throw', () => {
    shells.mockImplementation(() => {
      throw new Error('shell kill failed');
    });
    expect(() => killEveryChild()).toThrow('shell kill failed');
    expect(servers).toHaveBeenCalledTimes(1);
  });

  it('can be called again (a handler may run twice)', () => {
    killEveryChild();
    killEveryChild();
    expect(servers).toHaveBeenCalledTimes(2);
  });
});
