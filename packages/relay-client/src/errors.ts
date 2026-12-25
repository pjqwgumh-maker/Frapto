// SPDX-License-Identifier: Apache-2.0

export type RelayUnavailableReason =
  'not_running' | 'unhealthy' | 'unsupported_version' | 'insecure_url' | 'bad_file' | 'bad_env';

/**
 * The relay cannot be used. The message says what to do next and is built
 * only from fixed text: it never contains the token, the contents of
 * relay.json, a full path, or the text of a transport error (any of which
 * can quote the request). There is deliberately no `cause`.
 */
export class RelayUnavailableError extends Error {
  readonly reason: RelayUnavailableReason;

  constructor(reason: RelayUnavailableReason, message: string) {
    super(message);
    this.name = 'RelayUnavailableError';
    this.reason = reason;
  }
}
