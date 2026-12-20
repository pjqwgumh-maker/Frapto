// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Lamp, Mono } from '@frapto/ui';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { JackStatus } from './layout';

/** One target on the panel: a socket for the cords, the try-order plate, the name and what is wrong with it. */
export function TargetJack(p: {
  id: string;
  orders: number[];
  status: JackStatus;
  health: Schemas['TargetHealth'] | undefined;
  maxDailyUsd: number | undefined;
  warnings: string[];
}) {
  const { t, i18n } = useTranslation();
  const uid = useId();
  const stateLabel = t(`routes.state.${p.status.reason}`);
  const plate = p.orders.map((n) => `${n}.`).join(', ');

  const money = (n: number) =>
    new Intl.NumberFormat(i18n.language, { style: 'currency', currency: 'USD' }).format(n);
  const time = (iso: string) =>
    new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit' }).format(
      new Date(iso),
    );

  const h = p.health;
  const facts: string[] = [];
  if (h) {
    if (h.keys_total > 0) {
      facts.push(t('routes.jack.keys', { ok: h.keys_available, count: h.keys_total }));
    }
  }
  if (p.maxDailyUsd) facts.push(t('routes.jack.cap', { amount: money(p.maxDailyUsd) }));
  if (h?.open_until && h.breaker !== 'closed') {
    facts.push(t('routes.jack.until', { time: time(h.open_until) }));
  }

  const factsId = `${uid}-facts`;
  const warnId = `${uid}-warn`;
  // Named by order, target and state; the facts and warnings are its description.
  // Neither replaces the content, so a reader browsing the list still reaches all of it.
  return (
    <li
      className="pb-jack"
      aria-labelledby={`${uid}-order ${uid}-name ${uid}-lamp`}
      aria-describedby={
        [facts.length > 0 ? factsId : '', p.warnings.length > 0 ? warnId : '']
          .filter(Boolean)
          .join(' ') || undefined
      }
      data-state={p.status.state}
      data-used={plate ? 'true' : 'false'}
    >
      <span
        className="pb-socket"
        data-jack-socket={p.id}
        data-live={plate ? 'true' : 'false'}
        aria-hidden="true"
      />
      {plate && (
        <span className="pb-jack__plate">
          <Mono className="pb-jack__order" id={`${uid}-order`}>
            {plate}
          </Mono>
        </span>
      )}
      <Mono className="pb-jack__name" id={`${uid}-name`} title={p.id}>
        {p.id}
      </Mono>
      <span className="pb-jack__lamp" id={`${uid}-lamp`}>
        <Lamp state={p.status.state} label={stateLabel} />
      </span>
      {facts.length > 0 && (
        <span className="pb-jack__facts" id={factsId}>
          {facts.map((f) => (
            <span key={f}>{f}</span>
          ))}
        </span>
      )}
      {p.warnings.length > 0 && (
        <span className="pb-jack__warns" id={warnId}>
          {p.warnings.map((w) => (
            <span key={w} className="pb-jack__warn">
              <Lamp state="degraded" label={t('routes.jack.warning')} compact />
              <span>
                <span className="pb-jack__src">{t('routes.jack.serverMessage')}</span>{' '}
                <span>{knownWarning(w, t)}</span>
              </span>
            </span>
          ))}
        </span>
      )}
    </li>
  );
}

/** Known server messages are shown in the UI language; anything else is shown as the server wrote it. */
function knownWarning(message: string, t: (k: string) => string): string {
  return /max_daily_usd is not enforced/.test(message) ? t('routes.warn.chatCap') : message;
}
