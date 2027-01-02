// SPDX-License-Identifier: Apache-2.0
//
// From a code to a fixed sentence. What the relay, a provider or the model wrote (an error message, a
// fallback note, a route name in a failure) is peer text and is never shown as it is: the screen asks for
// the catalogue key of the CODE instead. Every function here is total: anything it does not recognise,
// including a hostile value, reads as the generic sentence ("unexpected error", "other reason"), never as
// its own text. The keys are written out as literals so that i18n/coverage.test.ts sees every one of them.

import type { TFunction } from 'i18next';
import type { ErrorCode } from '../chat/errors';
import type { FallbackReason } from '../chat/stamp';
import type { TurnStatus } from '../chat/turn';
import type { EntryStatus, StoreErrorCode } from '../store/types';
import type { StampLabels } from '../ui/Stamp';

// Object.hasOwn: `constructor`, `__proto__` and `toString` are not codes.
function pick<K extends string>(table: Record<K, string>, code: unknown, fallback: string): string {
  return typeof code === 'string' && Object.hasOwn(table, code) ? table[code as K] : fallback;
}

const ERROR_KEYS: Record<ErrorCode, string> = {
  auth: 'error.auth',
  no_route: 'error.no_route',
  rate_limited: 'error.rate_limited',
  too_large: 'error.too_large',
  upstream: 'error.upstream',
  unavailable: 'error.unavailable',
  interrupted: 'error.interrupted',
  timeout: 'error.timeout',
  unexpected: 'error.unexpected',
};

/** The sentence for an error code of the chat path. An unknown code is "unexpected error". */
export function errorKey(code: ErrorCode | undefined): string {
  return pick(ERROR_KEYS, code, 'error.unexpected');
}

/** Said next to any answer whose result is not known (504, 408, 502, a dropped connection, a cut stream). */
export function unknownOutcomeKey(): string {
  return 'error.unknown_outcome';
}

const STORE_ERROR_KEYS: Record<StoreErrorCode, string> = {
  invalid: 'error.store_invalid',
  too_large: 'error.store_too_large',
  limit: 'error.store_limit',
  not_found: 'error.store_not_found',
  store_full: 'error.store_full',
  io: 'error.store_io',
};

export function storeErrorKey(code: StoreErrorCode | undefined): string {
  return pick(STORE_ERROR_KEYS, code, 'error.unexpected');
}

const FALLBACK_KEYS: Record<FallbackReason, string> = {
  rate_limited: 'fallback.rate_limited',
  timeout: 'fallback.timeout',
  upstream_error: 'fallback.upstream_error',
  unavailable: 'fallback.unavailable',
  other: 'fallback.other',
};

/** The phrase for why a fallback happened. An unknown reason is "other reason". */
export function fallbackKey(reason: FallbackReason | undefined): string {
  return pick(FALLBACK_KEYS, reason, 'fallback.other');
}

const CORD_KEYS: Record<TurnStatus | EntryStatus, string> = {
  idle: 'cord.idle',
  waiting: 'cord.waiting',
  streaming: 'cord.streaming',
  pending: 'cord.pending',
  complete: 'cord.complete',
  partial: 'cord.partial',
  stopped: 'cord.stopped',
  failed: 'cord.failed',
  unknown: 'cord.unknown',
};

/** The word that goes with the cord's drawing (the state is never only a shape or a colour). */
export function cordKey(state: TurnStatus | EntryStatus): string {
  return pick(CORD_KEYS, state, 'cord.unknown');
}

/** The words `ui/Stamp` needs. `t` is the catalogue's translate function, so the language is its own. */
export function buildStampLabels(t: TFunction): StampLabels {
  return {
    route: t('stamp.route'),
    target: t('stamp.target'),
    attempts: (n) => (n === 1 ? t('stamp.attemptsOne') : t('stamp.attemptsMany', { count: n })),
    elapsed: (seconds) => t('stamp.elapsed', { seconds }),
    fallback: {
      rate_limited: t(fallbackKey('rate_limited')),
      timeout: t(fallbackKey('timeout')),
      upstream_error: t(fallbackKey('upstream_error')),
      unavailable: t(fallbackKey('unavailable')),
      other: t(fallbackKey('other')),
    },
  };
}
