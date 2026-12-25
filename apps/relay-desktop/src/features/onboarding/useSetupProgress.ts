// SPDX-License-Identifier: Apache-2.0
import { useRecentLogs } from '../../app/queries/useAdmin';
import { useKeys } from '../keys/useKeys';
import { useProviders } from '../providers/useProviders';
import { useRouteList } from '../routes/useRoutes';
import { setupProgress } from './steps';
import { useSetupState } from './setupStore';

/**
 * Setup progress from four ordinary reads. They are the same queries the other screens
 * use, so the event stream keeps them fresh and nothing is stored on this side.
 */
export function useSetupProgress() {
  const keys = useKeys();
  const providers = useProviders();
  const routes = useRouteList();
  const logs = useRecentLogs(1);
  const [setup, setSetup] = useSetupState();
  const all = [keys, providers, routes, logs];
  return {
    loading: all.some((q) => q.isPending),
    failed: all.some((q) => q.isError && q.data === undefined),
    /** The first read that failed, so the screen can tell a broken config file from the rest. */
    error: all.find((q) => q.isError && q.data === undefined)?.error,
    retry: () => all.forEach((q) => void (q.isError ? q.refetch() : undefined)),
    skipped: setup.keySkipped && (keys.data?.keys.length ?? 0) === 0,
    skipKey: () => setSetup({ keySkipped: true }),
    progress: setupProgress({
      keySkipped: setup.keySkipped,
      keys: keys.data?.keys ?? [],
      providers: providers.data?.providers ?? [],
      routes: routes.data?.routes ?? [],
      logs: logs.data?.requests ?? [],
    }),
  };
}
