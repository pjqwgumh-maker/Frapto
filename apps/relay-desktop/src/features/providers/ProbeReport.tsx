// SPDX-License-Identifier: Apache-2.0
import { Lamp, Mono, type LampState } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { knownClasses, probeView } from '../keys/keyState';
import { ProbeLine, type ProbeState } from '../keys/ProbeLine';

/**
 * One connection check, in words: the lamp and facts of the probe, what to do about a
 * failure (by the class the server reported), and, when there are several, each key.
 */
export function ProbeReport({ probe }: { probe: ProbeState }) {
  const { t } = useTranslation();
  let fix: string | undefined;
  if (probe.kind === 'failed') fix = t('providers.fix.noRun');
  else if (probe.kind === 'done' && !probe.result.ok) {
    const cls = probeView(probe.result).cls ?? 'other';
    fix = t(`providers.fix.${(knownClasses as readonly string[]).includes(cls) ? cls : 'other'}`);
  }
  const keys = probe.kind === 'done' ? probe.result.keys : [];
  const showKeys = probe.kind === 'done' && (keys.length > 1 || keys.some((k) => !k.ok));
  return (
    <div className="providers-report">
      <ProbeLine probe={probe} />
      {fix && <p className="providers-report__fix">{fix}</p>}
      {showKeys && (
        <ul className="providers-report__keys" aria-label={t('providers.row.keysLabel')}>
          {keys.map((k, i) => {
            let state: LampState = 'ok';
            let label = t('providers.form.keyOk');
            if (k.disabled) {
              state = 'disabled';
              label = t('providers.form.keySkipped');
            } else if (!k.ok) {
              state = probeView({
                ok: false,
                kind: 'list_models',
                models: 0,
                latency_ms: 0,
                keys: [],
                ...(k.class ? { class: k.class } : {}),
              }).state;
              label = t('providers.form.keyBad');
            }
            return (
              <li key={`${k.ref ?? k.name ?? i}`}>
                <Lamp state={state} label={label} />
                <Mono>{k.name ?? k.ref}</Mono>
                {!k.ok && !k.disabled && k.class && (
                  <Mono className="providers-report__cls">{k.class}</Mono>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
