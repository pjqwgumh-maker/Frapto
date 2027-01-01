// SPDX-License-Identifier: Apache-2.0
import { Button } from '@frapto/ui';
import type { Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { AssistantErrorCode } from './errors';

const KNOWN: readonly AssistantErrorCode[] = [
  'no_route',
  'unauthorized',
  'unreachable',
  'rate_limited',
  'bad_reply',
  'unexpected',
];

/**
 * A failure in words the panel owns. Nothing the relay, an upstream or the model said is shown: the
 * code picks a fixed sentence and a next step. An unknown code reads as unexpected.
 */
export function AssistantError(p: {
  code: AssistantErrorCode;
  outcomeUnknown: boolean;
  errorRef: Ref<HTMLDivElement>;
  onDismiss(): void;
  onRetry(): void;
  onPickRoute(): void;
  onCheckConnection(): void;
  onLeave(): void;
}) {
  const { t } = useTranslation();
  const code: AssistantErrorCode = KNOWN.includes(p.code) ? p.code : 'unexpected';
  const key = p.outcomeUnknown ? 'unknown' : code;
  return (
    <div className="as-error" role="alert" tabIndex={-1} ref={p.errorRef}>
      <svg
        className="as-error__mark"
        width="16"
        height="16"
        viewBox="0 0 16 16"
        aria-hidden="true"
        focusable="false"
      >
        <circle cx="8" cy="8" r="6.5" fill="currentColor" />
        <path
          d="M5.25 5.25l5.5 5.5M10.75 5.25l-5.5 5.5"
          stroke="var(--on-lamp-red)"
          strokeWidth="1.75"
        />
      </svg>
      <div className="as-error__body">
        <p className="as-error__title">{t(`assistant.error.${key}.title`)}</p>
        <p className="as-error__step">{t(`assistant.error.${key}.step`)}</p>
        <div className="as-error__actions">
          {(code === 'no_route' || code === 'rate_limited') && (
            <Button variant="secondary" onClick={p.onPickRoute}>
              {t('assistant.error.pickRoute')}
            </Button>
          )}
          {code === 'unauthorized' && (
            <Button variant="secondary" onClick={p.onCheckConnection}>
              {t('assistant.error.checkConnection')}
            </Button>
          )}
          {!p.outcomeUnknown &&
            (code === 'unreachable' || code === 'rate_limited' || code === 'bad_reply') && (
              <Button variant="secondary" onClick={p.onRetry}>
                {t('assistant.error.retry')}
              </Button>
            )}
          {p.outcomeUnknown && (
            <Link className="as-link" to="/logs" onClick={p.onLeave}>
              {t('assistant.error.openLogs')}
            </Link>
          )}
          <Button variant="quiet" onClick={p.onDismiss}>
            {t('assistant.error.dismiss')}
          </Button>
        </div>
      </div>
    </div>
  );
}
