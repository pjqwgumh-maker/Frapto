// SPDX-License-Identifier: Apache-2.0
import { useRecentLogs } from '../../app/queries/useAdmin';
import { useKeys } from '../keys/useKeys';
import { useProviders } from '../providers/useProviders';
import { useRouteList } from '../routes/useRoutes';
import { setupProgress } from './steps';

/**
 * Setup progress from four ordinary reads. They are the same queries the other screens
 * use, so the event stream keeps them fresh and nothing is stored on this side.
 */
export function useSetupProgress() {
  const keys = useKeys();
  const providers = useProviders();
  const routes = useRouteList();
  const logs = useRecentLogs(1);
  const all = [keys, providers, routes, logs];
  return {
    loading: all.some((q) => q.isPending),
    failed: all.some((q) => q.isError && q.data === undefined),
    retry: () => all.forEach((q) => void (q.isError ? q.refetch() : undefined)),
    progress: setupProgress({
      keys: keys.data?.keys ?? [],
      providers: providers.data?.providers ?? [],
      routes: routes.data?.routes ?? [],
      logs: logs.data?.requests ?? [],
    }),
  };
}
