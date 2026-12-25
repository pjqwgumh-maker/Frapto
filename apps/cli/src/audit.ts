// SPDX-License-Identifier: Apache-2.0
//
// The record of what the permission engine decided: one JSON line per decision in <data>/audit.log.
//  - the engine hands over fixed text only (tool name, decision, the reason, the mode), never a command, a path or
//    file content; the line still passes the redactor and JSON escaping, so a line is one line
//  - private: the directory 0700, the file 0600, opened without following a link
//  - bounded: past `maxBytes` the file moves to audit.log.1 (one generation) and a new one starts
//  - best effort: a log that cannot be written never stops the agent
import type { AuditEntry, Redactor } from '@frapto/agent-core';
import {
  constants,
  closeSync,
  fstatSync,
  fchmodSync,
  mkdirSync,
  openSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

export const AUDIT_MAX_BYTES = 256 * 1024;
const MAX_FIELD = 200;

export interface AuditLogOptions {
  file: string;
  /** The session the decisions belong to, when there is one (read at each write: it exists only once the session does). */
  session: () => string | undefined;
  redact: Redactor;
  maxBytes?: number;
  now?: () => Date;
}

export function openAuditLog(o: AuditLogOptions): (e: AuditEntry) => void {
  const max = o.maxBytes ?? AUDIT_MAX_BYTES;
  const now = o.now ?? ((): Date => new Date());
  const clip = (s: unknown): string => o.redact(String(s)).slice(0, MAX_FIELD);

  const openFile = (): number => {
    const fd = openSync(
      o.file,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error('not a regular file');
      if ((st.mode & 0o077) !== 0) fchmodSync(fd, 0o600);
      return fd;
    } catch (e) {
      closeSync(fd);
      throw e;
    }
  };

  return (e: AuditEntry): void => {
    try {
      const line =
        JSON.stringify({
          ts: now().toISOString(),
          session: o.session() ?? null,
          tool: clip(e.tool),
          decision: clip(e.decision),
          cause: clip(e.cause),
          mode: clip(e.mode),
          tainted: e.tainted === true,
        }) + '\n';
      mkdirSync(dirname(o.file), { recursive: true, mode: 0o700 });
      let fd = openFile();
      try {
        if (fstatSync(fd).size >= max) {
          closeSync(fd);
          fd = -1;
          renameSync(o.file, `${o.file}.1`);
          fd = openFile();
        }
        writeSync(fd, line);
      } finally {
        if (fd >= 0) closeSync(fd);
      }
    } catch {
      /* best effort */
    }
  };
}
