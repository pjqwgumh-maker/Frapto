// SPDX-License-Identifier: Apache-2.0

/**
 * Why a session could not be opened, listed or written. The messages are written for a person and carry no
 * content from the session file (a file may have been edited), only fixed text and, where it helps, a file name.
 *  - invalid_id: the id is not `s_` and sixteen base32 characters (nor `latest`)
 *  - not_found: no such session in THIS project
 *  - unsafe: a link, a pipe, a hard link, a file of another user, a directory that is not ours
 *  - unsupported_version / corrupt / wrong_project / too_large: the file cannot be used as it is
 *  - in_use: another frapto process is writing this session
 *  - io: the disk refused; a writer that had one stays broken (fail closed)
 *  - bad_record / closed: misuse of the writer
 */
export type SessionErrorCode =
  | 'invalid_id'
  | 'not_found'
  | 'unsafe'
  | 'unsupported_version'
  | 'corrupt'
  | 'wrong_project'
  | 'too_large'
  | 'in_use'
  | 'io'
  | 'bad_record'
  | 'closed';

export class SessionError extends Error {
  readonly code: SessionErrorCode;
  constructor(code: SessionErrorCode, message: string) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}
