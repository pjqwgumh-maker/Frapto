// SPDX-License-Identifier: Apache-2.0
//
// The Node entry of the streaming chat client. The client itself is in chatCore.ts (shared with the browser
// entry, browser.ts); this file only gives it the transport Node needs by default: `proxyFreeFetch`, which
// talks to the loopback relay with node:http and so ignores any HTTP proxy in the environment.
// Everything else is re-exported unchanged, so `./chat` stays the module the rest of the package imports from.

import { createBackendCore, type ChatBackend, type RelayBackendOptions } from './chatCore';
import type { RelayConnection } from './connection';
import { proxyFreeFetch } from './directFetch';

export * from './chatCore';

export function createRelayBackend(
  initial: RelayConnection,
  opts: RelayBackendOptions = {},
): ChatBackend {
  return createBackendCore(initial, { ...opts, fetch: opts.fetch ?? proxyFreeFetch });
}
