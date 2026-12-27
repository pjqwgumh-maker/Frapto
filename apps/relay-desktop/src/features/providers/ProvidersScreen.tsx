// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError, type Schemas } from '@frapto/api-client';
import { Banner, Button, Dialog, EmptyState, Mono, type LampState } from '@frapto/ui';
import { ReadErrorState } from '../../app/ReadErrorState';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker } from 'react-router-dom';
import { PreconditionConflict } from '../../app/conflict/PreconditionConflict';
import { useConnection, useIsStale } from '../../app/connection/useConnectionState';
import { useHealthDeep } from '../../app/queries/useAdmin';
import type { ProbeState } from '../keys/ProbeLine';
import { ProviderForm, Summary } from './ProviderForm';
import { ProviderRow, type RowBusy } from './ProviderRow';
import { freshProviderDraft, providerDraftIsDirty, useProviderDraft } from './providerStore';
import { typeDef, type Category } from './providerTypes';
import { useProviders, useRefreshProviders } from './useProviders';
import './providers.css';

type ProviderView = Schemas['ProviderView'];

const GROUPS: Category[] = ['chat', 'search', 'image', 'video'];

const categoryOf = (p: ProviderView): Category =>
  p.category ?? typeDef(p.type)?.category ?? (p.effective.category as Category);

/**
 * Providers: what Relay can call. Rows show state and keys by name; the form picks
 * keys by reference and checks the connection as it saves.
 */
