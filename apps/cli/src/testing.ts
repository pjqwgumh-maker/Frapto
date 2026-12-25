// SPDX-License-Identifier: Apache-2.0
//
// Shared by the tests of this package (and Task 15/16): a throw-away FRAPTO_HOME, workspace and user home with a
// fake relay announced in `relay.json`. Nothing here is imported by the shipped program.
import { startFakeRelay, makeTempDir, type FakeRelay } from '@frapto/relay-testkit';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CliArgs } from './args.ts';

export interface Harness {
  relay: FakeRelay;
  /** FRAPTO_HOME */
  fraptoHome: string;
  /** The project directory (real path). */
  workspace: string;
  /** Stands in for the user's home directory. */
  userHome: string;
  env: Record<string, string>;
  args: (over?: Partial<CliArgs>) => CliArgs;
  cleanup(): Promise<void>;
}

export const baseArgs = (over: Partial<CliArgs> = {}): CliArgs => ({
  mode: 'print',
  outputFormat: 'text',
  noSession: false,
  verbose: false,
  debug: false,
  prompt: 'hello',
  ...over,
});

export async function startHarness(o: { discovery?: boolean } = {}): Promise<Harness> {
  const base = realpathSync(makeTempDir('frapto-cli-test-'));
  const fraptoHome = join(base, 'frapto-home');
  const workspace = join(base, 'project');
  const userHome = join(base, 'user-home');
  for (const d of [fraptoHome, workspace, userHome]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const relay = await startFakeRelay();
  if (o.discovery !== false) relay.writeDiscovery(fraptoHome);
  return {
    relay,
    fraptoHome,
    workspace,
    userHome,
    env: { FRAPTO_HOME: fraptoHome, LANG: 'en_US.UTF-8' },
    args: (over) => baseArgs(over),
    async cleanup() {
      await relay.stop();
      rmSync(base, { recursive: true, force: true });
    },
  };
}
