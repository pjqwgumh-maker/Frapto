// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';

/**
 * The name of a project's directory under `<data>/sessions/`: the first 16 hex digits of the SHA-256 of the
 * project's REAL root path (the caller resolves symbolic links first, so two ways of naming one directory share
 * their sessions). Sixteen digits only tell projects apart; nothing here is a secret.
 */
export function projectHash(realRoot: string): string {
  if (typeof realRoot !== 'string' || realRoot === '') {
    throw new TypeError('projectHash: the root must be a non-empty string');
  }
  return createHash('sha256').update(realRoot, 'utf8').digest('hex').slice(0, 16);
}
