// SPDX-License-Identifier: Apache-2.0
import { Banner, Button, Field, Mono, controlClass } from '@frapto/ui';
import type { TFunction } from 'i18next';
import { useCallback, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnection } from '../../app/connection/useConnectionState';
import { useDedupedLive } from '../../app/live/announcer';
import { prefersReducedMotion } from '../dashboard/lampBoot';
import { DryMark, SimMark } from './SimMark';
import { attemptLabelKey, groupAttempts, isLit, outcomeOf, type Attempt } from './simulate/groups';
import { REASON_I18N, REASON_SHORT_I18N } from './simulate/reasons';
import { createTimeoutScheduler, type Scheduler } from './simulate/scheduler';
import { SIMULATE_ERROR_I18N, useSimulate, type SimulateState } from './simulate/useSimulate';
import type { Plan } from './simulate/plan';
import { DraftMark } from './editIcons';

/**
 * The simulate hook wired to the connection: the real scheduler (or the one a test gives), the
 * user's motion preference, and the relay client (which this layer can only ask to simulate, see
 * `SimulateClient`). It also remembers what was asked, so the board lights only an answer about the
 * route it shows. Lift it to the screen: the board and the bar under it share one run.
 */
export function useRouteSimulation(name: string, scheduler?: Scheduler, basis?: string) {
  const { client } = useConnection();
  const own = useMemo(() => createTimeoutScheduler(), []);
  const sim = useSimulate(name, {
    client,
    scheduler: scheduler ?? own,
    reduced: prefersReducedMotion(),
    ...(basis !== undefined ? { basis } : {}),
  });
  const [asked, setAsked] = useState<string | undefined>(undefined);
  const { run } = sim;
  const start = useCallback(
    (model: string) => {
      setAsked(model);
      void run(model);
    },
    [run],
  );
  return { ...sim, asked, start };
}

export type RouteSimulation = ReturnType<typeof useRouteSimulation>;

/** The one sentence a screen reader gets for a finished answer. Only the names come from the relay. */
export function outcomeSentence(t: TFunction, attempts: readonly Attempt[]): string {
  const o = outcomeOf(attempts);
  if (o.kind === 'empty') return t('routes.simulate.result.empty');
  if (o.kind === 'none') return t('routes.simulate.result.none');
  const first = t('routes.simulate.result.first', { target: o.target });
  if (o.held.length === 0) return first;
  const shown = o.held.slice(0, 3).map((a) => a.target);
  const names = `${shown.join(', ')}${o.held.length > shown.length ? '…' : ''}`;
  return `${first} ${t('routes.simulate.result.held', { count: o.held.length, names })}`;
}

const planOf = (s: SimulateState): Plan | undefined =>
  s.kind === 'playing' || s.kind === 'done' || s.kind === 'stale_unsaved' ? s.plan : undefined;

/**
 * The bar under the patchbay: the Simulate button, the route or model to ask about, the line that
 * says nothing is sent, and the order the relay answered with as a list. The list is the whole
 * answer in words (nothing here needs the cords or their motion to be understood); the board's
 * lighting repeats it. A finished answer is announced once, as one sentence.
 */
