// SPDX-License-Identifier: Apache-2.0
//
// How much Frapto asks before it acts (Phase 4b T19, plan D12). Exactly two choices are offered: "Ask first" (`suggest`, the
// default) and "Edit files without asking" (`auto-edit`). There is no third one, in the page or in the words: the host refuses
// the strongest mode and trust grants, and this screen never offers a way to them.
//
//  - The current mode is always on screen, by name, and the note under each choice says what it allows.
//  - Going toward asking less is a decision the person makes on a slip (the approval slip's own paper): it names what becomes
//    automatic (files inside the work folder) and what still asks (commands, the network, anything outside), the focus starts on
//    Cancel, Enter never confirms, a key that repeats answers nothing, and the confirming key waits a moment after the slip appears.
//    Going back to "Ask first" needs no slip: it asks for more, not less.
//  - Nothing is remembered: the mode shown is the one the parent holds, so a fresh screen is "Ask first".
//  - The answer is the server's: the mode shown afterwards is the one it REPORTED. A request nobody answered is "not known
//    whether it took effect": the mode shown stays the last confirmed one and nothing is tried again.
//  - Not offered while a turn runs or after the connection ended, with the reason in words.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useAnnounce } from '../../app/live/announcer';
import { modeKey, modeNoteKey } from '../../coding/explain';
import type { ModeResult, SelectableMode } from '../../coding/session';
import { realClock, type SlipClock } from '../../ui/guard';
import { Slip as SlipPaper } from '../../ui/Slip';
import { APPROVAL_ARM_MS } from './Slip';
import './mode.css';

/** The confirming key waits as long as Allow on an approval slip. */
/** The mark before the "changing" words (a dotted ring: drawn, not read). */
const WORKING_MARK = '\u25CC ';

export const MODE_ARM_MS = APPROVAL_ARM_MS;

/** The only choices, in the order they are shown. */
export const SELECTABLE_MODES: readonly SelectableMode[] = ['suggest', 'auto-edit'];

export type ModeBlock = 'running' | 'closed';

type Notice = 'changed' | 'differs' | 'refused' | 'unknown' | 'running';

export interface ModePickerProps {
  /** The mode last reported by the server (or the one the next conversation will open with). Anything but the two is "cannot select". */
  mode: string;
  /** Why the mode cannot be changed now. */
  blocked?: ModeBlock;
  /** Asks for the mode. One call per decision; the parent never calls it twice for one press. */
  onChange: (mode: SelectableMode) => ModeResult | Promise<ModeResult>;
  clock?: SlipClock;
  armMs?: number;
}

function Ring(p: { on: boolean }) {
  return (
    <svg
      className="fd-mode__ring"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      data-on={p.on}
    >
      <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      {p.on && <circle cx="8" cy="8" r="3.5" fill="currentColor" />}
    </svg>
  );
}

const NOTICE_KEY: Readonly<Record<Notice, string>> = {
  changed: 'coding.mode.result.changed',
  differs: 'coding.mode.result.differs',
  refused: 'coding.mode.result.refused',
  unknown: 'coding.mode.result.unknown',
  running: 'coding.mode.result.running',
};
const ANNOUNCE_KEY: Readonly<Record<Notice, string>> = {
  changed: 'coding.announce.mode_changed',
  differs: 'coding.announce.mode_changed',
  refused: 'coding.announce.mode_refused',
  unknown: 'coding.announce.mode_unknown',
  running: 'coding.announce.mode_refused',
};

const isSelectable = (m: string): m is SelectableMode => m === 'suggest' || m === 'auto-edit';

