// SPDX-License-Identifier: Apache-2.0

export type RelayUnavailableReason =
  | 'not_running'
  | 'unhealthy'
  | 'unsupported_version'
  | 'insecure_url'
  | 'bad_file'
  | 'bad_env'
  | 'not_a_relay';

/**
 * Finer, machine-readable cause for a TUI or `--debug` (never part of the message, never secret):
 * no_file, stale_pid, refused, timeout, status, transport, not_a_relay, version_mismatch.
 */
export type RelayUnavailableDetail =
  | 'no_file'
  | 'stale_pid'
  | 'refused'
  | 'timeout'
  | 'status'
  | 'transport'
  | 'not_a_relay'
  | 'version_mismatch';

/**
 * The relay cannot be used. The message says what to do next and is built
 * only from fixed text: it never contains the token, the contents of
 * relay.json, a path, or the text of a transport error (any of which can
 * quote the request). There is deliberately no `cause`.
 *
 * `searchedDir` (the run directory that was looked in, when relay.json was
 * the source) is a directory, not a secret; it is a field rather than part
 * of the message so that a caller decides whether to show it.
 */
export class RelayUnavailableError extends Error {
  readonly reason: RelayUnavailableReason;
  readonly detail: RelayUnavailableDetail | undefined;
  readonly searchedDir: string | undefined;

  constructor(
    reason: RelayUnavailableReason,
    message: string,
    extra: { detail?: RelayUnavailableDetail; searchedDir?: string } = {},
  ) {
    super(message);
    this.name = 'RelayUnavailableError';
    this.reason = reason;
    this.detail = extra.detail;
    this.searchedDir = extra.searchedDir;
  }
}