export function ProvidersScreen() {
  const { t } = useTranslation();
  const { client } = useConnection();
  const frozen = useIsStale();
  const providers = useProviders();
  const health = useHealthDeep();
  const refresh = useRefreshProviders();
  const [draft, setDraft] = useProviderDraft();
  const dirty = providerDraftIsDirty(draft);
  const [leaving, setLeaving] = useState(false);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty && currentLocation.pathname !== nextLocation.pathname,
  );
  // A form with nothing typed is not kept when this screen goes away; one with edits is.
  const dirtyNow = useRef(dirty);
  dirtyNow.current = dirty;
  useEffect(
    () => () => {
      if (!dirtyNow.current) setDraft(freshProviderDraft());
    },
    [setDraft],
  );
  const view = draft.open;
  const closeForm = () => {
    setDraft(freshProviderDraft());
    queueMicrotask(() => head.current?.focus());
  };
  const [busy, setBusy] = useState<Record<string, RowBusy>>({});
  const [probes, setProbes] = useState<Record<string, ProbeState>>({});
  const [deleting, setDeleting] = useState<ProviderView | null>(null);
  const [lastDeleted, setLastDeleted] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<AdminApiError | null>(null);
  const [deleteNote, setDeleteNote] = useState<'unknown' | 'gone' | null>(null);
  const [deleteConflict, setDeleteConflict] = useState<{
    theirs: ProviderView;
    etag: string;
  } | null>(null);
  const head = useRef<HTMLParagraphElement>(null);

  const list = providers.data?.providers;
  const etag = providers.data?.etag;
  const statusOf = (id: string): LampState | undefined => {
    const s = health.data?.providers.find((x) => x.id === id)?.status;
    return s;
  };

  async function test(p: ProviderView) {
    if (!client) return;
    setBusy((s) => ({ ...s, [p.id]: 'test' }));
    setProbes((s) => ({ ...s, [p.id]: { kind: 'running' } }));
    try {
      const result = await client.testProvider(p.id);
      setProbes((s) => ({ ...s, [p.id]: { kind: 'done', result } }));
    } catch (e) {
      setProbes((s) => ({
        ...s,
        [p.id]: { kind: 'failed', ...(e instanceof AdminApiError ? { detail: e.type } : {}) },
      }));
    } finally {
      setBusy((s) => ({ ...s, [p.id]: undefined }));
    }
  }

  async function remove(p: ProviderView, ifMatch: string | undefined = etag) {
    if (!client) return;
    setDeleteBusy(true);
    setDeleteError(null);
    setDeleteNote(null);
    try {
      await client.deleteProvider(p.id, ifMatch);
      setDeleting(null);
      setDeleteConflict(null);
      head.current?.focus();
      setProbes((s) => Object.fromEntries(Object.entries(s).filter(([id]) => id !== p.id)));
      await refresh();
    } catch (e) {
      setDeleteConflict(null);
      if (e instanceof NetworkError || (e instanceof AdminApiError && e.status === 504)) {
        // The request may have left before the answer was lost: look again before saying anything.
        setDeleteNote('unknown');
        await refresh();
      } else if (e instanceof AdminApiError && e.status === 412) {
        await refresh();
        try {
          const cur = await client.getProvider(p.id);
          setDeleteConflict({ theirs: cur.provider, etag: cur.etag });
        } catch (e2) {
          if (e2 instanceof AdminApiError && e2.status === 404) setDeleteNote('gone');
          else setDeleteError(e2 instanceof AdminApiError ? e2 : e);
        }
      } else if (e instanceof AdminApiError) setDeleteError(e);
      else setDeleteNote('unknown');
    } finally {
      setDeleteBusy(false);
    }
  }

  if (view) {
    const stay = () => {
      setLeaving(false);
      blocker.reset?.();
    };
    return (
      <div className="providers" data-testid="providers-screen">
        <ProviderForm
          key={view.key}
          editing={view.editing}
          etag={view.etag}
          onBack={() => (dirty ? setLeaving(true) : closeForm())}
          onChanged={() => void refresh()}
        />
        <Dialog
          open={leaving || blocker.state === 'blocked'}
          title={t('providers.leave.title')}
          closeLabel={t('providers.leave.close')}
          onClose={stay}
        >
          <div className="providers-dialog">
            <p className="providers-dialog__body">{t('providers.leave.body')}</p>
            <div className="providers-form__actions">
              <Button variant="primary" onClick={stay}>
                {t('providers.leave.stay')}
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setLeaving(false);
                  if (blocker.state === 'blocked') {
                    setDraft(freshProviderDraft());
                    blocker.proceed?.();
                  } else closeForm();
                }}
              >
                {t('providers.leave.go')}
              </Button>
            </div>
          </div>
        </Dialog>
      </div>
    );
  }

  const openAdd = () => setDraft({ ...freshProviderDraft(), open: { key: 'new' } });
  return (
    <div className="providers" data-testid="providers-screen">
      <header className="providers-head">
        <p className="providers-head__intro" ref={head} tabIndex={-1}>
          {t('providers.intro')}
        </p>
        {list && list.length > 0 && (
          <Button variant="primary" disabled={frozen} onClick={openAdd}>
            {t('providers.add')}
          </Button>
        )}
      </header>

      {providers.isPending && <p className="providers-loading">{t('providers.loading')}</p>}
      {!providers.isPending && !list && (
        <ReadErrorState
          error={providers.error}
          title={t('providers.error.title')}
          body={t('providers.error.body')}
          retryLabel={t('providers.error.retry')}
          onRetry={() => void providers.refetch()}
        />
      )}
      {list && list.length === 0 && (
        <EmptyState
          title={t('providers.empty.title')}
          body={t('providers.empty.body')}
          action={
            <Button variant="primary" disabled={frozen} onClick={openAdd}>
              {t('providers.empty.action')}
            </Button>
          }
        />
      )}
      {list &&
        list.length > 0 &&
        GROUPS.map((g) => {
          const items = list.filter((p) => categoryOf(p) === g);
          if (items.length === 0) return null;
          return (
            <section key={g} className="providers-group" aria-labelledby={`providers-group-${g}`}>
              <h2 className="providers-group__title" id={`providers-group-${g}`}>
                {t(`providers.group.${g}`)}
              </h2>
              <ul className="providers-list" aria-label={t(`providers.group.${g}`)}>
                {items.map((p) => (
                  <ProviderRow
                    key={p.id}
                    p={p}
                    status={statusOf(p.id)}
                    probe={probes[p.id]}
                    busy={busy[p.id]}
                    frozen={frozen}
                    onTest={() => void test(p)}
                    onEdit={() =>
                      setDraft({
                        ...freshProviderDraft(),
                        open: { key: p.id, editing: p, ...(etag ? { etag } : {}) },
                      })
                    }
                    onDelete={() => {
                      setDeleteError(null);
                      setDeleteNote(null);
                      setLastDeleted(p.id);
                      setDeleting(p);
                    }}
                  />
                ))}
              </ul>
            </section>
          );
        })}

      <Dialog
        open={deleting !== null && deleteConflict === null}
        title={t('providers.delete.title', { id: deleting?.id ?? lastDeleted })}
        closeLabel={t('providers.delete.close')}
        onClose={() => setDeleting(null)}
      >
        <div className="providers-dialog">
          <p className="providers-dialog__body">{t('providers.delete.body')}</p>
          {deleteError && <DeleteError e={deleteError} />}
          {deleteNote === 'unknown' && (
            <Banner tone="warn" title={t('providers.delete.unknownTitle')}>
              {t('providers.delete.unknownBody', { id: deleting?.id ?? lastDeleted })}
            </Banner>
          )}
          {deleteNote === 'gone' && (
            <Banner
              tone="info"
              title={t('providers.delete.gone', { id: deleting?.id ?? lastDeleted })}
            />
          )}
          <div className="providers-form__actions">
            <Button variant="quiet" onClick={() => setDeleting(null)}>
              {t('providers.delete.keep')}
            </Button>
            <Button
              variant="danger"
              busy={deleteBusy}
              disabled={frozen || deleteError?.type === 'in_use' || deleteNote === 'gone'}
              onClick={() => deleting && void remove(deleting)}
            >
              {t('providers.delete.confirm')}
            </Button>
          </div>
        </div>
      </Dialog>
      <PreconditionConflict
        open={deleteConflict !== null}
        mine={{ type: deleteConflict?.theirs.type ?? 'openai-compat' }}
        theirs={deleteConflict?.theirs}
        render={(v) =>
          v === deleteConflict?.theirs ? (
            <Summary v={v} />
          ) : (
            <p className="providers-dialog__body">{t('providers.delete.mine')}</p>
          )
        }
        busy={deleteBusy}
        keepLabel={t('conflict.deleteKeep')}
        takeLabel={t('conflict.deleteTake')}
        onKeepMine={() => deleting && deleteConflict && void remove(deleting, deleteConflict.etag)}
        onTakeTheirs={() => {
          setDeleteConflict(null);
          setDeleting(null);
        }}
        onClose={() => {
          setDeleteConflict(null);
          setDeleting(null);
        }}
      />
    </div>
  );
}

function DeleteError({ e }: { e: AdminApiError }) {
  const { t } = useTranslation();
  const routes = e.references?.['routes'] ?? [];
  const aliases = e.references?.['aliases'] ?? [];
  if (e.type === 'in_use' && routes.length + aliases.length > 0) {
    return (
      <Banner tone="error" title={t('providers.delete.inUse')}>
        {routes.length > 0 && <p>{t('providers.delete.routes', { names: routes.join(', ') })}</p>}
        {aliases.length > 0 && (
          <p>{t('providers.delete.aliases', { names: aliases.join(', ') })}</p>
        )}
        <p>{t('providers.delete.inUseFix')}</p>
      </Banner>
    );
  }
  return (
    <Banner tone="error" title={t('providers.row.failed')}>
      <Mono>{e.type}</Mono> {e.message || t('providers.row.noAnswer')}
    </Banner>
  );
}
