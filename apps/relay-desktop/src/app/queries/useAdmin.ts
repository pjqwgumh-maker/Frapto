// SPDX-License-Identifier: Apache-2.0
import { useQuery } from '@tanstack/react-query';
import { useConnection } from '../connection/useConnectionState';
import { qk } from './keys';

/** Deep health: providers, keys, routes, breaker state, config sync. */
export function useHealthDeep() {
  const { client } = useConnection();
  return useQuery({
    queryKey: qk.healthDeep,
    queryFn: ({ signal }) =>
      client ? client.healthDeep({ signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
  });
}

/** The newest requests; the rack lamp for Logs is their failure rate. */
export function useRecentLogs(limit = 50) {
  const { client } = useConnection();
  return useQuery({
    queryKey: qk.logsRecent(limit),
    queryFn: ({ signal }) =>
      client ? client.listLogs({ limit, signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
  });
}
