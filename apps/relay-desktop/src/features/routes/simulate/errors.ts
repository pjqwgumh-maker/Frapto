// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError } from '@frapto/api-client';

/** What the screen may say about a failure: a fixed word per cause. Nothing the relay wrote is kept. */
export type SimulateErrorType =
  | 'invalid_input'
  | 'bad_request'
  | 'unauthorized'
  | 'not_found'
  | 'unavailable'
  | 'unreachable'
  | 'unexpected';

export const SIMULATE_ERROR_I18N: Readonly<Record<SimulateErrorType, string>> = {
  invalid_input: 'routes.simulate.error.invalid_input',
  bad_request: 'routes.simulate.error.bad_request',
  unauthorized: 'routes.simulate.error.unauthorized',
  not_found: 'routes.simulate.error.not_found',
  unavailable: 'routes.simulate.error.unavailable',
  unreachable: 'routes.simulate.error.unreachable',
  unexpected: 'routes.simulate.error.unexpected',
};

const BY_STATUS: ReadonlyMap<number, SimulateErrorType> = new Map([
  [400, 'bad_request'],
  [401, 'unauthorized'],
  [403, 'unauthorized'],
  [404, 'not_found'],
  [503, 'unavailable'],
  // A gateway error or a timeout: no answer came. A dry run changes nothing, so whether the relay
  // finished does not matter and trying again is safe.
  [502, 'unreachable'],
  [504, 'unreachable'],
]);

/** By HTTP status only: the relay's `type` and message are never read. Total. */
export function simulateErrorType(e: unknown): SimulateErrorType {
  if (e instanceof AdminApiError) return BY_STATUS.get(e.status) ?? 'unexpected';
  if (e instanceof NetworkError) return 'unreachable';
  return 'unexpected';
}
