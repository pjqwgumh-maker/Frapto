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
import { useProviderDraft } from './providerStore';
import {
  ID_RE,
  baseUrlProblem,
  isKeyRef,
  isRedacted,
  problemsToFields,
  unmappedProblems,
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
  | { kind: 'existsMaybe'; id: string }
  | { kind: 'gone' }
  | { kind: 'problems'; items: Schemas['Problem'][] }
  | { kind: 'other'; type: string; message: string };
interface Result {
  id: string;
  warnings: Schemas['Problem'][];
  probe: ProbeState;
}
interface Conflict {
  /** My edits laid over the server's current version: the only thing "Save my change again" sends. */
  mine: ProviderRequest;
  theirs: ProviderView;
  theirsEtag: string;
  /** The server version holds values Relay hides, so nothing can be saved over it from here. */
  blocked: boolean;
}
/** What the server held when this form last read it: edits are measured against it. */
interface Baseline {
  baseUrl: string;
  keys: KeyRef[];
}

const sameKeys = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((k, i) => k === b[i]);
const USERINFO = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*@/;
const hasHidden = (h: Record<string, string> | undefined) =>
  h !== undefined && Object.values(h).some(isRedacted);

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

export function Summary({ v }: { v: unknown }) {
  const { t } = useTranslation();
  const p = v as {
    type: string;
    base_url?: string;
    keys?: string[];
    headers?: Record<string, string>;
    fake?: unknown;
    effective?: { base_url: string };
  };
  const address = p.base_url ?? p.effective?.base_url;
  const hiddenAddress = address !== undefined && (isRedacted(address) || USERINFO.test(address));
  const headers = Object.entries(p.headers ?? {});
  return (
    <dl className="providers-summary">
      <dt>{t('providers.summary.type')}</dt>
      <dd>{t(`providers.type.${p.type.replace('-', '_')}`)}</dd>
      <dt>{t('providers.summary.baseUrl')}</dt>
      <dd>
        {hiddenAddress ? (
          t('providers.summary.hidden')
        ) : address ? (
          <Mono>{address}</Mono>
        ) : (
          t('providers.row.defaultAddress')
        )}
      </dd>
      <dt>{t('providers.summary.keys')}</dt>
      <dd>
        {p.keys && p.keys.length > 0
          ? p.keys.map((k) =>
              isKeyRef(k) ? (
                <Mono key={k} className="providers-summary__key">
                  {refName(k)}
                </Mono>
              ) : (
                <span key={k}>{t('providers.summary.hidden')}</span>
              ),
            )
          : t('providers.summary.none')}
      </dd>
      {headers.length > 0 && (
        <>
          <dt>{t('providers.summary.headers')}</dt>
          <dd>
            <ul className="providers-summary__headers">
              {headers.map(([name, value]) => (
                <li key={name}>
                  <Mono>{name}</Mono>{' '}
                  {isKeyRef(value) ? <Mono>{value}</Mono> : t('providers.summary.hidden')}
                </li>
              ))}
            </ul>
          </dd>
        </>
      )}
      {p.fake !== undefined && (
        <>
          <dt>{t('providers.summary.fake')}</dt>
          <dd>{t('providers.summary.fakeSet')}</dd>
        </>
      )}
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
  const [draft, setDraft] = useProviderDraft();
  // What was typed before a notice took the screen away comes back with the form.
  const [kept] = useState(() => draft.fields);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const isEdit = initial !== undefined || createdId !== null;
  const [id, setId] = useState(kept?.id ?? initial?.id ?? '');
  const [type, setType] = useState<ProviderType>(kept?.type ?? initial?.type ?? 'openai-compat');
  const [baseUrl, setBaseUrl] = useState(
    kept?.baseUrl ??
      (initial?.base_url !== undefined && !isRedacted(initial.base_url) ? initial.base_url : ''),
  );
  const [urlHidden, setUrlHidden] = useState(isRedacted(initial?.base_url));
  const [refs, setRefs] = useState<KeyRef[]>(kept?.refs ?? (initial?.keys ?? []).filter(isKeyRef));
  const [dropped, setDropped] = useState(
    (initial?.keys ?? []).length - (initial?.keys ?? []).filter(isKeyRef).length,
  );
  const [carry, setCarry] = useState({ headers: initial?.headers, fake: initial?.fake });
  const [base, setBase] = useState<Baseline>({
    baseUrl:
      initial?.base_url !== undefined && !isRedacted(initial.base_url) ? initial.base_url : '',
    keys: (initial?.keys ?? []).filter(isKeyRef),
  });
  const [etag, setEtag] = useState<string | undefined>(p.etag);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [addingKey, setAddingKey] = useState(false);
  const known = useRef<Set<string>>(new Set());
  const maybeSaved = useRef(false);
  const resultHead = useRef<HTMLHeadingElement>(null);
  const head = useRef<HTMLHeadingElement>(null);
  const pick = useRef<HTMLSelectElement>(null);
  const def = typeDef(type);
  // Tell the draft store what is typed and whether it differs from what the server holds.
  const dirty = isEdit
    ? baseUrl.trim() !== base.baseUrl.trim() || !sameKeys(refs, base.keys)
    : id !== '' || baseUrl !== '' || refs.length > 0 || type !== 'openai-compat';
  useEffect(() => {
    setDraft((d) => ({ ...d, fields: { id, type, baseUrl, refs }, dirty }));
  }, [id, type, baseUrl, refs, dirty, setDraft]);
  const hiddenHeaders = hasHidden(carry.headers);

  useEffect(() => head.current?.focus(), []);
  // A finished save moves focus to its outcome, which would otherwise be announced to no one.
  const resultId = result?.id;
  useEffect(() => {
    if (resultId) resultHead.current?.focus();
  }, [resultId]);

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

  /** Read a server version into the form, as what the server holds now. */
  function applyView(v: ProviderView, tag: string) {
    const addr = v.base_url !== undefined && !isRedacted(v.base_url) ? v.base_url : '';
    const keys = (v.keys ?? []).filter(isKeyRef);
    setType(v.type);
    setBaseUrl(addr);
    setUrlHidden(isRedacted(v.base_url));
    setRefs(keys);
    setDropped((v.keys ?? []).length - keys.length);
    setCarry({ headers: v.headers, fake: v.fake });
    setBase({ baseUrl: addr, keys });
    setEtag(tag);
  }

  async function save() {
    if (!client || busy) return;
    const next: Record<string, string> = {};
    if (!isEdit && !ID_RE.test(id)) next['id'] = t('providers.form.idInvalid');
    if (def?.baseUrl !== 'none') {
      const bad = baseUrlProblem(baseUrl);
      if (urlHidden && baseUrl.trim() === '') next['baseUrl'] = t('providers.form.baseUrlHidden');
      else if (def?.baseUrl === 'required' && baseUrl.trim() === '')
        next['baseUrl'] = t('providers.form.baseUrlMissing');
      else if (bad === 'userinfo') next['baseUrl'] = t('providers.form.baseUrlUserinfo');
      else if (bad === 'query') next['baseUrl'] = t('providers.form.baseUrlQuery');
    }
    setErrors(next);
    setFailure(null);
    if (Object.keys(next).length > 0) return;
    await send(
      toRequest({
        id,
        type,
        baseUrl: def?.baseUrl === 'none' ? '' : baseUrl,
        keys: refs,
        headers: carry.headers,
        fake: carry.fake,
      }),
      etag,
    );
  }

  async function send(req: ProviderRequest, ifMatch: string | undefined) {
    if (!client) return;
    setBusy(true);
    try {
      const out = isEdit
        ? await client.putProvider(id, req, ifMatch)
        : await client.createProvider(req);
      setEtag(out.etag);
      setCreatedId(out.provider.id);
      // A form that is rebuilt later (the gate swapped it out) starts from what was saved.
      setDraft((d) =>
        d.open ? { ...d, open: { ...d.open, editing: out.provider, etag: out.etag } } : d,
      );
      setBase({
        baseUrl:
          out.provider.base_url !== undefined && !isRedacted(out.provider.base_url)
            ? out.provider.base_url
            : '',
        keys: (out.provider.keys ?? []).filter(isKeyRef),
      });
      setConflict(null);
      setBusy(false);
      p.onChanged();
      await check(out.provider.id, out.warnings);
    } catch (e) {
      setBusy(false);
      await explain(e, req);
    }
  }

  /** Mine = the server's current version plus only the fields I changed since I read it. */
  function overlay(cur: ProviderView, curEtag: string): Conflict {
    const urlEdited = baseUrl.trim() !== base.baseUrl.trim();
    const keysEdited = !sameKeys(refs, base.keys);
    const theirKeys = (cur.keys ?? []).filter(isKeyRef);
    const blocked =
      hasHidden(cur.headers) ||
      (!urlEdited && isRedacted(cur.base_url)) ||
      (!keysEdited && theirKeys.length !== (cur.keys ?? []).length);
    const mine: ProviderRequest = { id: cur.id, type: cur.type };
    const url = urlEdited ? baseUrl.trim() : cur.base_url;
    if (url !== undefined && url !== '' && !isRedacted(url)) mine.base_url = url;
    mine.keys = keysEdited ? [...refs] : theirKeys;
    if (cur.headers && Object.keys(cur.headers).length > 0) mine.headers = cur.headers;
    if (cur.fake) mine.fake = cur.fake;
    return { mine, theirs: cur, theirsEtag: curEtag, blocked };
  }

  async function explain(e: unknown, req: ProviderRequest) {
    if (e instanceof NetworkError || (e instanceof AdminApiError && e.status === 504)) {
      // The request may have left before the answer was lost: the outcome is unknown.
      maybeSaved.current = true;
      setConflict(null);
      p.onChanged();
      return setFailure({ kind: 'network', id });
    }
    if (!(e instanceof AdminApiError)) {
      setConflict(null);
      return setFailure({ kind: 'other', type: 'unknown', message: '' });
    }
    if (e.status === 412 && client) {
      try {
        const cur = await client.getProvider(id);
        return setConflict(overlay(cur.provider, cur.etag));
      } catch (e2) {
        setConflict(null);
        if (e2 instanceof AdminApiError && e2.status === 404) {
          p.onChanged();
          return setFailure({ kind: 'gone' });
        }
        const d = e2 instanceof AdminApiError ? e2 : e;
        return setFailure({ kind: 'other', type: d.type, message: d.message });
      }
    }
    setConflict(null);
    if (e.status === 409 && !isEdit && e.type !== 'config_locked') {
      if (maybeSaved.current) return setFailure({ kind: 'existsMaybe', id: req.id ?? id });
      setErrors({ id: t('providers.form.exists') });
      return;
    }
    const fields = problemsToFields(e.problems);
    const loose = unmappedProblems(e.problems);
    if (Object.keys(fields).length > 0 || loose.length > 0) {
      setErrors(fields);
      if (loose.length > 0) setFailure({ kind: 'problems', items: loose });
      return;
    }
    setFailure({ kind: 'other', type: e.type, message: e.message });
  }

  async function openAsEdit(providerId: string) {
    if (!client) return;
    try {
      const cur = await client.getProvider(providerId);
      setCreatedId(cur.provider.id);
      applyView(cur.provider, cur.etag);
      setFailure(null);
      setErrors({});
    } catch (e) {
      const d = e instanceof AdminApiError ? e : null;
      setFailure(
        d
          ? { kind: 'other', type: d.type, message: d.message }
          : { kind: 'network', id: providerId },
      );
    }
  }

  function takeTheirs() {
    if (!conflict) return;
    applyView(conflict.theirs, conflict.theirsEtag);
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
        {failure?.kind === 'existsMaybe' && (
          <Banner tone="error" title={t('providers.form.existsMaybe')}>
            <Button variant="secondary" onClick={() => void openAsEdit(failure.id)}>
              {t('providers.form.openAsEdit')}
            </Button>
          </Banner>
        )}
        {failure?.kind === 'gone' && (
          <Banner tone="error" title={t('providers.form.gone', { id })} />
        )}
        {failure?.kind === 'problems' && (
          <Banner tone="error" title={t('providers.form.problemsTitle')}>
            <ul className="providers-result__warnings">
              {failure.items.map((x, i) => (
                <li key={i}>
                  {x.path && <Mono>{x.path}</Mono>} {x.message}
                </li>
              ))}
            </ul>
          </Banner>
        )}
        {hiddenHeaders && (
          <Banner tone="warn" title={t('providers.form.hiddenTitle')}>
            {t('providers.form.hiddenBody')}
          </Banner>
        )}
        {dropped > 0 && (
          <Banner tone="warn" title={t('providers.form.keysDropped', { count: dropped })} />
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
          <Button variant="primary" type="submit" busy={busy} disabled={offline || hiddenHeaders}>
            {t('providers.form.save')}
          </Button>
        </div>
      </form>

      {result && (
        <section className="providers-result" aria-labelledby="providers-result-h">
          <h3
            className="providers-result__title"
            id="providers-result-h"
            ref={resultHead}
            tabIndex={-1}
          >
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
        busy={busy}
        keepDisabled={conflict?.blocked ?? false}
        {...(conflict?.blocked ? { note: t('conflict.hiddenNote') } : {})}
        onKeepMine={() => conflict && void send(conflict.mine, conflict.theirsEtag)}
        onTakeTheirs={takeTheirs}
        onClose={() => setConflict(null)}
      />
    </div>
  );
}
