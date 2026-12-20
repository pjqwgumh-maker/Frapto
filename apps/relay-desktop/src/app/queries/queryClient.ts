// SPDX-License-Identifier: Apache-2.0
import { QueryClient } from '@tanstack/react-query';

/**
 * The server is the source of truth; WebSocket events invalidate the cache.
 * A failed refetch keeps the previous data (TanStack's default), which is what
 * the "stale" display relies on.
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { staleTime: 5_000, retry: 1, retryDelay: 1_000, refetchOnWindowFocus: true },
    },
  });
}
