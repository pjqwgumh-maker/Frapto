// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Lamp, Mono, type LampState } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { classLabel, isKnownClass } from './classLabel';
import { sortedAttempts } from './logFilters';
import { formatMs } from '../dashboard/format';

type Attempt = Schemas['Attempt'];

function stateOf(cls: string | undefined): LampState {
  if (!cls) return 'ok'; // served: a solid lamp
  if (cls === 'key_disabled') return 'disabled'; // skipped, not failed: a ring
  return 'invalid'; // failed: a cross
}

/**
 * One request followed down a single cord: each jack is an attempt, in the order the relay
 * tried them. A failed attempt carries a cross and the reason in words; the cord goes on to
 * the next target. The final served attempt is the one with the heavy jack.
 */
export function AttemptTrace({
  attempts,
  outcome,
}: {
  attempts: Attempt[];
  /** How the request ended. A failed request has no served attempt, whatever the last one says. */
  outcome?: { status: number; class?: string | undefined };
}) {
  const { t, i18n } = useTranslation();
  const list = sortedAttempts({ attempts });
  if (list.length === 0) return <p className="trace__empty">{t('logs.trace.none')}</p>;
  const last = list[list.length - 1] as Attempt;
  const requestFailed = (outcome?.status ?? 0) >= 400;
  // An attempt with no class of its own, in a request that failed (a canceled one), carries
  // the request's reason: it did not serve anything.
  const classOf = (a: Attempt): string | undefined =>
    a.class ?? (requestFailed && a === last ? (outcome?.class ?? 'unclassified') : undefined);
  const served = !classOf(last);
  return (
    <div className="trace-wrap">
      <ol className="trace" aria-label={t('logs.trace.label')}>
        {list.map((a, i) => {
          const final = served && i === list.length - 1;
          const cls = classOf(a);
          const state = stateOf(cls);
          const label = cls
            ? classLabel(t, cls === 'unclassified' ? undefined : cls)
            : t('logs.trace.served');
          return (
            <li
              key={`${a.seq}-${i}`}
              className="trace__step"
              data-target={a.target}
              data-final={final ? 'true' : undefined}
              data-last={i === list.length - 1 ? 'true' : undefined}
            >
              <span className="trace__jack" aria-hidden="true">
                <Mono>{a.seq}</Mono>
              </span>
              <div className="trace__body">
                <Mono className="trace__target">{a.target}</Mono>
                <div className="trace__facts">
                  <Lamp state={state} label={label} />
                  {cls && cls !== 'unclassified' && !isKnownClass(cls) && (
                    <Mono className="trace__raw">{cls}</Mono>
                  )}
                  <span className="trace__key">
                    {t('logs.trace.key')} <Mono>{a.key_name || t('logs.trace.noKey')}</Mono>
                  </span>
                  {cls !== 'key_disabled' && (
                    <Mono className="trace__ms">{formatMs(a.duration_ms, i18n.language)}</Mono>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      {!served && (
        <p className="trace__end" role="note">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
            <circle cx="7" cy="7" r="6" fill="currentColor" />
            <path
              d="M4.75 4.75l4.5 4.5M9.25 4.75l-4.5 4.5"
              stroke="var(--on-lamp-red)"
              strokeWidth="1.5"
            />
          </svg>
          {t('logs.trace.endedFailed')}
        </p>
      )}
    </div>
  );
}
