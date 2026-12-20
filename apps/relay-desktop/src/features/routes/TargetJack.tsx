// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Lamp, Mono, type LampState } from '@frapto/ui';
import { useTranslation } from 'react-i18next';

/** One target on the panel: a socket for the cords, the try-order plate, the name and what is wrong with it. */
export function TargetJack(p: {
  id: string;
  orders: number[];
  state: LampState;
  health: Schemas['TargetHealth'] | undefined;
  maxDailyUsd: number | undefined;
  warnings: string[];
}) {
  const { t, i18n } = useTranslation();
  const stateLabel = t(`shell.lamp.${p.state}`);
  const plate = p.orders.map((n) => `${n}.`).join(', ');
  const name = plate ? `${plate} ${p.id}, ${stateLabel}` : `${p.id}, ${stateLabel}`;

  const money = (n: number) =>
    new Intl.NumberFormat(i18n.language, { style: 'currency', currency: 'USD' }).format(n);
  const time = (iso: string) =>
    new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit' }).format(
      new Date(iso),
    );

  const h = p.health;
  const facts: string[] = [];
  if (h) {
    facts.push(
      h.keys_total === 0
        ? t('routes.jack.noKey')
        : t('routes.jack.keys', { ok: h.keys_available, count: h.keys_total }),
    );
  }
  if (p.maxDailyUsd) facts.push(t('routes.jack.cap', { amount: money(p.maxDailyUsd) }));
  if (h?.open_until && h.breaker !== 'closed') {
    facts.push(t('routes.jack.until', { time: time(h.open_until) }));
  }

  return (
    <li
      className="pb-jack"
      aria-label={name}
      data-state={p.state}
      data-used={plate ? 'true' : 'false'}
    >
      <span
        className="pb-socket"
        data-jack-socket={p.id}
        data-live={plate ? 'true' : 'false'}
        aria-hidden="true"
      />
      <span className="pb-jack__plate">
        {plate && <Mono className="pb-jack__order">{plate}</Mono>}
      </span>
      <Mono className="pb-jack__name" title={p.id}>
        {p.id}
      </Mono>
      <span className="pb-jack__lamp">
        <Lamp state={p.state} label={stateLabel} />
      </span>
      {facts.length > 0 && (
        <span className="pb-jack__facts">
          {facts.map((f) => (
            <span key={f}>{f}</span>
          ))}
        </span>
      )}
      {p.warnings.map((w) => (
        <span key={w} className="pb-jack__warn">
          <Lamp state="degraded" label={t('routes.jack.warning')} compact />
          <span>{w}</span>
        </span>
      ))}
    </li>
  );
}
