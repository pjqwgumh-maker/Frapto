// SPDX-License-Identifier: Apache-2.0
import type { RelayEvent } from '@frapto/api-client';
import type { QueryKey } from '@tanstack/react-query';
import { qk } from '../queries/keys';

/** Which cached queries an event makes stale. Pure, so the table is testable. */
export function invalidationsFor(e: RelayEvent): QueryKey[] {
  switch (e.type) {
    case 'request.completed':
      return [qk.logs, qk.health];
    case 'key.state_changed':
      return [qk.keys, qk.health];
    case 'breaker.changed':
      return [qk.health];
    case 'config.reloaded':
      return [qk.config, qk.providers, qk.routes, qk.keys, qk.health];
    case 'job.updated':
      return [];
  }
}
