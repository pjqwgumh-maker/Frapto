// SPDX-License-Identifier: Apache-2.0
/**
 * How a request that was waiting for a person ended without the server's word: `expired` (the time ran out and it was
 * rejected), `answered` (the person answered, and the server never confirmed it: the outcome is not known), `withdrawn`
 * (somebody else ended it: the server, a stop, a lost connection).
 */
export type Ending = 'expired' | 'answered' | 'withdrawn';
