// SPDX-License-Identifier: Apache-2.0
//
// What a token count that a provider (or a summariser) reports must look like before the loop believes it. One
// place, so that the session budget, the compaction record, the events and the trigger all see the same number.
// No imports: `loop.ts` and the context modules both use this.

/** The largest count taken as real. A model call does not weigh a billion tokens; a larger number is a lie or a bug. */
export const MAX_REPORTED_TOKENS = 1_000_000_000;

/**
 * A reported prompt size below this share of the loop's own estimate of the same request is not believed: a count
 * of zero (some gateways send it for a stream) or a few tokens for a request that carries pages of text would
 * otherwise hide the whole history from the trigger.
 */
export const MIN_PLAUSIBLE_PROMPT_SHARE = 0.25;

/** A whole, non-negative number of tokens that is not absurd (no NaN, no Infinity, no fraction, no negative). */
export function isSaneCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX_REPORTED_TOKENS;
}

/** A prompt size worth giving to the meter, given what the loop itself estimated for the same request. */
export function isPlausiblePromptSize(reported: number, estimate: number): boolean {
  return isSaneCount(reported) && reported > 0 && reported >= MIN_PLAUSIBLE_PROMPT_SHARE * estimate;
}
