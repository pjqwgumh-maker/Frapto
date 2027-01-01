// SPDX-License-Identifier: Apache-2.0
import { Banner, Button, Dialog, EmptyState } from '@frapto/ui';
import { ReadErrorState } from '../../app/ReadErrorState';
import { useMemo, useRef, useState } from 'react';
import { AskAssistant } from '../../app/shell/AskAssistant';
import { useTranslation } from 'react-i18next';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';
import { PreconditionConflict } from '../../app/conflict/PreconditionConflict';
import { useIsStale } from '../../app/connection/useConnectionState';
import { AddTargetDialog } from './AddTargetDialog';
import { CreateRouteDialog } from './CreateRouteDialog';
import { DeleteRouteDialog } from './DeleteRouteDialog';
import { Patchbay } from './Patchbay';
import { RouteEditorBar } from './RouteEditorBar';
import { RouteOrder } from './RouteOrder';
import { SimulateSlot, useRouteSimulation } from './SimulateSlot';
import { replayView } from './simulate/replayView';
import type { Scheduler } from './simulate/scheduler';
import { jackStatusOf, providerOf, targetId } from './layout';
import { targetsEqual } from './reorder';
import { EditorStoreProvider, useHeldRoute } from './editorStore';
import { errorLine, rebaseAmbiguous } from './saveRoute';
import { useRouteEditor } from './useRouteEditor';
import { useRoutes } from './useRoutes';
import './routes.css';

/** What the model box suggests: every route name, then every target, once each. */
function modelNames(
  routes: readonly { name: string; targets: Parameters<typeof targetId>[0][] }[],
) {
  const all = [...routes.map((r) => r.name), ...routes.flatMap((r) => r.targets.map(targetId))];
  return [...new Set(all.filter((n) => n !== ''))];
}

/** Routes: the names your apps call and the targets each one tries, in order. */
export function RoutesScreen(p: { scheduler?: Scheduler } = {}) {
  return (
    <EditorStoreProvider>
      <RoutesBody scheduler={p.scheduler} />
    </EditorStoreProvider>
  );
}

