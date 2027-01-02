// SPDX-License-Identifier: Apache-2.0
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import type { Ending } from './approvalEnding';
import { useTranslation } from 'react-i18next';
import type { ApprovalRequest } from '@frapto/app-server-client';
import { compose, currentAnnouncer, useAnnounce } from '../../app/live/announcer';
import type { CancelReason } from '../../coding/approval/controller';
import type { SendState, ToolView, TranscriptView, TurnView } from '../../coding/reducer';
import { Cord } from '../../ui/Cord';
import { Entry } from '../../ui/Entry';
import { AnswerText } from '../ledger/AnswerText';
import { safeText } from '../ledger/safeText';
import { turnCord, turnNotes } from './ledgerModel';
import { PastExchanges } from './PastExchanges';
import { ToolEntry, type PendingSlipParts } from './ToolEntry';
import './ledger.css';

/** One sentence of the announcer per state of a turn (short, fixed, never the text of the answer). */
const SAID: Readonly<Record<TurnView['status'], string>> = {
  running: 'coding.announce.turn_started',
  complete: 'coding.announce.turn_complete',
  aborted: 'coding.announce.turn_stopped',
  error: 'coding.announce.turn_failed',
  unknown: 'coding.announce.turn_unknown',
};

function Turn(p: {
  turn: TurnView;
  request: string | undefined;
  current: boolean;
  requestFor?: ((toolCallId: string) => ApprovalRequest | undefined) | undefined;
  pendingSlip?: ((parts: PendingSlipParts) => ReactNode) | undefined;
  slipWord?: ((tool: ToolView) => string | undefined) | undefined;
  workspace?: string | undefined;
}) {
  const { t } = useTranslation();
  const tn = p.turn;
  const running = tn.status === 'running';
  const cord = turnCord(tn);
  const notes = turnNotes(tn);
  const mark = t(p.current ? 'coding.ledger.this' : 'coding.ledger.earlier');
  return (
    <div
      className="fd-cl__turn"
      data-current={p.current ? 'true' : undefined}
      data-status={tn.status}
    >
      {p.request !== undefined && (
        <Entry role="user" speaker={t('entry.you')} time={mark}>
          <div className="fd-plain">{safeText(p.request)}</div>
        </Entry>
      )}
      {tn.tools.map((tool, i) => (
        <ToolEntry
          key={tool.toolCallId}
          tool={tool}
          index={i + 1}
          turnRunning={running}
          request={tool.approval === 'pending' ? p.requestFor?.(tool.toolCallId) : undefined}
          pendingSlip={p.pendingSlip}
          slipWord={p.slipWord}
          workspace={p.workspace}
        />
      ))}
      <Entry
        role="answer"
        speaker={t('entry.answer')}
        time=""
        cord={<Cord state={cord.state} label={t(cord.key)} />}
        foot={
          notes.length > 0 ? (
            <>
              {notes.map((n) => (
                <p key={n.key} className="fd-note">
                  {n.n === undefined ? t(n.key) : t(n.key, { n: n.n })}
                </p>
              ))}
            </>
          ) : undefined
        }
      >
        {tn.text !== '' && <AnswerText text={tn.text} />}
      </Entry>
    </div>
  );
}

function endedKey(a: ToolView['approval'], ending: Ending | undefined): string | undefined {
  switch (a) {
    case 'approved':
      return 'coding.announce.approval_allowed';
    case 'rejected':
      return 'coding.announce.approval_rejected';
    case 'cancelled':
      return ending === 'expired'
        ? 'coding.announce.approval_expired'
        : ending === 'answered'
          ? 'coding.announce.approval_unknown'
          : 'coding.announce.approval_cancelled';
    default:
      return undefined;
  }
}

/**
 * The ledger of the coding screen: for every request, the person's words, the work (one entry for every action the model
 * proposed) and the answer, in a single column (Phase 4b T15).
 *
 *  - The turn of the LAST send is "this request"; every other is "an earlier request", and a turn that is over never looks
 *    like the answer of now: the mark follows the send (`send.sendId`), so in the frame right after a press, before the new
 *    turn is in the list, no turn is current and the request is shown as being sent.
 *  - `requests` holds what the person typed for each send (the reducer does not keep it).
 *  - Waiting approvals are handed to `pendingSlip` (the approval screen draws the slip and its two buttons); with none the
 *    entries only say they wait. `requestFor` gives the live request of a waiting action.
 *  - The ledger has no live region of its own. The one announcer is told a short fixed sentence per change of state; the
 *    text of the answer and of any tool is never offered to it.
 *  - Whatever makes the screen go away (unmount, the conversation ending) rejects every waiting approval through `approvals`.
 */
