// SPDX-License-Identifier: Apache-2.0
//
// What a client needs to talk to the relay. Kept apart from discovery.ts (which reads files) so that the
// browser entry can name the type without pulling any Node module into its import graph.
import type { Secret } from '@frapto/api-client';

export interface RelayConnection {
  baseUrl: string;
  token: Secret;
  source: 'env' | 'file';
  mode?: string;
  relayVersion?: string;
  pid?: number;
  warnings: string[];
}