function RoutesBody({ scheduler }: { scheduler: Scheduler | undefined }) {
  const { t } = useTranslation();
  const { name: wanted } = useParams();
  const navigate = useNavigate();
  const stale = useIsStale();
  const { list, routes, etag, health, providers, warnings } = useRoutes();

  const found = routes?.find((r) => r.name === wanted);
  // A route with unsaved edits stays on screen even if it vanishes from the list: it is the user's
  // work, and the conflict flow, not a refresh, decides what happens to it.
  const held = useHeldRoute();
  const editName = held ?? found?.name ?? routes?.[0]?.name ?? '';
  const editor = useRouteEditor(editName);
  const { dirty, draft, status } = editor.state;
  const live = routes?.find((r) => r.name === editName);
  const current = live ?? (held ? editor.state.base : undefined);
  // The dry run of the route on the board; the board and the bar under it share it.
  const sim = useRouteSimulation(editName, scheduler, etag);

  const [creating, setCreating] = useState(false);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [savedFor, setSavedFor] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<unknown>(null);

  // Leaving with unsaved edits asks first. Our own navigations (after a delete) pass.
  const bypass = useRef(false);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      !bypass.current && dirty && currentLocation.pathname !== nextLocation.pathname,
  );
  const go = (to: string) => {
    bypass.current = true;
    void navigate(to);
    queueMicrotask(() => {
      bypass.current = false;
    });
  };

  // The selected route as the panel shows it: with the draft laid over it.
  const view = useMemo(() => {
    const all = routes ?? [];
    const withDraft = all.map((r) =>
      r.name === current?.name && dirty ? { ...r, targets: draft } : r,
    );
    return current && !live ? [...withDraft, { ...current, targets: draft }] : withDraft;
  }, [routes, current, live, dirty, draft]);

  const createDialog = (
    <CreateRouteDialog
      open={creating}
      existing={routes?.map((r) => r.name) ?? []}
      onCreated={(n) => {
        setCreating(false);
        void navigate(`/routes/${encodeURIComponent(n)}`);
      }}
      onClose={() => setCreating(false)}
    />
  );

  if (list.isPending) return <p className="routes-note">{t('routes.loading')}</p>;
  if (!routes || !current) {
    if (routes && routes.length === 0) {
      return (
        <>
          <EmptyState
            title={t('routes.empty.title')}
            body={t('routes.empty.body')}
            action={
              <span className="routes-empty-actions">
                <Button variant="primary" disabled={stale} onClick={() => setCreating(true)}>
                  {t('routes.edit.create')}
                </Button>
                <Link className="routes-link" to="/settings">
                  {t('routes.empty.action')}
                </Link>
              </span>
            }
          />
          {createDialog}
        </>
      );
    }
    return (
      <ReadErrorState
        error={list.error}
        title={t('routes.error.title')}
        body={t('routes.error.body')}
        retryLabel={t('routes.error.retry')}
        onRetry={() => void list.refetch()}
      />
    );
  }

  const rh = health?.find((r) => r.name === current.name);
  const ready = draft.filter((tg) => {
    const id = targetId(tg);
    const keys = providers?.find((x) => x.id === providerOf(id))?.keys;
    return (
      jackStatusOf(
        rh?.targets.find((x) => x.target === id),
        keys,
      ).state === 'ok'
    );
  }).length;
  const busy = status === 'saving' || editor.resolving;
  const locked = stale || busy || status === 'conflict';
  const conflict = editor.conflict;
  const conflictOpen = status === 'conflict' && dismissed !== conflict;
  const theirs = conflict?.theirs ?? null;
  const unchangedOnServer =
    theirs !== null && targetsEqual(theirs.targets, editor.state.base.targets);
  const mergeNote =
    theirs === null
      ? t('routes.conflict.gone', { name: current.name })
      : unchangedOnServer
        ? t('routes.conflict.unrelated', { name: current.name })
        : rebaseAmbiguous(draft, editor.state.base.targets, theirs.targets)
          ? t('routes.conflict.mergeAmbiguous')
          : t('routes.conflict.merge');
  const err = editor.error;

  async function save() {
    setDismissed(null);
    const r = await editor.save();
    if (r === 'saved') setSavedFor(current?.name ?? null);
  }

  async function keepMine() {
    const r = await editor.resolveKeepMine();
    if (r === 'saved') setSavedFor(current?.name ?? null);
  }

  return (
    <div className="routes" data-testid="routes-screen">
      <header className="routes-head">
        <p className="routes-head__intro">{t('routes.intro')}</p>
        <div className="routes-head__actions">
          <Button variant="secondary" disabled={stale} onClick={() => setCreating(true)}>
            {t('routes.edit.create')}
          </Button>
          {current && (
            <AskAssistant
              label={t('assistant.entry.route.button')}
              question={t('assistant.entry.route.question', { name: current.name })}
              scope={{ kind: 'route', name: current.name }}
            />
          )}
        </div>
      </header>
      {wanted && !found && !held && (
        <Banner tone="info" title={t('routes.missing.title', { name: wanted })}>
          {t('routes.missing.body', { name: wanted, shown: current.name })}
        </Banner>
      )}
      <p className="routes-summary" role="status" aria-live="polite">
        {rh
          ? t('routes.summary', { name: current.name, count: draft.length, ready })
          : t('routes.summaryUnchecked', { name: current.name, count: draft.length })}
      </p>
      <RouteEditorBar
        name={current.name}
        dirty={dirty}
        saving={busy}
        saved={savedFor === current.name && !dirty}
        frozen={stale || status === 'conflict'}
        onSave={() => void save()}
        onDiscard={() => editor.discard()}
        onAdd={() => setAdding(true)}
        onDelete={() => setDeleting(true)}
      />
      {status === 'conflict' && !conflictOpen && (
        <Banner tone="warn" title={t('routes.conflict.pending')}>
          <Button variant="secondary" onClick={() => setDismissed(null)}>
            {t('routes.conflict.review')}
          </Button>
        </Banner>
      )}
      {status === 'error' && editor.unknownOutcome && (
        <Banner tone="warn" title={t('routes.edit.unknown.title')}>
          {t('routes.edit.unknown.body')}
        </Banner>
      )}
      {status === 'error' && !editor.unknownOutcome && err && (
        <Banner tone="warn" title={t('routes.edit.error.title')}>
          {err.status === 422 ? (
            <>
              <span className="routes-detail">{t('routes.edit.error.refused')}</span>
              {editor.problems.general.length > 0 && (
                <ul className="routes-problems">
                  {editor.problems.general.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <span className="routes-detail">{errorLine(err)}</span>
          )}
        </Banner>
      )}
      <Patchbay
        routes={view}
        selected={current.name}
        onSelect={(n) => void navigate(`/routes/${encodeURIComponent(n)}`)}
        health={health}
        providers={providers}
        // The lint paths index into the saved config, not into a draft.
        warnings={dirty ? [] : warnings}
        stale={stale}
        edit={{
          disabled: locked,
          onMove: editor.move,
          onRemove: editor.remove,
          problems: editor.problems.byIndex,
        }}
        replay={replayView(sim.state, sim.asked, current.name)}
      />
      <SimulateSlot sim={sim} route={current.name} models={modelNames(routes)} stale={stale} />

      {createDialog}
      <AddTargetDialog
        open={adding}
        route={current.name}
        category={current.category ?? 'chat'}
        existing={draft}
        onAdd={(tg) => {
          editor.add(tg);
          setAdding(false);
        }}
        onClose={() => setAdding(false)}
      />
      <DeleteRouteDialog
        open={deleting}
        name={current.name}
        etag={etag}
        frozen={stale}
        onDeleted={() => {
          setDeleting(false);
          editor.discard();
          go('/routes');
        }}
        onClose={() => setDeleting(false)}
      />
      <PreconditionConflict
        open={conflictOpen}
        mine={{ side: 'mine', targets: draft }}
        theirs={{ side: 'theirs', targets: theirs?.targets ?? [], gone: theirs === null }}
        render={(v) => {
          const x = v as { side: 'mine' | 'theirs'; targets: typeof draft; gone?: boolean };
          if (x.gone) return <p className="ro-empty">{t('routes.conflict.deleted')}</p>;
          return (
            <RouteOrder
              name={current.name}
              targets={x.targets}
              other={x.side === 'mine' ? (theirs?.targets ?? []) : draft}
            />
          );
        }}
        busy={editor.resolving}
        keepDisabled={theirs === null}
        keepLabel={t('routes.conflict.keepMine')}
        note={mergeNote}
        onKeepMine={() => void keepMine()}
        onTakeTheirs={() => editor.resolveTakeTheirs()}
        onClose={() => setDismissed(conflict)}
      />
      <Dialog
        open={blocker.state === 'blocked'}
        title={t('routes.leave.title')}
        closeLabel={t('routes.leave.close')}
        onClose={() => blocker.reset?.()}
      >
        <div className="routes-dialog">
          <p className="routes-dialog__note">{t('routes.leave.body', { name: current.name })}</p>
          <div className="routes-dialog__actions">
            <Button variant="primary" onClick={() => blocker.reset?.()}>
              {t('routes.leave.stay')}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                editor.discard();
                blocker.proceed?.();
              }}
            >
              {t('routes.leave.go')}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
