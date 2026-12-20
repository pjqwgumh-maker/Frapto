// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError, type Schemas } from '@frapto/api-client';
import { Banner, Button, Field, Mono, controlClass } from '@frapto/ui';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PreconditionConflict } from '../../app/conflict/PreconditionConflict';
import { useConnection, useIsStale } from '../../app/connection/useConnectionState';
import { AddKeyDialog } from '../keys/AddKeyDialog';
import type { ProbeState } from '../keys/ProbeLine';
import { useKeys } from '../keys/useKeys';
import { ProbeReport } from './ProbeReport';
import { refName } from './ProviderRow';
import {
  ID_RE,
  isKeyRef,
  problemsToFields,
  toRequest,
  typeDef,
  visibleTypes,
  type KeyRef,
  type ProviderRequest,
  type ProviderType,
} from './providerTypes';

type ProviderView = Schemas['ProviderView'];
type Failure =
  | { kind: 'exists' }
  | { kind: 'network'; id: string }
  | { kind: 'other'; type: string; message: string };
interface Result {
  id: string;
  warnings: Schemas['Problem'][];
  probe: ProbeState;
}
interface Conflict {
  mine: ProviderRequest;
  theirs: ProviderView;
  theirsEtag: string;
}

const NEW_KEY = '__new__';

export interface ProviderFormProps {
  /** The provider being edited; omitted when adding. */
  editing?: ProviderView | undefined;
  /** The config's ETag when `editing` was read; sent as If-Match. */
  etag?: string | undefined;
  onBack(): void;
  /** The server's state may have changed: read the list again. */
  onChanged(): void;
}

function Summary({ v }: { v: unknown }) {
  const { t } = useTranslation();
  const p = v as {
    type: string;
    base_url?: string;
    keys?: string[];
    effective?: { base_url: string };
  };
  const address = p.base_url ?? p.effective?.base_url;
  return (
    <dl className="providers-summary">
      <dt>{t('providers.summary.type')}</dt>
      <dd>{t(`providers.type.${p.type.replace('-', '_')}`)}</dd>
      <dt>{t('providers.summary.baseUrl')}</dt>
      <dd>{address ? <Mono>{address}</Mono> : t('providers.row.defaultAddress')}</dd>
      <dt>{t('providers.summary.keys')}</dt>
      <dd>
        {p.keys && p.keys.length > 0
          ? p.keys.map((k) => (
              <Mono key={k} className="providers-summary__key">
                {refName(k)}
              </Mono>
            ))
          : t('providers.summary.none')}
      </dd>
    </dl>
  );
}

/**
 * Add or edit one chat provider. The type decides which fields appear. Keys are chosen
 * from the stored ones by reference: this form has no field that takes a key value.
 * Saving also checks the connection, and the answer stays on this screen.
 */
