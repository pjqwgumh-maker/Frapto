// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Lamp, Mono } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { formatMs } from '../dashboard/format';
import { knownClasses, probeView } from './keyState';

export type ProbeState =
  | { kind: 'running' }
  | { kind: 'done'; result: Schemas['ProbeResult'] }
  /** The check itself could not run (offline, keychain timeout). `detail` is the server's type, never a value. */
  | { kind: 'failed'; detail?: string };

/** One probe outcome as a lamp (shape + words) with the facts the server reported. */
export function ProbeLine({ probe }: { probe: ProbeState }) {
  const { t, i18n } = useTranslation();
  if (probe.kind === 'running') {
    return (
      <p className="keys-probe" role="status">
        <Lamp state="unknown" label={t('keys.add.checking')} />
      </p>
    );
  }
  if (probe.kind === 'failed') {
    return (
      <p className="keys-probe" role="status">
        <Lamp state="down" label={t('keys.probe.failed')} />
        {probe.detail && <Mono className="keys-probe__fact">{probe.detail}</Mono>}
      </p>
    );
  }
  const r = probe.result;
  const v = probeView(r);
  const known = (knownClasses as readonly string[]).includes(v.cls ?? '');
  let label: string;
  if (r.ok) {
    label = r.kind === 'resolve_only' ? t('keys.probe.resolveOnly') : t('keys.probe.ok');
  } else {
    label = t(`keys.probe.class.${known ? (v.cls as string) : 'other'}`);
  }
  return (
    <p className="keys-probe" role="status">
      <Lamp state={v.state} label={label} />
      {r.ok && r.kind === 'list_models' && (
        <span className="keys-probe__fact">{t('keys.probe.models', { n: r.models })}</span>
      )}
      {!r.ok && !known && v.cls && <Mono className="keys-probe__fact">{v.cls}</Mono>}
      {r.ok && r.keys.length === 0 && (
        <span className="keys-probe__fact">{t('keys.probe.noKeys')}</span>
      )}
      <Mono className="keys-probe__fact">{formatMs(r.latency_ms, i18n.language)}</Mono>
    </p>
  );
}
