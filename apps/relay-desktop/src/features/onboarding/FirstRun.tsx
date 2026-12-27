// SPDX-License-Identifier: Apache-2.0
import { Button, CordTerminalIcon, Lamp, Mono } from '@frapto/ui';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { useIsStale } from '../../app/connection/useConnectionState';
import { ReadErrorState } from '../../app/ReadErrorState';
import { AddKeyDialog } from '../keys/AddKeyDialog';
import { useRefreshKeys } from '../keys/useKeys';
import { ProviderForm } from '../providers/ProviderForm';
import { useRefreshProviders } from '../providers/useProviders';
import { CreateRouteDialog } from '../routes/CreateRouteDialog';
import { STEPS, type SetupStep } from './steps';
import { useSetupProgress } from './useSetupProgress';
import './onboarding.css';

/** The button of each step has the name the same action has on its own screen. */
const ACTION = {
  key: 'keys.add',
  provider: 'providers.add',
  route: 'routes.edit.create',
  test: 'test.send',
} as const;

type View = 'steps' | 'provider';
type Dialog = 'key' | 'route' | null;

/**
 * Four connections, patched in order. A step is "done" when the server has the thing it
 * makes, so the list follows edits made anywhere (the CLI, the config file). It opens the
 * same dialogs the other screens use; nothing about it is stored in the browser.
 */
export function FirstRun() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const stale = useIsStale();
  const { loading, failed, error, retry, progress, skipped, skipKey } = useSetupProgress();
  const refreshKeys = useRefreshKeys();
  const refreshProviders = useRefreshProviders();
  const [view, setView] = useState<View>('steps');
  const [dialog, setDialog] = useState<Dialog>(null);
  const list = useRef<HTMLOListElement>(null);
  const first = useRef(true);
  const current = progress.current;

  // When the step moves on (its button is gone) or a dialog closes, land on the next action.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (dialog !== null || view !== 'steps') return;
    const active = document.activeElement;
    if (active && active !== document.body && !list.current?.contains(active)) return;
    list.current?.querySelector<HTMLElement>('[aria-current="step"] button')?.focus();
  }, [current, dialog, view]);

  if (view === 'provider') {
    return (
      <div className="firstrun" data-testid="first-run">
        <ProviderForm onBack={() => setView('steps')} onChanged={() => void refreshProviders()} />
      </div>
    );
  }
  if (loading) return <p className="firstrun-note">{t('onboarding.loading')}</p>;
  if (failed) {
    return (
      <ReadErrorState
        error={error}
        title={t('dashboard.error.title')}
        body={t('dashboard.error.body')}
        retryLabel={t('dashboard.error.retry')}
        onRetry={retry}
        divider={false}
      />
    );
  }

  const act: Record<SetupStep, () => void> = {
    key: () => setDialog('key'),
    provider: () => setView('provider'),
    route: () => setDialog('route'),
    test: () => navigate('/test'),
  };
  return (
    <div className="firstrun" data-testid="first-run">
      <header className="firstrun-head">
        <h2 className="firstrun-head__title">{t('onboarding.title')}</h2>
        <p className="firstrun-head__intro">{t('onboarding.intro')}</p>
      </header>
      <ol className="setup" aria-label={t('onboarding.steps')} ref={list}>
        {STEPS.map((s, i) => {
          const done = progress.done.includes(s);
          const state = done ? 'done' : s === current ? 'next' : 'waiting';
          return (
            <li
              key={s}
              className="setup-step"
              data-state={state}
              data-step={s}
              {...(state === 'next' ? { 'aria-current': 'step' as const } : {})}
            >
              <span className="setup-tag" aria-hidden="true">
                <Mono>{i + 1}</Mono>
              </span>
              <div className="setup-body">
                <h3 className="setup-title">{t(`onboarding.${s}.title`)}</h3>
                <p className="setup-text">{t(`onboarding.${s}.body`)}</p>
              </div>
              <div className="setup-side">
                {state === 'done' &&
                  (s === 'key' && skipped ? (
                    <Lamp state="disabled" label={t('onboarding.state.skipped')} />
                  ) : (
                    <Lamp state="ok" label={t('onboarding.state.done')} />
                  ))}
                {state === 'waiting' && (
                  <Lamp state="unknown" label={t('onboarding.state.waiting')} />
                )}
                {state === 'next' && (
                  <>
                    <span className="setup-next">
                      <CordTerminalIcon size={16} />
                      {t('onboarding.state.next')}
                    </span>
                    <Button variant="primary" disabled={stale && s !== 'test'} onClick={act[s]}>
                      {t(ACTION[s])}
                    </Button>
                    {s === 'key' && (
                      <Button variant="secondary" onClick={skipKey}>
                        {t('onboarding.key.skip')}
                      </Button>
                    )}
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      <p className="firstrun-manual">
        {t('onboarding.manual')}{' '}
        <Link className="firstrun-link" to="/settings">
          {t('onboarding.manualLink')}
        </Link>
      </p>

      <AddKeyDialog
        open={dialog === 'key'}
        onClose={() => setDialog(null)}
        onChanged={() => void refreshKeys()}
      />
      <CreateRouteDialog
        open={dialog === 'route'}
        existing={[]}
        onCreated={() => setDialog(null)}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}
