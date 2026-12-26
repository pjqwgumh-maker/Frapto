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

/**
 * The most one summariser call can plausibly have cost, from what the settings allow (`MAX_WINDOW_TOKENS` in
 * settings.ts is 2,000,000): the request is at most a window of text plus the fixed instructions, the answer at most
 * a window. A cost on a compaction record above this was not written by the loop (a damaged or edited file); a
 * resumed session that believed it would be over its token budget for good.
 */
export const MAX_SUMMARY_CALL_PROMPT_TOKENS = 2_100_000;
export const MAX_SUMMARY_CALL_COMPLETION_TOKENS = 2_000_000;

/** True when both counts are whole, sane numbers and no larger than one summariser call can be. */
export function isPlausibleSummaryCost(prompt: unknown, completion: unknown): boolean {
  return (
    isSaneCount(prompt) &&
    isSaneCount(completion) &&
    prompt <= MAX_SUMMARY_CALL_PROMPT_TOKENS &&
    completion <= MAX_SUMMARY_CALL_COMPLETION_TOKENS
  );
}
