// SPDX-License-Identifier: Apache-2.0
//
// What a token count that a provider (or a summariser) reports must look like before the loop believes it. One
// place, so that the session budget, the compaction record, the events and the trigger all see the same number.
// No imports: `loop.ts` and the context modules both use this.

/**
 * The largest count taken as real, for one model call (a request or its answer). The context window may be at most
 * 2,000,000 tokens (`MAX_WINDOW_TOKENS` in settings.ts) and the fixed instructions of a request add a little, so a
 * larger number is a lie or a bug, and so it is everywhere: when a reply reports it, when a summariser reports it, when
 * a compaction or a usage record is written, and when a session file is read back. One bound, so that what the loop
 * counted live and what a resume counts are the same number.
 */
export const MAX_REPORTED_TOKENS = 2_100_000;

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
