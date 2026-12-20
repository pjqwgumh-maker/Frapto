// SPDX-License-Identifier: Apache-2.0
import { useQuery } from '@tanstack/react-query';
import { useConnection } from '../../app/connection/useConnectionState';
import { qk } from '../../app/queries/keys';
import { useHealthDeep } from '../../app/queries/useAdmin';

/**
 * Everything the read-only patchbay needs: the routes (with the ETag they were
 * read at, for the editor in the next step), the breaker and key state per
 * target, and the config's lint warnings.
 */
export function useRoutes() {
  const { client } = useConnection();
  const list = useQuery({
    queryKey: qk.routes,
    queryFn: ({ signal }) =>
      client ? client.listRoutes({ signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
  });
  const health = useHealthDeep();
  // Warnings are advice: when they cannot be read the screen still works without them.
  const config = useQuery({
    queryKey: qk.config,
    queryFn: ({ signal }) =>
      client ? client.getConfig({ signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
  });
  return {
    list,
    routes: list.data?.routes,
    etag: list.data?.etag,
    health: health.data?.routes,
    warnings: config.data?.warnings ?? [],
  };
}
