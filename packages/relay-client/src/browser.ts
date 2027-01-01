// SPDX-License-Identifier: Apache-2.0
//
// The browser-safe entry of @frapto/relay-client (`@frapto/relay-client/browser`), for a WebView.
//
// It has the same streaming chat client as the Node entry, but no Node module anywhere in its import graph
// (node:http, node:fs, Buffer, process) and no discovery: the caller hands over the connection and the
// `fetch` to use. The Node entry's default transport (`proxyFreeFetch`) is deliberately not available here, so
// a missing `fetch` is an error instead of a silent fall back to something that cannot run in a WebView.
// browser.test.ts walks the import graph to keep it that way.

import { createBackendCore, type ChatBackend, type RelayBackendOptions } from './chatCore';
import type { RelayConnection } from './connection';

export {
  carriesToken,
  DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  MAX_TIMER_MS,
  safeText,
  type ChatBackend,
  type ChatEvent,
  type ChatLimits,
  type ChatMessage,
  type ChatRequest,
  type RelayBackendOptions,
  type RelayMeta,
  type Usage,
} from './chatCore';
export type { RelayConnection } from './connection';
export { RelayHttpError, RelayNetworkError, StreamInterrupted, type RelayAttempt } from './errors';

export function createRelayBackend(
  initial: Pick<RelayConnection, 'baseUrl' | 'token'>,
  opts: RelayBackendOptions & { fetch: typeof fetch },
): ChatBackend {
  if (typeof (opts as { fetch?: unknown } | undefined)?.fetch !== 'function') {
    throw new TypeError('createRelayBackend (browser) needs an injected fetch');
  }
  // The core reads only `baseUrl` and `token`; `source` and `warnings` complete the shared type.
  return createBackendCore(
    { baseUrl: initial.baseUrl, token: initial.token, source: 'env', warnings: [] },
    opts,
  );
}
