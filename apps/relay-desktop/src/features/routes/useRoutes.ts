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
export function useRouteList() {
  const { client } = useConnection();
  return useQuery({
    queryKey: qk.routes,
    queryFn: ({ signal }) =>
      client ? client.listRoutes({ signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
  });
}

export function useRoutes() {
  const { client } = useConnection();
  const list = useRouteList();
  const health = useHealthDeep();
  // Warnings are advice: when they cannot be read the screen still works without them.
  const config = useQuery({
    queryKey: qk.config,
    queryFn: ({ signal }) =>
      client ? client.getConfig({ signal }) : Promise.reject(new Error('offline')),
    enabled: client !== null,
  });
  // The lint paths index into the config's routes. They only line up with this
  // list when both were read from the same config version; otherwise show none.
  const sameVersion =
    list.data !== undefined && config.data !== undefined && list.data.etag === config.data.etag;
  return {
    list,
    routes: list.data?.routes,
    etag: list.data?.etag,
    health: health.data?.routes,
    providers: health.data?.providers,
    warnings: sameVersion ? (config.data?.warnings ?? []) : [],
  };
}
