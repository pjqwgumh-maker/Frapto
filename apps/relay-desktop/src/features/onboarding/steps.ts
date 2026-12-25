// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';

export type SetupStep = 'key' | 'provider' | 'route' | 'test';
export const STEPS: readonly SetupStep[] = ['key', 'provider', 'route', 'test'];

/**
 * Where first-run setup stands, read off the server's state. Nothing is stored in the
 * browser: a step is done when the thing it makes exists. `current` is the first step
 * not done, in order.
 */
export function setupProgress(args: {
  keys: readonly Schemas['Key'][];
  providers: readonly Schemas['ProviderView'][];
  routes: readonly Schemas['Route'][];
  logs: readonly Schemas['RequestLog'][];
}): { current: SetupStep | 'done'; done: SetupStep[] } {
  const has: Record<SetupStep, boolean> = {
    key: args.keys.length > 0,
    provider: args.providers.length > 0,
    route: args.routes.length > 0,
    test: args.logs.length > 0,
  };
  const done = STEPS.filter((s) => has[s]);
  const current = STEPS.find((s) => !has[s]) ?? 'done';
  return { current, done };
}
