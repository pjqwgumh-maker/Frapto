// SPDX-License-Identifier: Apache-2.0
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useConnection } from '../../app/connection/useConnectionState';
import { qk } from '../../app/queries/keys';

/** The provider list with the config's ETag it was read at. */
export function useProviders() {
  const { client } = useConnection();
  return useQuery({
    queryKey: qk.providers,
    queryFn: ({ signal }) =>
      client ? client.listProviders({ signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
  });
}

/** Reads the list again, and the lamps and route data that depend on it. */
export function useRefreshProviders(): () => Promise<void> {
  const qc = useQueryClient();
  return useCallback(async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: qk.providers }),
      qc.invalidateQueries({ queryKey: qk.health }),
      qc.invalidateQueries({ queryKey: qk.config }),
    ]);
  }, [qc]);
}
