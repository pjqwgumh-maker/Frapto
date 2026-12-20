// SPDX-License-Identifier: Apache-2.0

const k = (...parts: (string | number)[]): (string | number)[] => parts;

/**
 * Query keys. They name data, never connections: no URL, no token, no value
 * the user typed. Prefix matching is deliberate: invalidating `health` also
 * invalidates `health/deep`.
 */
export const qk = {
  health: k('health'),
  healthDeep: k('health', 'deep'),
  config: k('config'),
  providers: k('providers'),
  routes: k('routes'),
  keys: k('keys'),
  logs: k('logs'),
  logsRecent: (limit: number) => k('logs', 'recent', limit),
};
