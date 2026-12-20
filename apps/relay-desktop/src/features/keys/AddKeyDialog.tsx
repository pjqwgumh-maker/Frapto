// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError, type Schemas } from '@frapto/api-client';
import { Banner, Button, Dialog, Field, Mono, controlClass } from '@frapto/ui';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnection, useIsStale } from '../../app/connection/useConnectionState';
import { ProbeLine, type ProbeState } from './ProbeLine';
import { useSecretSubmit, VALUE_REQUIRED } from './secretForm';

/** The same rule the server applies; the server's answer stays the final word. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

type Failure =
  | { kind: 'exists'; name: string }
  | { kind: 'timeout' }
  | { kind: 'network' }
  | { kind: 'other'; type: string; message: string };

interface Outcome {
  key: Schemas['Key'];
  probe: ProbeState;
}

function AddKeyForm(p: { onClose(): void; onChanged(): void; onBusy(b: boolean): void }) {
  const { t } = useTranslation();
  const { client } = useConnection();
  const offline = useIsStale();
  const { inputRef, submit } = useSecretSubmit();
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string>();
  const [valueError, setValueError] = useState<string>();
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<Outcome | null>(null);
  const actions = useRef<HTMLDivElement>(null);
  const { onBusy } = p;
  useEffect(() => onBusy(busy), [busy, onBusy]);
  // The form swaps for the saved view and its input unmounts: put focus where the next step is.
  const isSaved = saved !== null;
  useEffect(() => {
    if (isSaved) actions.current?.querySelector('button')?.focus();
  }, [isSaved]);

  async function save() {
    setNameError(undefined);
    setValueError(undefined);
    if (!NAME_RE.test(name)) {
      setNameError(t('keys.add.nameInvalid'));
      return;
    }
    // Replace is only ever for the very name the server said exists; any edit of the name drops it.
    const replace = failure?.kind === 'exists' && failure.name === name;
    setFailure(null);
    setBusy(true);
    const r = await submit({ name, ...(replace ? { replace: true } : {}) });
    if (!r.ok) {
      setBusy(false);
      inputRef.current?.focus(); // the field was wiped: the next thing to do is type the value again
      const e = r.error;
      if (e instanceof NetworkError) {
        // The request may have left before the answer was lost: the outcome is unknown.
        p.onChanged();
        return setFailure({ kind: 'network' });
      }
      if (e.type === VALUE_REQUIRED) return setValueError(t('keys.add.valueRequired'));
      if (e.status === 409 && e.type === 'already_exists')
        return setFailure({ kind: 'exists', name });
      if (e.status === 504) {
        p.onChanged(); // the keychain may have finished after all: read the list again
        return setFailure({ kind: 'timeout' });
      }
      const forName = e.problems.find((x) => x.path === 'name');
      const forValue = e.problems.find((x) => x.path === 'value');
      if (forName) setNameError(forName.message);
      if (forValue) setValueError(forValue.message);
      if (!forName && !forValue) setFailure({ kind: 'other', type: e.type, message: e.message });
      return;
    }
    p.onChanged();
    setSaved({ key: r.key, probe: { kind: 'running' } });
    setBusy(false);
    let probe: ProbeState;
    try {
      if (!client) throw new Error('offline');
      probe = { kind: 'done', result: await client.testKey(r.key.id) };
    } catch (e) {
      probe = { kind: 'failed', ...(e instanceof AdminApiError ? { detail: e.type } : {}) };
    }
    setSaved({ key: r.key, probe });
    p.onChanged();
  }

  if (saved) {
    return (
      <div className="keys-add">
        <ol className="keys-steps" aria-label={t('keys.add.title')}>
          <li className="keys-steps__item" data-done="true">
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <circle cx="8" cy="8" r="6" fill="currentColor" />
            </svg>
            <span>{t('keys.add.saved', { name: saved.key.name })}</span>
          </li>
          <li className="keys-steps__item">
            <ProbeLine probe={saved.probe} />
          </li>
        </ol>
        {saved.key.backend === 'file' && <Banner tone="warn" title={t('keys.add.fileNotice')} />}
        <div className="keys-add__actions" ref={actions}>
          <Button variant="primary" onClick={p.onClose}>
            {t('keys.add.done')}
          </Button>
        </div>
      </div>
    );
  }

  const exists = failure?.kind === 'exists' && failure.name === name;
  return (
    <form
      className="keys-add"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && !offline) void save();
      }}
    >
      {offline && <Banner tone="warn" title={t('keys.add.offline')} />}
      {exists && (
        <Banner tone="info" title={t('keys.add.exists.title', { name })}>
          {t('keys.add.exists.body')}
        </Banner>
      )}
      {failure?.kind === 'timeout' && (
        <Banner tone="warn" title={t('keys.add.timeout.title')}>
          {t('keys.add.timeout.body', { name })}
        </Banner>
      )}
      {failure?.kind === 'network' && (
        <Banner tone="error" title={t('keys.add.network.title')}>
          {t('keys.add.network.body', { name })}
        </Banner>
      )}
      {failure?.kind === 'other' && (
        <Banner tone="error" title={t('keys.add.failed.title')}>
          <Mono>{failure.type}</Mono> {failure.message}
        </Banner>
      )}
      <Field
        label={t('keys.add.name')}
        hint={t('keys.add.nameHint')}
        {...(nameError ? { error: nameError } : {})}
      >
        {(id, aria) => (
          <input
            {...aria}
            id={id}
            className={`${controlClass} fr-mono`}
            value={name}
            maxLength={64}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => {
              setName(e.target.value);
              setNameError(undefined);
            }}
          />
        )}
      </Field>
      <Field
        label={t('keys.add.value')}
        hint={t('keys.add.valueHint')}
        {...(valueError ? { error: valueError } : {})}
      >
        {(id, aria) => (
          <input
            {...aria}
            id={id}
            ref={inputRef}
            className={`${controlClass} fr-mono keys-add__value`}
            type="password"
            autoComplete="new-password"
            data-1p-ignore
            data-lpignore="true"
            data-form-type="other"
            autoCapitalize="off"
            spellCheck={false}
          />
        )}
      </Field>
      <div className="keys-add__actions">
        <Button variant="quiet" disabled={busy} onClick={p.onClose}>
          {t('keys.add.cancel')}
        </Button>
        <Button variant="primary" type="submit" busy={busy} disabled={offline}>
          {t(exists ? 'keys.add.replace' : 'keys.add.submit')}
        </Button>
      </div>
    </form>
  );
}

/**
 * The form lives inside the dialog, so closing it throws away its state and its input
 * element: nothing typed survives, and reopening starts empty.
 */
export function AddKeyDialog(p: { open: boolean; onClose(): void; onChanged(): void }) {
  const { t } = useTranslation();
  // While a value is in flight the dialog stays: closing would only hide the outcome.
  const inFlight = useRef(false);
  const setInFlight = useCallback((b: boolean) => {
    inFlight.current = b;
  }, []);
  return (
    <Dialog
      open={p.open}
      title={t('keys.add.title')}
      closeLabel={t('keys.add.close')}
      onClose={() => {
        if (!inFlight.current) p.onClose();
      }}
    >
      <AddKeyForm onClose={p.onClose} onChanged={p.onChanged} onBusy={setInFlight} />
    </Dialog>
  );
}
