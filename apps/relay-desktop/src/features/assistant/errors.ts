// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError } from '@frapto/api-client';

/**
 * What the panel may say about a failure. A fixed vocabulary: nothing the relay, an upstream or the
 * model wrote (a message, a status text, a body) is ever part of it. The panel maps each code to a
 * translated sentence.
 */
export type AssistantErrorCode =
  'no_route' | 'unauthorized' | 'unreachable' | 'rate_limited' | 'bad_reply' | 'unexpected';

/** By HTTP status: the only part of an answer that is read besides `type`. */
const BY_STATUS: Readonly<Record<number, AssistantErrorCode>> = {
  401: 'unauthorized',
  403: 'unauthorized',
  429: 'rate_limited',
  502: 'unreachable',
  503: 'unreachable',
  504: 'unreachable',
};

/** By the relay's error `type` (a short token, never free text). A type not listed here counts for nothing. */
const BY_TYPE: Readonly<Record<string, AssistantErrorCode>> = {
  unauthorized: 'unauthorized',
  forbidden: 'unauthorized',
  rate_limited: 'rate_limited',
  rate_limit_exceeded: 'rate_limited',
};

function byStatus(status: unknown): AssistantErrorCode | undefined {
  return typeof status === 'number' ? BY_STATUS[status] : undefined;
}

function byType(type: unknown): AssistantErrorCode | undefined {
  return typeof type === 'string' && Object.hasOwn(BY_TYPE, type) ? BY_TYPE[type] : undefined;
}

/** Anything thrown while talking to the relay. Total: an unknown shape is `unexpected`. */
export function mapError(e: unknown): AssistantErrorCode {
  if (e instanceof AdminApiError) return byStatus(e.status) ?? byType(e.type) ?? 'unexpected';
  if (e instanceof NetworkError) return 'unreachable';
  return 'unexpected';
}

/**
 * A chat answer that came back with a status (the client returns every status but 401 instead of
 * throwing). `undefined` for a 2xx; the body of a failed one is not looked at.
 */
export function mapChatFailure(status: unknown): AssistantErrorCode | undefined {
  if (typeof status === 'number' && status >= 200 && status < 300) return undefined;
  return byStatus(status) ?? 'unexpected';
}

/**
 * The request may have been processed although no answer came back: the network failed or the
 * relay timed out (504). Such a send is never repeated by itself.
 */
export function outcomeUnknown(e: unknown): boolean {
  if (e instanceof NetworkError) return true;
  return e instanceof AdminApiError && e.status === 504;
}