export function Ledger(p: {
  turns: readonly TurnView[];
  send: SendState;
  requests: ReadonlyMap<string, string>;
  transcript?: readonly TranscriptView[] | undefined;
  requestFor?: ((toolCallId: string) => ApprovalRequest | undefined) | undefined;
  pendingSlip?: ((parts: PendingSlipParts) => ReactNode) | undefined;
  /** The word of a settled slip when the screen knows how it really ended (time ran out, outcome unknown). */
  slipWord?: ((tool: ToolView) => string | undefined) | undefined;
  /** How a withdrawn request ended, for the one announcer. */
  endingOf?: ((toolCallId: string) => Ending | undefined) | undefined;
  approvals?: { rejectAll(reason: CancelReason): void } | undefined;
  /** The conversation is over (closed, or the connection was lost). */
  ended?: boolean | undefined;
  /** The folder the person chose: the paths of a proposed change are checked against it. */
  workspace?: string | undefined;
}) {
  const { t } = useTranslation();
  const currentId = p.send.sendId;
  const current = p.turns.find((x) => x.sendId === currentId);
  const sendingNow =
    p.send.phase === 'active' &&
    currentId !== undefined &&
    !p.turns.some((x) => x.sendId === currentId);
  const sendingText = currentId === undefined ? undefined : p.requests.get(currentId);

  // The one announcer says how the current turn is going (and that a permission is asked or was withdrawn), once per change.
  const sentence = useMemo(() => {
    if (current === undefined) return '';
    const parts = [t(SAID[Object.hasOwn(SAID, current.status) ? current.status : 'unknown'])];
    if (current.tools.some((x) => x.approval === 'pending'))
      parts.push(t('coding.announce.approval_asked'));
    else if (current.tools.some((x) => x.approval === 'cancelled'))
      parts.push(t('coding.announce.approval_cancelled'));
    return compose(parts);
  }, [current, t]);
  useAnnounce('turn', sentence);

  // A permission that was waiting and has ended is said once, in a fixed sentence (never the text of the tool).
  const seen = useRef(new Map<string, ToolView['approval']>());
  const endingOf = useRef(p.endingOf);
  endingOf.current = p.endingOf;
  useEffect(() => {
    let said: string | undefined;
    const now = new Map<string, ToolView['approval']>();
    for (const tn of p.turns)
      for (const tool of tn.tools) {
        now.set(tool.toolCallId, tool.approval);
        if (seen.current.get(tool.toolCallId) !== 'pending') continue;
        const key = endedKey(tool.approval, endingOf.current?.(tool.toolCallId));
        if (key !== undefined) said = key;
      }
    seen.current = now;
    if (said !== undefined) currentAnnouncer().say('approval', t(said));
  }, [p.turns, t]);

  // Nobody is left waiting when the screen goes away or the conversation is over: the answer is "no".
  const approvals = useRef(p.approvals);
  approvals.current = p.approvals;
  useEffect(() => {
    const a = p.approvals;
    return () => a?.rejectAll('unmounted');
  }, [p.approvals]);
  useEffect(() => {
    if (p.ended === true) approvals.current?.rejectAll('session_closed');
  }, [p.ended]);

  const showPast = p.transcript !== undefined && p.transcript.length > 0;
  const empty = !showPast && p.turns.length === 0 && !sendingNow;
  return (
    <section
      className="fd-cl"
      aria-label={t('coding.ledger.label')}
      aria-busy={current?.status === 'running' ? true : undefined}
    >
      {showPast && <PastExchanges items={p.transcript!} />}
      {empty && <p className="fd-cl__empty">{t('coding.ledger.empty')}</p>}
      {p.turns.map((tn) => (
        <Turn
          key={tn.sendId}
          turn={tn}
          request={p.requests.get(tn.sendId)}
          current={tn.sendId === currentId}
          requestFor={p.requestFor}
          pendingSlip={p.pendingSlip}
          slipWord={p.slipWord}
          workspace={p.workspace}
        />
      ))}
      {sendingNow && (
        <div className="fd-cl__turn" data-current="true" data-status="sending">
          {sendingText !== undefined && (
            <Entry role="user" speaker={t('entry.you')} time={t('coding.ledger.this')}>
              <div className="fd-plain">{safeText(sendingText)}</div>
            </Entry>
          )}
          <Entry
            role="answer"
            speaker={t('entry.answer')}
            time=""
            cord={<Cord state="pending" label={t('coding.cord.sending')} />}
            foot={<p className="fd-note">{t('coding.ledger.sending')}</p>}
          >
            {null}
          </Entry>
        </div>
      )}
    </section>
  );
}
