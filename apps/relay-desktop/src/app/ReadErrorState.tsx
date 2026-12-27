// SPDX-License-Identifier: Apache-2.0
import { AdminApiError } from '@frapto/api-client';
import { Button, EmptyState } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

/** The relay answers 422 invalid_config for every list while config.toml on disk is broken. */
export function isInvalidConfigError(error: unknown): boolean {
  return error instanceof AdminApiError && error.status === 422 && error.type === 'invalid_config';
}

/**
 * "The list could not be read". When the cause is a broken config file, say so and point at the
 * config editor, which shows the problems with their lines; the relay itself keeps serving.
 */
export function ReadErrorState(props: {
  error: unknown;
  title: string;
  body: string;
  retryLabel: string;
  onRetry: () => void;
  /** False when nothing sits above the message, so a rule there would hang in the air. */
  divider?: boolean;
}) {
  const rule = props.divider !== false;
  const { t } = useTranslation();
  if (isInvalidConfigError(props.error)) {
    return (
      <EmptyState
        rule={rule}
        title={t('readError.invalidConfig.title')}
        body={t('readError.invalidConfig.body')}
        action={
          <span className="read-error-actions">
            <Link className="read-error-link" to="/settings">
              {t('readError.invalidConfig.action')}
            </Link>
            <Button variant="secondary" onClick={props.onRetry}>
              {t('readError.invalidConfig.retry')}
            </Button>
          </span>
        }
      />
    );
  }
  return (
    <EmptyState
      rule={rule}
      title={props.title}
      body={props.body}
      action={
        <Button variant="secondary" onClick={props.onRetry}>
          {props.retryLabel}
        </Button>
      }
    />
  );
}