export function SimulateSlot(p: {
  sim: RouteSimulation;
  /** The route on the board. */
  route: string;
  /** Route names and models the relay may be asked about. */
  models: string[];
  /** The connection is lost: nothing can be asked. */
  stale: boolean;
}) {
  const { t } = useTranslation();
  const { state, unsaved, asked } = p.sim;
  const listId = useId();
  const [typed, setTyped] = useState({ route: p.route, value: p.route });
  const value = typed.route === p.route ? typed.value : p.route;
  const plan = planOf(state);
  const attempts = useMemo(() => (plan ? groupAttempts(plan) : []), [plan]);
  const lit = state.kind === 'playing' ? state.lit : Number.POSITIVE_INFINITY;
  const playing = state.kind === 'playing';

  const outcome = plan ? outcomeSentence(t, attempts) : '';
  const sentence =
    plan && state.kind === 'stale_unsaved' ? `${outcome} ${t('routes.simulate.unsaved')}` : outcome;
  const heard = useDedupedLive(sentence);
  const elsewhere = plan !== undefined && asked !== undefined && asked !== p.route;

  return (
    <section className="sim" aria-label={t('routes.simulate.title')} data-sim-state={state.kind}>
      <div className="sim__bar">
        <Field label={t('routes.simulate.model')}>
          {(id, aria) => (
            <>
              <input
                {...aria}
                id={id}
                className={`${controlClass} fr-mono sim__model`}
                list={listId}
                autoComplete="off"
                spellCheck={false}
                value={value}
                onChange={(e) => setTyped({ route: p.route, value: e.target.value })}
              />
              <datalist id={listId}>
                {p.models.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </>
          )}
        </Field>
        <Button
          variant="secondary"
          busy={state.kind === 'loading'}
          disabled={p.stale}
          onClick={() => p.sim.start(value.trim())}
          // A held Enter sends keydown again and again, each a click: that is not a second question.
          onKeyDown={(e) => {
            if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
          }}
        >
          {state.kind === 'loading' ? t('routes.simulate.running') : t('routes.simulate.button')}
        </Button>
      </div>
      <p className="sim__dry">
        <DryMark />
        <span>{t('routes.simulate.dry')}</span>
        <span className="sim__scope">{t('routes.simulate.scope')}</span>
      </p>
      {unsaved && (
        <p className="sim__note" data-kind="unsaved">
          <DraftMark unsaved />
          <span>{t('routes.simulate.unsaved')}</span>
        </p>
      )}
      {elsewhere && (
        <p className="sim__note" data-kind="elsewhere">
          <SimMark kind="try" />
          <span>{t('routes.simulate.elsewhere', { model: asked, route: p.route })}</span>
        </p>
      )}
      {state.kind === 'error' && (
        <Banner tone="error" title={t('routes.simulate.error.title')}>
          {t(SIMULATE_ERROR_I18N[state.type])}
        </Banner>
      )}
      {plan && (
        <p className="sim__result" aria-hidden="true">
          {outcome}
        </p>
      )}
      {plan && attempts.length > 0 && (
        <>
          <ol
            className="sim__list"
            aria-label={
              state.kind === 'stale_unsaved'
                ? t('routes.simulate.list.saved')
                : t('routes.simulate.list')
            }
          >
            {attempts.map((a) => (
              <AttemptRow
                key={a.target}
                a={a}
                lit={isLit(a, lit)}
                fresh={playing && a.startStep === lit}
              />
            ))}
          </ol>
          {plan.truncated && (
            <p className="sim__note sim__note--plain">
              {t('routes.simulate.truncated', { count: plan.steps.length })}
            </p>
          )}
        </>
      )}
      <p className="fr-sr" role="status" aria-live="polite" data-testid="sim-live">
        {heard}
      </p>
    </section>
  );
}

function AttemptRow(p: { a: Attempt; lit: boolean; fresh: boolean }) {
  const { t } = useTranslation();
  const { a } = p;
  const held = a.visual === 'skipped';
  const label = t(attemptLabelKey(a));
  const keys = a.keys.slice(0, 4).join(', ') + (a.keys.length > 4 ? '…' : '');
  return (
    <li
      className="sim__row"
      data-visual={a.visual}
      data-first={a.first ? 'true' : undefined}
      data-lit={p.lit ? 'true' : 'false'}
      data-fresh={p.fresh ? 'true' : undefined}
    >
      <Mono className="sim__n">{a.n}</Mono>
      <Mono className="sim__target" title={a.target}>
        {a.target}
      </Mono>
      <span className="sim__what">
        <SimMark kind={held ? 'skipped' : a.first ? 'first' : 'try'} />
        <span className="sim__label">{label}</span>
        {held && a.reason && <span className="sim__short">{t(REASON_SHORT_I18N[a.reason])}</span>}
      </span>
      {keys !== '' && <span className="sim__keys">{t('routes.simulate.keys', { keys })}</span>}
      {held && a.reason && <span className="sim__why">{t(REASON_I18N[a.reason])}</span>}
    </li>
  );
}