export function ModePicker(p: ModePickerProps) {
  const { t } = useTranslation();
  const clock = p.clock ?? realClock;
  const armMs = p.armMs ?? MODE_ARM_MS;
  const legendId = useId();
  const explainId = useId();
  const reasonId = useId();
  const noticeId = useId();
  const [asking, setAsking] = useState(false);
  const [changing, setChanging] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const [said, setSaid] = useState(0);
  const lock = useRef(false);
  const alive = useRef(true);
  const refs = useRef(new Map<SelectableMode, HTMLButtonElement>());
  const back = useRef<SelectableMode | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // A turn began or the connection ended while the slip was open: the decision is not the person's any more.
  useEffect(() => {
    if (p.blocked !== undefined) setAsking(false);
  }, [p.blocked]);

  // A slip that was cancelled, and an answer, give the focus back to the choice.
  useLayoutEffect(() => {
    const b = back.current;
    if (b === null) return;
    back.current = null;
    refs.current.get(b)?.focus();
  }, [asking, changing]);

  const key = changing
    ? 'coding.announce.mode_changing'
    : notice !== undefined
      ? ANNOUNCE_KEY[notice]
      : '';
  useAnnounce('mode', key === '' ? '' : t(key), said);

  async function go(target: SelectableMode): Promise<void> {
    if (lock.current || p.blocked !== undefined) return;
    lock.current = true;
    setAsking(false);
    setNotice(undefined);
    setChanging(true);
    let r: ModeResult;
    try {
      r = await p.onChange(target);
    } catch {
      r = { kind: 'unknown' };
    }
    lock.current = false;
    if (!alive.current) return;
    setChanging(false);
    back.current = target;
    setSaid((n) => n + 1);
    switch (r.kind) {
      case 'changed':
        setNotice(r.mode === target ? 'changed' : 'differs');
        break;
      case 'turn_running':
        setNotice('running');
        break;
      case 'no_session':
      case 'refused':
        setNotice('refused');
        break;
      case 'unknown':
        setNotice('unknown');
        break;
    }
  }

  function choose(m: SelectableMode): void {
    if (changing || p.blocked !== undefined || m === p.mode) return;
    if (m === 'auto-edit') {
      // asking less is the person's explicit decision on a slip; nothing goes out yet
      setNotice(undefined);
      setAsking(true);
      return;
    }
    void go(m);
  }

  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>, at: number): void {
    const step =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? 1
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? -1
          : 0;
    if (step === 0 && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const n = SELECTABLE_MODES.length;
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (at + step + n) % n;
    // arrow keys only MOVE: choosing (and so the slip) is Enter, Space or a click
    refs.current.get(SELECTABLE_MODES[to]!)?.focus();
  }

  const current = t(modeKey(p.mode as never));
  const inGroup = isSelectable(p.mode);
  const tabbable: SelectableMode = inGroup ? (p.mode as SelectableMode) : 'suggest';
  const off = p.blocked !== undefined || changing;
  const riskLabel = `${t('coding.risk.label')}: ${t('coding.risk.medium')}`;

  return (
    <section
      className="fd-mode"
      aria-labelledby={legendId}
      aria-busy={changing ? true : undefined}
      data-mode={p.mode}
    >
      <p className="fd-mode__legend" id={legendId}>
        {t('coding.mode.legend')}
      </p>
      <p className="fd-mode__now" data-testid="mode-now">
        {t('coding.mode.current', { mode: current })}
      </p>
      <p className="fd-mode__explain" id={explainId}>
        {t('coding.mode.explain')}
      </p>
      <div
        className="fd-mode__group"
        role="radiogroup"
        aria-labelledby={legendId}
        aria-describedby={`${explainId}${p.blocked !== undefined ? ` ${reasonId}` : ''}`}
      >
        {SELECTABLE_MODES.map((m, i) => {
          const on = p.mode === m;
          const noteId = `${legendId}-${m}`;
          return (
            <div className="fd-mode__opt" key={m} data-on={on} data-mode={m}>
              <button
                ref={(el) => {
                  if (el) refs.current.set(m, el);
                  else refs.current.delete(m);
                }}
                type="button"
                role="radio"
                className="fd-mode__radio"
                aria-checked={on}
                aria-disabled={off ? true : undefined}
                aria-describedby={noteId}
                tabIndex={m === tabbable ? 0 : -1}
                onKeyDown={(e) => onKeyDown(e, i)}
                onClick={() => choose(m)}
              >
                <Ring on={on} />
                <span className="fd-mode__name">{t(modeKey(m))}</span>
              </button>
              <p className="fd-mode__note" id={noteId}>
                {t(modeNoteKey(m))}
              </p>
            </div>
          );
        })}
      </div>

      {!inGroup && <p className="fd-mode__odd">{t('coding.mode.unsupported')}</p>}

      {p.blocked !== undefined && (
        <p className="fd-mode__reason" id={reasonId}>
          {t(p.blocked === 'running' ? 'coding.mode.reason.running' : 'coding.mode.reason.closed')}
        </p>
      )}

      {asking && (
        <SlipPaper
          state="pending"
          risk="medium"
          riskLabel={riskLabel}
          tool={t('coding.mode.slip.tool')}
          stateLabel={t('coding.mode.slip.state')}
          labels={{ reject: t('coding.mode.slip.cancel'), approve: t('coding.mode.slip.confirm') }}
          onReject={() => {
            back.current = 'auto-edit';
            setAsking(false);
          }}
          onApprove={() => void go('auto-edit')}
          clock={clock}
          armMs={armMs}
        >
          <p className="fd-mode__becomes">{t('coding.mode.slip.becomes')}</p>
          <p className="fd-slip__fine">{t('coding.mode.slip.still_asks')}</p>
          <p className="fd-slip__fine">{t('coding.mode.slip.undo')}</p>
          <p className="fd-slip__fine">{t('coding.mode.slip.forget')}</p>
        </SlipPaper>
      )}

      {changing && (
        <p className="fd-mode__working">
          <span aria-hidden="true">{WORKING_MARK}</span>
          {t('coding.announce.mode_changing')}
        </p>
      )}
      {notice !== undefined && !changing && (
        <p className="fd-mode__result" id={noticeId} data-notice={notice}>
          <span aria-hidden="true" className="fd-mode__mark">
            {notice === 'changed' ? '\u25A0' : notice === 'unknown' ? '?' : '\u00D7'}
          </span>
          {t(NOTICE_KEY[notice], { mode: current })}
        </p>
      )}
    </section>
  );
}
