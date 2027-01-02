// SPDX-License-Identifier: Apache-2.0
// The one place the coding screen reaches the app-server client. Only the browser-safe main entry of
// @frapto/app-server-client is imported (ESLint and boundary.test.ts enforce it). The Transport is the Tauri
// one (tauriTransport.ts); everything above it is the client as it is.
import { AppServerClient, type ClientOptions } from '@frapto/app-server-client';
import { MAX_SEND_TEXT_BYTES } from '@frapto/app-server-protocol';
import { CodingError } from './errors';
import { createTauriTransport, type TauriTransportDeps } from './tauriTransport';

export { AppServerClient, MAX_SEND_TEXT_BYTES };

/**
 * Starts the child (through the shell) and performs `initialize`. `onApprovalRequest` is required, by type and
 * at run time: there is no default that could answer an approval. A failure closes the child again; nothing is
 * retried here (a second start would be a second process, and a repeated request may repeat its effect).
 */
export async function connectAppServer(
  deps: TauriTransportDeps,
  opts: ClientOptions,
): Promise<AppServerClient> {
  if (typeof (opts as Partial<ClientOptions> | undefined)?.onApprovalRequest !== 'function') {
    throw new CodingError('refused');
  }
  const transport = await createTauriTransport(deps);
  try {
    return await AppServerClient.connect(transport, opts);
  } catch (e) {
    transport.close();
    throw e;
  }
}
