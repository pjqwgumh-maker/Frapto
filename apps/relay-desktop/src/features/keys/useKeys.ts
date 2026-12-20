// SPDX-License-Identifier: Apache-2.0
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useConnection } from '../../app/connection/useConnectionState';
import { qk } from '../../app/queries/keys';

/** The key list as the server sent it (masked values included, exactly as received). */
export function useKeys() {
  const { client } = useConnection();
  return useQuery({
    queryKey: qk.keys,
    queryFn: ({ signal }) =>
      client ? client.listKeys({ signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
  });
}

/** Reads the list (and the lamps that depend on it) again. */
export function useRefreshKeys(): () => Promise<void> {
  const qc = useQueryClient();
  return useCallback(async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: qk.keys }),
      qc.invalidateQueries({ queryKey: qk.health }),
    ]);
  }, [qc]);
}
