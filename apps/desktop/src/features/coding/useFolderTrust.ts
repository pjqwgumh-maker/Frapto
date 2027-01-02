// SPDX-License-Identifier: Apache-2.0
//
// Reads whether the server is reading the chosen folder's own settings files (`trust.get`, plan D8). Read only: this
// file asks, it never grants (the shell refuses `trust.grant` in any case). One request per folder; an answer that
// comes after the folder was changed is dropped. A failure is a fixed state, and what is said then is that the files
// are treated as not read, which is the careful side.
import { useEffect, useState } from 'react';
import { readTrust, type TrustView } from './TrustNote';

export type TrustStatus =
  { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; view: TrustView };

/** `trustGet` must be the same function from one render to the next (memoised by the caller), or it asks again. */
export function useFolderTrust(
  trustGet: ((p: { cwd: string }) => Promise<unknown>) | null,
  cwd: string | undefined,
): TrustStatus {
  const [status, setStatus] = useState<TrustStatus>({ kind: 'loading' });
  useEffect(() => {
    let current = true;
    setStatus({ kind: 'loading' });
    if (trustGet === null || cwd === undefined) return;
    trustGet({ cwd }).then(
      (r) => {
        if (current) setStatus({ kind: 'ready', view: readTrust(r) });
      },
      () => {
        if (current) setStatus({ kind: 'failed' });
      },
    );
    return () => {
      current = false;
    };
  }, [trustGet, cwd]);
  return status;
}
