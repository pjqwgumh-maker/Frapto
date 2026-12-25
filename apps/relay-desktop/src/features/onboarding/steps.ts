// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';

export type SetupStep = 'key' | 'provider' | 'route' | 'test';
export const STEPS: readonly SetupStep[] = ['key', 'provider', 'route', 'test'];

/**
 * Where first-run setup stands, read off the server's state. Nothing is stored in the
 * browser: a step is done when the thing it makes exists. `current` is the first step
 * not done, in order. A key is not required: providers for local models or the fake
 * provider have none, and a hand-added provider may use no key, so the key step also
 * counts as done once a provider exists, or when the user skipped it on purpose.
 */
export function setupProgress(args: {
  keys: readonly Schemas['Key'][];
  providers: readonly Schemas['ProviderView'][];
  routes: readonly Schemas['Route'][];
  logs: readonly Schemas['RequestLog'][];
  /** The user said the provider needs no key (memory only, never stored). */
  keySkipped?: boolean;
}): { current: SetupStep | 'done'; done: SetupStep[] } {
  const has: Record<SetupStep, boolean> = {
    key: args.keys.length > 0 || args.providers.length > 0 || args.keySkipped === true,
    provider: args.providers.length > 0,
    route: args.routes.length > 0,
    test: args.logs.length > 0,
  };
  const done = STEPS.filter((s) => has[s]);
  const current = STEPS.find((s) => !has[s]) ?? 'done';
  return { current, done };
}
