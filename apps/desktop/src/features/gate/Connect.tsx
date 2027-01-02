// SPDX-License-Identifier: Apache-2.0
import { Button, Field, controlClass } from '@frapto/ui';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnection } from '../../app/connection/useConnectionState';

const DEFAULT_URL = 'http://127.0.0.1:4141';

/** The reasons a manual source gives (source.ts), each with its own sentence. Anything else reads as `invalid`. */
const ERROR_KEY = {
  invalid: 'gate.manual.error.invalid',
  scheme: 'gate.manual.error.scheme',
  ipv6: 'gate.manual.error.ipv6',
  host: 'gate.manual.error.host',
  credentials: 'gate.manual.error.credentials',
  query: 'gate.manual.error.query',
  token: 'gate.manual.error.token',
  unavailable: 'gate.manual.error.unavailable',
} as const;
type ErrorReason = keyof typeof ERROR_KEY;
const isReason = (r: string): r is ErrorReason => Object.hasOwn(ERROR_KEY, r);

/**
 * Web mode (development and E2E) only, see Gate.tsx: the person types where Relay listens and its token.
 * Both stay in memory: the token is handed to the connection layer (which wraps it in a Secret) and the
 * field is emptied as soon as it is accepted. The token field is uncontrolled on purpose: React would copy
 * a controlled value into the `value` attribute, and then the token would be part of the page's markup. An error is one fixed sentence and never repeats what was typed.
 */
export function Connect() {
  const { t } = useTranslation();
  const { connectManually, lastUrl } = useConnection();
  const [url, setUrl] = useState(lastUrl ?? DEFAULT_URL);
  const [reason, setReason] = useState<ErrorReason | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const tokenRef = useRef<HTMLInputElement>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    const r = connectManually(url, tokenRef.current?.value ?? '');
    if (r.ok) {
      if (tokenRef.current) tokenRef.current.value = '';
      setReason(null);
      return;
    }
    const why: ErrorReason = isReason(r.reason) ? r.reason : 'invalid';
    setReason(why);
    // Take the person to the field that needs correcting.
    (why === 'token' ? tokenRef : urlRef).current?.focus();
  }

  const tokenError = reason === 'token' ? t(ERROR_KEY.token) : undefined;
  const urlError = reason && reason !== 'token' ? t(ERROR_KEY[reason]) : undefined;

  return (
    <form className="fd-gate__form" onSubmit={submit} noValidate>
      <Field
        label={t('gate.manual.url')}
        hint={t('gate.manual.urlHint')}
        {...(urlError ? { error: urlError } : {})}
      >
        {(id, aria) => (
          <input
            id={id}
            {...aria}
            ref={urlRef}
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
        label={t('gate.manual.token')}
        hint={t('gate.manual.tokenHint')}
        {...(tokenError ? { error: tokenError } : {})}
      >
        {(id, aria) => (
          <input
            id={id}
            {...aria}
            ref={tokenRef}
            className={controlClass}
            type="password"
            autoComplete="off"
            spellCheck={false}
          />
        )}
      </Field>
      <div>
        <Button variant="primary" type="submit">
          {t('gate.manual.submit')}
        </Button>
      </div>
    </form>
  );
}
