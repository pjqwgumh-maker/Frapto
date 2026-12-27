// SPDX-License-Identifier: Apache-2.0
import type { AdminClient } from '@frapto/api-client';

/**
 * Everything the assistant may call on the relay: reads, a dry-run simulate, and chat.
 * Writers (put, create, delete, enable, disable, test, validate, diff) are not in the
 * type and not on the object `createAssistantPort` returns, so no assistant code can
 * reach one even by a cast. ESLint (`no-restricted-syntax`) also rejects their names here.
 */
export const ASSISTANT_PORT_METHODS = [
  'getConfig',
  'getConfigToml',
  'listRoutes',
  'listProviders',
  'listKeys',
  'healthDeep',
  'listLogs',
  'getLog',
  'simulateRoute',
  'chat',
] as const;

export type AssistantPort = Pick<AdminClient, (typeof ASSISTANT_PORT_METHODS)[number]>;

/** A frozen object holding only the allowed methods of `client`. */
export function createAssistantPort(client: AdminClient): AssistantPort {
  const port: Record<string, unknown> = {};
  for (const name of ASSISTANT_PORT_METHODS) {
    const fn = client[name] as unknown;
    if (typeof fn !== 'function') throw new TypeError(`AdminClient lacks ${name}`);
    port[name] = (fn as (...a: unknown[]) => unknown).bind(client);
  }
  return Object.freeze(port) as AssistantPort;
}
