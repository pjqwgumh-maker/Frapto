// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Lamp, Mono } from '@frapto/ui';
import { useId, type CSSProperties, type HTMLAttributes, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { DownIcon, GripIcon, RemoveIcon, UpIcon } from './editIcons';
import type { JackSim, JackStatus } from './layout';
import { SimMark } from './SimMark';
import { REASON_SHORT_I18N } from './simulate/reasons';

/** What an editable jack gets from the sortable list around it. */
export interface JackEdit {
  sid: string;
  index: number;
  total: number;
  /** Stale or saving: the controls stay but do nothing. */
  disabled: boolean;
  /** What Relay refused about this target when the order was saved. */
  problems: string[];
  setNodeRef: Ref<HTMLLIElement>;
  setHandleRef: Ref<HTMLButtonElement>;
  style: CSSProperties;
  dragging: boolean;
  handle: HTMLAttributes<HTMLButtonElement>;
  onUp(): void;
  onDown(): void;
  onRemove(): void;
}

/** One target on the panel: a socket for the cords, the try-order plate, the name and what is wrong with it. */
export function TargetJack(p: {
  id: string;
  orders: number[];
  status: JackStatus;
  health: Schemas['TargetHealth'] | undefined;
  maxDailyUsd: number | undefined;
  warnings: string[];
  edit?: JackEdit;
  /** What a replay says about this target, once it has been lit. */
  sim?: JackSim | undefined;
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
  const probId = `${uid}-problem`;
  const e = p.edit;
  // Named by order, target and state; the facts and warnings are its description.
  // Neither replaces the content, so a reader browsing the list still reaches all of it.
  return (
    <li
      className="pb-jack"
      aria-labelledby={`${uid}-order ${uid}-name ${uid}-lamp`}
      ref={e?.setNodeRef}
      style={e?.style}
      data-sid={e?.sid}
      data-dragging={e?.dragging ? 'true' : undefined}
      data-invalid={e && e.problems.length > 0 ? 'true' : undefined}
      aria-describedby={
        [
          facts.length > 0 ? factsId : '',
          p.warnings.length > 0 ? warnId : '',
          e && e.problems.length > 0 ? probId : '',
        ]
          .filter(Boolean)
          .join(' ') || undefined
      }
      data-state={p.status.state}
      data-editable={e ? 'true' : undefined}
      data-used={plate ? 'true' : 'false'}
      data-sim={p.sim?.lit ? p.sim.visual : undefined}
      data-sim-fresh={p.sim?.lit && p.sim.fresh ? 'true' : undefined}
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
      {e && (
        <span className="pb-jack__tools">
          <button
            type="button"
            className="pb-tool pb-tool--grip"
            ref={e.setHandleRef}
            {...e.handle}
            aria-label={t('routes.jack.grip', { name: p.id, pos: e.index + 1, total: e.total })}
            data-act="grip"
          >
            <GripIcon size={18} />
          </button>
          <button
            type="button"
            className="pb-tool"
            data-act="up"
            aria-label={t('routes.jack.up', { name: p.id })}
            aria-disabled={e.disabled || e.index === 0 ? 'true' : undefined}
            onClick={() => {
              if (!e.disabled && e.index > 0) e.onUp();
            }}
          >
            <UpIcon size={18} />
          </button>
          <button
            type="button"
            className="pb-tool"
            data-act="down"
            aria-label={t('routes.jack.down', { name: p.id })}
            aria-disabled={e.disabled || e.index === e.total - 1 ? 'true' : undefined}
            onClick={() => {
              if (!e.disabled && e.index < e.total - 1) e.onDown();
            }}
          >
            <DownIcon size={18} />
          </button>
          <button
            type="button"
            className="pb-tool"
            data-act="remove"
            aria-label={t('routes.jack.remove', { name: p.id })}
            aria-disabled={e.disabled ? 'true' : undefined}
            onClick={() => {
              if (!e.disabled) e.onRemove();
            }}
          >
            <RemoveIcon size={18} />
          </button>
        </span>
      )}
      {e && e.problems.length > 0 && (
        <span className="pb-jack__problems" id={probId}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
            <circle cx="7" cy="7" r="6" fill="currentColor" />
            <path
              d="M4.75 4.75l4.5 4.5M9.25 4.75l-4.5 4.5"
              stroke="var(--on-lamp-red)"
              strokeWidth="1.5"
            />
          </svg>
          <span>
            <span className="pb-jack__src">{t('routes.jack.refused')}</span> {e.problems.join(' ')}
          </span>
        </span>
      )}
      {p.sim && !p.sim.lit && (
        // Keeps the row's height while the replay is still on its way, so the board does not
        // shift under the cords at every step.
        <span className="pb-jack__sim" aria-hidden="true" data-lit="false">
          {'\u00a0'}
        </span>
      )}
      {p.sim?.lit && (
        // A visual echo of the replay list under the board, which is the text a reader gets.
        <span
          className="pb-jack__sim"
          aria-hidden="true"
          data-visual={p.sim.visual}
          data-first={p.sim.first ? 'true' : undefined}
          data-fresh={p.sim.fresh ? 'true' : undefined}
        >
          <SimMark kind={p.sim.visual === 'skipped' ? 'skipped' : p.sim.first ? 'first' : 'try'} />
          <span className="pb-jack__sim-n">{t('routes.simulate.attempt', { n: p.sim.n })}</span>
          <span>
            {p.sim.first
              ? t('routes.simulate.row.first')
              : p.sim.visual === 'skipped'
                ? t('routes.simulate.row.held')
                : t('routes.simulate.row.next')}
          </span>
          {p.sim.reason && <span>{t(REASON_SHORT_I18N[p.sim.reason])}</span>}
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