export function ProviderForm(p: ProviderFormProps) {
  const { t } = useTranslation();
  const { client } = useConnection();
  const offline = useIsStale();
  const keysQuery = useKeys();
  const stored = keysQuery.data?.keys;
  const types = visibleTypes();

  const initial = p.editing;
  const [createdId, setCreatedId] = useState<string | null>(null);
  const isEdit = initial !== undefined || createdId !== null;
  const [id, setId] = useState(initial?.id ?? '');
  const [type, setType] = useState<ProviderType>(initial?.type ?? 'openai-compat');
  const [baseUrl, setBaseUrl] = useState(initial?.base_url ?? '');
  const [refs, setRefs] = useState<KeyRef[]>((initial?.keys ?? []).filter(isKeyRef));
  const [carry, setCarry] = useState({ headers: initial?.headers, fake: initial?.fake });
  const [etag, setEtag] = useState<string | undefined>(p.etag);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [addingKey, setAddingKey] = useState(false);
  const known = useRef<Set<string>>(new Set());
  const head = useRef<HTMLHeadingElement>(null);
  const pick = useRef<HTMLSelectElement>(null);
  const def = typeDef(type);

  useEffect(() => head.current?.focus(), []);

  // A key stored through the dialog is chosen for this provider right away.
  useEffect(() => {
    if (!addingKey || !stored) return;
    for (const k of stored) {
      if (known.current.has(k.id)) continue;
      known.current.add(k.id);
      if ((k.scheme === 'keychain' || k.scheme === 'env') && isKeyRef(k.ref)) {
        const ref = k.ref;
        setRefs((r) => (r.includes(ref) ? r : [...r, ref]));
      }
    }
  }, [addingKey, stored]);

  const field = (name: string) => (errors[name] ? { error: errors[name] } : {});
  const clearError = (name: string) =>
    setErrors((e) => {
      if (!(name in e)) return e;
      const rest = { ...e };
      delete rest[name];
      return rest;
    });

  async function check(providerId: string, warnings: Schemas['Problem'][]) {
    setResult({ id: providerId, warnings, probe: { kind: 'running' } });
    let probe: ProbeState;
    try {
      if (!client) throw new Error('offline');
      probe = { kind: 'done', result: await client.testProvider(providerId) };
    } catch (e) {
      probe = { kind: 'failed', ...(e instanceof AdminApiError ? { detail: e.type } : {}) };
    }
    setResult({ id: providerId, warnings, probe });
  }

  async function save(etagOverride?: string) {
    if (!client || busy) return;
    const next: Record<string, string> = {};
    if (!isEdit && !ID_RE.test(id)) next['id'] = t('providers.form.idInvalid');
    if (def?.baseUrl === 'required' && baseUrl.trim() === '')
      next['baseUrl'] = t('providers.form.baseUrlMissing');
    setErrors(next);
    setFailure(null);
    if (Object.keys(next).length > 0) return;
    const req = toRequest({
      id,
      type,
      baseUrl: def?.baseUrl === 'none' ? '' : baseUrl,
      keys: refs,
      headers: carry.headers,
      fake: carry.fake,
    });
    setBusy(true);
    setConflict(null);
    try {
      const res = isEdit
        ? await client.putProvider(id, req, etagOverride ?? etag)
        : await client.createProvider(req);
      setEtag(res.etag);
      setCreatedId(res.provider.id);
      setBusy(false);
      p.onChanged();
      await check(res.provider.id, res.warnings);
    } catch (e) {
      setBusy(false);
      await explain(e, req);
    }
  }

  async function explain(e: unknown, req: ProviderRequest) {
    if (e instanceof NetworkError) {
      // The request may have left before the answer was lost: the outcome is unknown.
      p.onChanged();
      return setFailure({ kind: 'network', id });
    }
    if (!(e instanceof AdminApiError))
      return setFailure({ kind: 'other', type: 'unknown', message: '' });
    if (e.status === 412 && client) {
      try {
        const cur = await client.getProvider(id);
        return setConflict({ mine: req, theirs: cur.provider, theirsEtag: cur.etag });
      } catch (e2) {
        const d = e2 instanceof AdminApiError ? e2 : e;
        return setFailure({ kind: 'other', type: d.type, message: d.message });
      }
    }
    if (e.status === 409 && !isEdit && e.type !== 'config_locked') {
      setErrors({ id: t('providers.form.exists') });
      return;
    }
    const fields = problemsToFields(e.problems);
    if (Object.keys(fields).length > 0) {
      setErrors(fields);
      return;
    }
    if (e.status === 504) p.onChanged();
    setFailure({ kind: 'other', type: e.type, message: e.message });
  }

  function takeTheirs() {
    if (!conflict) return;
    const v = conflict.theirs;
    setType(v.type);
    setBaseUrl(v.base_url ?? '');
    setRefs((v.keys ?? []).filter(isKeyRef));
    setCarry({ headers: v.headers, fake: v.fake });
    setEtag(conflict.theirsEtag);
    setConflict(null);
    setResult(null);
    setErrors({});
    p.onChanged();
  }

  const options = (stored ?? []).filter(
    (k) =>
      (k.scheme === 'keychain' || k.scheme === 'env') && isKeyRef(k.ref) && !refs.includes(k.ref),
  );
  const storedRefs = new Set((stored ?? []).map((k) => k.ref));
  const title = isEdit ? t('providers.form.titleEdit', { id }) : t('providers.form.titleAdd');
  const fixedId = isEdit ? t('providers.form.idFixed') : t('providers.form.idHint');

  return (
    <div className="providers-formwrap" data-testid="provider-form">
      <div className="providers-formhead">
        <Button variant="quiet" onClick={p.onBack} disabled={busy}>
          {t('providers.form.back')}
        </Button>
        <h2 className="providers-formhead__title" ref={head} tabIndex={-1}>
          {title}
        </h2>
      </div>
      <form
        className="providers-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!offline) void save();
        }}
      >
        {offline && <Banner tone="warn" title={t('providers.form.offline')} />}
        {failure?.kind === 'network' && (
          <Banner tone="error" title={t('providers.form.networkTitle')}>
            {t('providers.form.networkBody', { id: failure.id })}
          </Banner>
        )}
        {failure?.kind === 'other' && (
          <Banner tone="error" title={t('providers.form.failed')}>
            <Mono>{failure.type}</Mono> {failure.message}
          </Banner>
        )}
        <Field label={t('providers.form.id')} hint={fixedId} {...field('id')}>
          {(fid, aria) => (
            <input
              {...aria}
              id={fid}
              className={`${controlClass} fr-mono`}
              value={id}
              disabled={isEdit}
              maxLength={64}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => {
                setId(e.target.value);
                clearError('id');
              }}
            />
          )}
        </Field>
        <Field
          label={t('providers.form.type')}
          {...(isEdit
            ? { hint: t('providers.form.typeFixed') }
            : def
              ? { hint: t(def.helpKey) }
              : {})}
        >
          {(fid, aria) => (
            <select
              {...aria}
              id={fid}
              className={controlClass}
              value={type}
              disabled={isEdit}
              onChange={(e) => {
                setType(e.target.value as ProviderType);
                clearError('baseUrl');
              }}
            >
              {(isEdit && def && !types.some((x) => x.type === type) ? [def, ...types] : types).map(
                (d) => (
                  <option key={d.type} value={d.type}>
                    {t(d.labelKey)}
                  </option>
                ),
              )}
            </select>
          )}
        </Field>
        {def?.baseUrl !== 'none' && (
          <Field
            label={t('providers.form.baseUrl')}
            hint={
              def?.baseUrl === 'required'
                ? t('providers.form.baseUrlRequired')
                : t('providers.form.baseUrlOptional')
            }
            {...field('baseUrl')}
          >
            {(fid, aria) => (
              <input
                {...aria}
                id={fid}
                className={`${controlClass} fr-mono`}
                value={baseUrl}
                inputMode="url"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                onChange={(e) => {
                  setBaseUrl(e.target.value);
                  clearError('baseUrl');
                }}
              />
            )}
          </Field>
        )}

        <fieldset className="providers-keys">
          <legend className="providers-keys__legend">{t('providers.form.keys')}</legend>
          <p className="providers-keys__hint">{t('providers.form.keysHint')}</p>
          {refs.length === 0 ? (
            <p className="providers-keys__none">{t('providers.form.keysNone')}</p>
          ) : (
            <ol className="providers-keys__list">
              {refs.map((r) => (
                <li key={r} className="providers-keys__item">
                  <Mono className="providers-keys__name">{refName(r)}</Mono>
                  {stored && !r.startsWith('file:') && !storedRefs.has(r) && (
                    <span className="providers-keys__flag">{t('providers.form.keyMissing')}</span>
                  )}
                  <Button
                    variant="quiet"
                    aria-label={t('providers.form.keyRemove', { name: refName(r) })}
                    onClick={() => {
                      setRefs((x) => x.filter((y) => y !== r));
                      clearError('keys');
                      pick.current?.focus();
                    }}
                  >
                    {t('providers.form.keyDetach')}
                  </Button>
                </li>
              ))}
            </ol>
          )}
          {errors['keys'] && <p className="providers-keys__error">{errors['keys']}</p>}
          {keysQuery.isError && <Banner tone="warn" title={t('providers.form.keysUnavailable')} />}
          <Field label={t('providers.form.keyPick')}>
            {(fid, aria) => (
              <select
                {...aria}
                id={fid}
                ref={pick}
                className={`${controlClass} fr-mono`}
                value=""
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === NEW_KEY) {
                    known.current = new Set((stored ?? []).map((k) => k.id));
                    setAddingKey(true);
                  } else if (isKeyRef(v)) {
                    setRefs((x) => [...x, v]);
                    clearError('keys');
                  }
                }}
              >
                <option value="">{t('providers.form.keyPlaceholder')}</option>
                {options.map((k) => (
                  <option key={k.id} value={k.ref}>
                    {k.disabled ? `${k.name} (${t('providers.form.keyDisabled')})` : k.name}
                  </option>
                ))}
                <option value={NEW_KEY}>{t('providers.form.keyNew')}</option>
              </select>
            )}
          </Field>
        </fieldset>

        <div className="providers-form__actions">
          <Button variant="primary" type="submit" busy={busy} disabled={offline}>
            {t('providers.form.save')}
          </Button>
        </div>
      </form>

      {result && (
        <section className="providers-result" aria-labelledby="providers-result-h">
          <h3 className="providers-result__title" id="providers-result-h">
            {t('providers.form.saved', { id: result.id })}
          </h3>
          {result.warnings.length > 0 && (
            <Banner tone="warn" title={t('providers.form.warnings')}>
              <ul className="providers-result__warnings">
                {result.warnings.map((w, i) => (
                  <li key={i}>{w.message}</li>
                ))}
              </ul>
            </Banner>
          )}
          <ProbeReport probe={result.probe} />
          {result.probe.kind !== 'running' &&
            (result.probe.kind === 'failed' ||
              (result.probe.kind === 'done' && !result.probe.result.ok)) && (
              <p className="providers-result__stays">{t('providers.form.keepSaved')}</p>
            )}
          <div className="providers-form__actions">
            <Button
              variant="secondary"
              disabled={result.probe.kind === 'running' || offline}
              onClick={() => void check(result.id, result.warnings)}
            >
              {t('providers.form.checkAgain')}
            </Button>
            <Button variant="primary" onClick={p.onBack}>
              {t('providers.form.done')}
            </Button>
          </div>
        </section>
      )}

      <AddKeyDialog
        open={addingKey}
        onClose={() => {
          setAddingKey(false);
          queueMicrotask(() => pick.current?.focus());
        }}
        onChanged={() => void keysQuery.refetch()}
      />
      <PreconditionConflict
        open={conflict !== null}
        mine={conflict?.mine}
        theirs={conflict?.theirs}
        render={(v) => <Summary v={v} />}
        onKeepMine={() => conflict && void save(conflict.theirsEtag)}
        onTakeTheirs={takeTheirs}
        onClose={() => setConflict(null)}
      />
    </div>
  );
}
