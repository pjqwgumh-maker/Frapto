// SPDX-License-Identifier: Apache-2.0
import type { TFunction } from 'i18next';

const KNOWN = new Set([
  'rate_limited',
  'auth',
  'server',
  'timeout',
  'context_length',
  'bad_request',
  'quota_exhausted',
  'content_filter',
  'key_unavailable',
  'no_adapter',
  'key_disabled',
  'model_not_found',
  'all_targets_failed',
  'client_canceled',
  'upstream_error',
]);

/**
 * The words for a class. The class set is open (an adapter may add one), so anything
 * unknown is "Other reason" and the caller shows the raw name next to it as plain text.
 */
export function classLabel(t: TFunction, cls: string | undefined): string {
  if (!cls) return t('logs.class.unclassified');
  return KNOWN.has(cls) ? t(`logs.class.${cls}`) : t('logs.class.other');
}

export function isKnownClass(cls: string): boolean {
  return KNOWN.has(cls);
}
