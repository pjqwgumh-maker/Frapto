// SPDX-License-Identifier: Apache-2.0
import { Button, Field, controlClass } from '@frapto/ui';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { parseLoopbackUrl } from '../../app/connection/manualSource';
import { useConnection } from '../../app/connection/useConnectionState';
import { useDiscardDrafts } from '../../app/connection/useDiscardDrafts';

const DEFAULT_URL = 'http://127.0.0.1:4141';

/**
 * Web mode: type where Relay listens and its token. Both stay in memory (the
 * token is wrapped in a Secret the moment it is submitted) and the field is
 * cleared once accepted. Errors never repeat what was typed.
 */
export function ConnectScreen() {
  const { t } = useTranslation();
  const { connectManually, lastUrl } = useConnection();
  const [url, setUrl] = useState(lastUrl ?? DEFAULT_URL);
  const [token, setToken] = useState('');
  const [reason, setReason] = useState<string | null>(null);
  const discardDrafts = useDiscardDrafts();

  function submit(e: FormEvent) {
    e.preventDefault();
    const next = parseLoopbackUrl(url);
    const r = connectManually(url, token);
    if (r.ok) {
      // The same relay with a new token keeps what was typed; another relay starts clean.
      if (lastUrl !== undefined && next.ok && next.baseUrl !== lastUrl) discardDrafts();
      setToken('');
      setReason(null);
    } else {
      setReason(r.reason);
    }
  }

  const urlError =
    reason && reason !== 'token'
      ? t(`connect.manual.error.${reason}`, { defaultValue: t('connect.manual.error.invalid') })
      : undefined;
  const tokenError = reason === 'token' ? t('connect.manual.error.token') : undefined;

  return (
    <form className="app-connect-form" onSubmit={submit} noValidate>
      <Field
        label={t('connect.manual.url')}
        hint={t('connect.manual.urlHint')}
        {...(urlError ? { error: urlError } : {})}
      >
        {(id, aria) => (
          <input
            id={id}
            {...aria}
            className={controlClass}
            data-mono="true"
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        )}
      </Field>
      <Field
        label={t('connect.manual.token')}
        hint={t('connect.manual.tokenHint')}
        {...(tokenError ? { error: tokenError } : {})}
      >
        {(id, aria) => (
          <input
            id={id}
            {...aria}
            className={controlClass}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        )}
      </Field>
      <div>
        <Button variant="primary" type="submit">
          {t('connect.manual.submit')}
        </Button>
      </div>
    </form>
  );
}
