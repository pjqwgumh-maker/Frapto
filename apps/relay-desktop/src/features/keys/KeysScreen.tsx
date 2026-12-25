// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, type Schemas } from '@frapto/api-client';
import { Banner, Button, Dialog, EmptyState, Mono } from '@frapto/ui';
import { ReadErrorState } from '../../app/ReadErrorState';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnection, useIsStale } from '../../app/connection/useConnectionState';
import { AddKeyDialog } from './AddKeyDialog';
import { KeyRow, type RowBusy } from './KeyRow';
import type { ProbeState } from './ProbeLine';
import { useKeys, useRefreshKeys } from './useKeys';
import './keys.css';

type Key = Schemas['Key'];
type RowError = { type: string; message: string };

function describe(e: unknown): RowError {
  return e instanceof AdminApiError
    ? { type: e.type, message: e.message }
    : { type: 'network_error', message: '' }; // shown as a fixed sentence, never as raw text
}

/**
 * Keys: write-only. A value goes in through the add dialog and never comes back;
 * the list shows what the server sends (a masked tail), and tests, switches and
 * deletes work on the key's id.
 */
export function KeysScreen() {
  const { t } = useTranslation();
  const { client } = useConnection();
  const frozen = useIsStale();
  const keys = useKeys();
  const refresh = useRefreshKeys();
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<Record<string, RowBusy>>({});
  const [probes, setProbes] = useState<Record<string, ProbeState>>({});
  const [errors, setErrors] = useState<Record<string, RowError | undefined>>({});
  const [deleting, setDeleting] = useState<Key | null>(null);
  // Kept after the dialog closes so its title does not go blank during the fade-out.
  const [lastDeleted, setLastDeleted] = useState('');
  const head = useRef<HTMLParagraphElement>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<AdminApiError | null>(null);

  const mark = (id: string, b: RowBusy) => setBusy((s) => ({ ...s, [id]: b }));
  const fail = (id: string, e: RowError | undefined) => setErrors((s) => ({ ...s, [id]: e }));

  async function test(k: Key) {
    if (!client) return;
    mark(k.id, 'test');
    fail(k.id, undefined);
    setProbes((s) => ({ ...s, [k.id]: { kind: 'running' } }));
    try {
      const result = await client.testKey(k.id);
      setProbes((s) => ({ ...s, [k.id]: { kind: 'done', result } }));
    } catch (e) {
      const d = describe(e);
      setProbes((s) => ({ ...s, [k.id]: { kind: 'failed', detail: d.type } }));
    } finally {
      mark(k.id, undefined);
    }
  }

  async function toggle(k: Key) {
    if (!client) return;
    mark(k.id, 'toggle');
    fail(k.id, undefined);
    try {
      await (k.disabled ? client.enableKey(k.id) : client.disableKey(k.id));
      await refresh();
    } catch (e) {
      fail(k.id, describe(e));
    } finally {
      mark(k.id, undefined);
    }
  }

  async function remove(k: Key) {
    if (!client) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await client.deleteKey(k.id);
      setDeleting(null);
      // The row (and the button that opened the dialog) is gone: land on the list's intro.
      head.current?.focus();
      setProbes((s) => Object.fromEntries(Object.entries(s).filter(([id]) => id !== k.id)));
      await refresh();
    } catch (e) {
      if (e instanceof AdminApiError) setDeleteError(e);
      else setDeleteError(new AdminApiError({ status: 0, type: 'network_error', message: '' }));
    } finally {
      setDeleteBusy(false);
    }
  }

  const list = keys.data?.keys;
  return (
    <div className="keys" data-testid="keys-screen">
      <header className="keys-head">
        <p className="keys-head__intro" ref={head} tabIndex={-1}>
          {t('keys.intro')}
        </p>
        {list && list.length > 0 && (
          <Button variant="primary" disabled={frozen} onClick={() => setAdding(true)}>
            {t('keys.add')}
          </Button>
        )}
      </header>

      {keys.isPending && <p className="keys-loading">{t('keys.loading')}</p>}
      {!keys.isPending && !list && (
        <ReadErrorState
          error={keys.error}
          title={t('keys.error.title')}
          body={t('keys.error.body')}
          retryLabel={t('keys.error.retry')}
          onRetry={() => void keys.refetch()}
        />
      )}
      {list && list.length === 0 && (
        <EmptyState
          title={t('keys.empty.title')}
          body={t('keys.empty.body')}
          action={
            <Button variant="primary" disabled={frozen} onClick={() => setAdding(true)}>
              {t('keys.add')}
            </Button>
          }
        />
      )}
      {list && list.length > 0 && (
        <ul className="keys-list" aria-label={t('keys.list.label')}>
          {list.map((k) => (
            <KeyRow
              key={k.id}
              k={k}
              probe={probes[k.id]}
              busy={busy[k.id]}
              frozen={frozen}
              error={errors[k.id]}
              onTest={() => void test(k)}
              onToggle={() => void toggle(k)}
              onDelete={() => {
                setDeleteError(null);
                setLastDeleted(k.name);
                setDeleting(k);
              }}
            />
          ))}
        </ul>
      )}

      <AddKeyDialog
        open={adding}
        onClose={() => {
          setAdding(false);
          // From the empty state the opener unmounts once a key is saved: focus would fall to <body>.
          queueMicrotask(() => {
            if (document.activeElement === document.body || !document.activeElement)
              head.current?.focus();
          });
        }}
        onChanged={() => void refresh()}
      />

      <Dialog
        open={deleting !== null}
        title={t('keys.delete.title', { name: deleting?.name ?? lastDeleted })}
        closeLabel={t('keys.add.close')}
        onClose={() => setDeleting(null)}
      >
        <div className="keys-add">
          <p className="keys-delete__body">{t('keys.delete.body')}</p>
          {deleteError && <DeleteError e={deleteError} />}
          <div className="keys-add__actions">
            <Button variant="quiet" onClick={() => setDeleting(null)}>
              {t('keys.delete.keep')}
            </Button>
            <Button
              variant="danger"
              busy={deleteBusy}
              disabled={frozen}
              onClick={() => deleting && void remove(deleting)}
            >
              {t('keys.delete.confirm')}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

function DeleteError({ e }: { e: AdminApiError }) {
  const { t } = useTranslation();
  const users = e.references?.['providers'];
  if (e.type === 'in_use' && users && users.length > 0) {
    return (
      <Banner tone="error" title={t('keys.delete.inUse', { providers: users.join(', ') })}>
        {t('keys.delete.inUseFix')}
      </Banner>
    );
  }
  return (
    <Banner tone="error" title={t('keys.row.failed')}>
      <Mono>{e.type}</Mono> {e.message || t('keys.row.noAnswer')}
    </Banner>
  );
}
