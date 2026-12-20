// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError, type Schemas } from '@frapto/api-client';
import { Banner, Button, Dialog } from '@frapto/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PreconditionConflict } from '../../app/conflict/PreconditionConflict';
import { useConnection } from '../../app/connection/useConnectionState';
import { qk } from '../../app/queries/keys';
import { RouteOrder } from './RouteOrder';

/**
 * Deleting a route. Asks first; names what still points at it when Relay says
 * it is in use; and when the config moved since the list was read (412), shows
 * the route as it is now and asks again instead of deleting by surprise.
 */
export function DeleteRouteDialog(p: {
  open: boolean;
  name: string;
  etag: string | undefined;
  frozen: boolean;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { client } = useConnection();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AdminApiError | null>(null);
  const [note, setNote] = useState<'unknown' | 'gone' | null>(null);
  const [conflict, setConflict] = useState<{ theirs: Schemas['Route']; etag: string } | null>(null);

  const refresh = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: qk.routes }),
      qc.invalidateQueries({ queryKey: qk.health }),
      qc.invalidateQueries({ queryKey: qk.config }),
    ]);
  };
  const close = () => {
    if (busy) return;
    setError(null);
    setNote(null);
    setConflict(null);
    p.onClose();
  };

  async function remove(etag: string | undefined) {
    if (!client || busy) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await client.deleteRoute(p.name, etag);
      setConflict(null);
      await refresh();
      p.onDeleted();
    } catch (e) {
      setConflict(null);
      if (e instanceof NetworkError || (e instanceof AdminApiError && e.status === 504)) {
        setNote('unknown');
        await refresh();
      } else if (e instanceof AdminApiError && e.status === 404) {
        setNote('gone');
        await refresh();
      } else if (e instanceof AdminApiError && e.status === 412) {
        await refresh();
        try {
          const cur = await client.getRoute(p.name);
          setConflict({ theirs: cur.route, etag: cur.etag });
        } catch (e2) {
          if (e2 instanceof AdminApiError && e2.status === 404) setNote('gone');
          else setError(e2 instanceof AdminApiError ? e2 : null);
        }
      } else if (e instanceof AdminApiError) setError(e);
      else setNote('unknown');
    } finally {
      setBusy(false);
    }
  }

  const refs = error?.type === 'in_use' ? error.references : undefined;
  return (
    <>
      <Dialog
        open={p.open && conflict === null}
        title={t('routes.delete.title', { name: p.name })}
        closeLabel={t('routes.delete.close')}
        onClose={close}
      >
        <div className="routes-dialog">
          <p className="routes-dialog__note">{t('routes.delete.body', { name: p.name })}</p>
          {error && error.type === 'in_use' ? (
            <Banner tone="warn" title={t('routes.delete.inUse', { name: p.name })}>
              {refs?.['defaults'] && refs['defaults'].length > 0 && (
                <span className="routes-detail">
                  {t('routes.delete.defaults', { names: refs['defaults'].join(', ') })}
                </span>
              )}
              {refs?.['aliases'] && refs['aliases'].length > 0 && (
                <span className="routes-detail">
                  {t('routes.delete.aliases', { names: refs['aliases'].join(', ') })}
                </span>
              )}
              <span className="routes-detail">{t('routes.delete.inUseFix')}</span>
            </Banner>
          ) : (
            error && (
              <Banner tone="warn" title={error.type}>
                {error.message}
              </Banner>
            )
          )}
          {note === 'unknown' && (
            <Banner tone="warn" title={t('routes.delete.unknownTitle')}>
              {t('routes.delete.unknownBody', { name: p.name })}
            </Banner>
          )}
          {note === 'gone' && (
            <Banner tone="info" title={t('routes.delete.gone', { name: p.name })} />
          )}
          <div className="routes-dialog__actions">
            <Button variant="quiet" onClick={close}>
              {t('routes.delete.keep')}
            </Button>
            <Button
              variant="danger"
              busy={busy}
              disabled={p.frozen || error?.type === 'in_use' || note === 'gone'}
              onClick={() => void remove(p.etag)}
            >
              {t('routes.delete.confirm')}
            </Button>
          </div>
        </div>
      </Dialog>
      <PreconditionConflict
        open={p.open && conflict !== null}
        mine={{ gone: true }}
        theirs={conflict?.theirs}
        render={(v) =>
          v === conflict?.theirs ? (
            <RouteOrder name={p.name} targets={conflict?.theirs.targets ?? []} other={[]} />
          ) : (
            <p className="routes-dialog__note">{t('routes.delete.mine')}</p>
          )
        }
        busy={busy}
        keepLabel={t('conflict.deleteKeep')}
        takeLabel={t('routes.delete.keep')}
        onKeepMine={() => conflict && void remove(conflict.etag)}
        onTakeTheirs={() => {
          setConflict(null);
          p.onClose();
        }}
        onClose={() => {
          setConflict(null);
        }}
      />
    </>
  );
}
