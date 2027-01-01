// SPDX-License-Identifier: Apache-2.0

/**
 * Why an attempt was not the first choice. A closed set: the relay's list is open (a newer relay may
 * say something this app has not heard of), so whatever it sends is mapped to one of these and the
 * original text is dropped.
 */
export type ReasonCode =
  | 'circuit_open'
  | 'all_keys_disabled'
  | 'no_available_key'
  | 'cooling_down'
  | 'budget_exceeded'
  | 'unknown';

/** The sentence for each code (en / ja both hold every key). */
export const REASON_I18N: Readonly<Record<ReasonCode, string>> = {
  circuit_open: 'routes.simulate.reason.circuit_open',
  all_keys_disabled: 'routes.simulate.reason.all_keys_disabled',
  no_available_key: 'routes.simulate.reason.no_available_key',
  cooling_down: 'routes.simulate.reason.cooling_down',
  budget_exceeded: 'routes.simulate.reason.budget_exceeded',
  unknown: 'routes.simulate.reason.unknown',
};

// A Map, not an object: "__proto__" and "constructor" are not words of the relay.
const KNOWN: ReadonlyMap<string, ReasonCode> = new Map([
  ['circuit_open', 'circuit_open'],
  ['all_keys_disabled', 'all_keys_disabled'],
  ['no_available_key', 'no_available_key'],
  ['cooling_down', 'cooling_down'],
  ['budget_exceeded', 'budget_exceeded'],
]);

/** Exact match only (no trimming, no case folding); everything else is `unknown`. */
export function reasonOf(raw: unknown): ReasonCode {
  return (typeof raw === 'string' ? KNOWN.get(raw) : undefined) ?? 'unknown';
}

/** A few words for the board and the list, where the whole sentence of `REASON_I18N` does not fit. */
export const REASON_SHORT_I18N: Readonly<Record<ReasonCode, string>> = {
  circuit_open: 'routes.simulate.short.circuit_open',
  all_keys_disabled: 'routes.simulate.short.all_keys_disabled',
  no_available_key: 'routes.simulate.short.no_available_key',
  cooling_down: 'routes.simulate.short.cooling_down',
  budget_exceeded: 'routes.simulate.short.budget_exceeded',
  unknown: 'routes.simulate.short.unknown',
};
