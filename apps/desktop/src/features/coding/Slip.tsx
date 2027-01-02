// SPDX-License-Identifier: Apache-2.0
//
// The approval slip of the coding screen (Phase 4b T16): the one place where a person's press becomes "yes".
//
//  - A slip answers ONLY the request it was drawn for (its own approval id and session), and only one slip can be answered at a
//    time: the first of those that wait. The others say that they wait and have no buttons.
//  - The focus starts on Reject. It does not jump out of text the person is typing (it comes when the typing stopped), and a key
//    that was down when the slip appeared, a repeating key, and a key pressed before the buttons were armed answer nothing. Enter
//    never allows. Allow answers only to the pointer or a whole Space press, after a short wait measured by the injected clock.
//  - "Every time in this conversation" is a separate control that opens a confirmation first (AlwaysDialog).
//  - After an answer the slip says "sent", never "allowed": only the server's word (`approval.resolved`) makes it allowed or
//    rejected. If that word does not come, the outcome is "unknown". When the time runs out it says so and it is rejected.
//  - Whatever ends a waiting request without the person (time, cancel, stop, disconnect, unmount) answers reject in the
//    controller; this file never answers for anyone.
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import type { ApprovalDecision, ApprovalRequest } from '@frapto/app-server-client';
import { useAnnounce } from '../../app/live/announcer';
import {
  canOfferAlways,
  type ApprovalClock,
  type ApprovalController,
  type PendingApproval,
} from '../../coding/approval/controller';
import { explainAction } from '../../coding/explain';
import type { ToolView } from '../../coding/reducer';
import { realClock } from '../../ui/guard';
import { Slip as SlipPaper } from '../../ui/Slip';
import { AlwaysDialog } from './AlwaysDialog';
import type { Ending } from './approvalEnding';
import { requestOf } from './ledgerModel';
import type { PendingSlipParts } from './ToolEntry';

/** How long Allow (and the dialog's "Allow only this one") waits after it appears before it answers. */
export const APPROVAL_ARM_MS = 700;
/** How long the server has to confirm an answer before the outcome is shown as unknown. */
export const APPROVAL_CONFIRM_MS = 10_000;
/** The focus does not leave a text field until there were no key presses in it for this long. */
export const TYPING_QUIET_MS = 1000;

type View =
  | { kind: 'live'; entry: PendingApproval; ahead: number }
  | { kind: 'sent' }
  | { kind: 'unknown' }
  | { kind: 'expired' }
  | { kind: 'withdrawn' }
  | { kind: 'waiting' };

interface Rec {
  toolCallId: string;
  answer?: ApprovalDecision;
  ended?: Ending;
  unknown?: boolean;
}

export interface ApprovalSlips {
  /** The live request of a waiting action. */
  requestFor(toolCallId: string): ApprovalRequest | undefined;
  /** Draws the slip of a waiting action (for `ToolEntry.pendingSlip`). */
  pendingSlip(parts: PendingSlipParts): ReactNode;
  /** The word of a settled slip when it ended without the server's word; undefined otherwise. */
  slipWord(tool: ToolView): string | undefined;
  endingOf(toolCallId: string): Ending | undefined;
}

export interface ApprovalSlipOptions {
  clock?: ApprovalClock;
  armMs?: number;
  confirmMs?: number;
}

function isEditable(x: EventTarget | Element | null): boolean {
  if (!(x instanceof HTMLElement)) return false;
  return (
    x.tagName === 'TEXTAREA' ||
    x.tagName === 'INPUT' ||
    x.tagName === 'SELECT' ||
    x.isContentEditable
  );
}

const MAX_RECS = 64;

export function useApprovalSlips(
  ctl: ApprovalController,
  o: ApprovalSlipOptions = {},
): ApprovalSlips {
  const { t } = useTranslation();
  const clock = o.clock ?? realClock;
  const armMs = o.armMs ?? APPROVAL_ARM_MS;
  const confirmMs = o.confirmMs ?? APPROVAL_CONFIRM_MS;
  const snap = useSyncExternalStore(ctl.subscribe, ctl.pending, ctl.pending);
  const recs = useRef(new Map<string, Rec>());
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const typedAt = useRef(Number.NEGATIVE_INFINITY);

  // What happened to a request that is no longer waiting is decided at the moment the controller lets go of it.
  useEffect(() => {
    let prev = ctl.pending();
    const timers = new Set<unknown>();
    const off = ctl.subscribe(() => {
      const cur = ctl.pending();
      for (const e of prev) {
        if (cur.some((x) => x.approvalId === e.approvalId)) continue;
        const rec = recs.current.get(e.approvalId) ?? { toolCallId: e.toolCallId };
        if (rec.ended === undefined)
          rec.ended =
            rec.answer !== undefined
              ? 'answered'
              : clock.now() >= e.deadline - 50
                ? 'expired'
                : 'withdrawn';
        recs.current.set(e.approvalId, rec);
        if (recs.current.size > MAX_RECS)
          recs.current.delete(recs.current.keys().next().value as string);
        if (rec.ended === 'answered') {
          const h = clock.setTimeout(() => {
            timers.delete(h);
            rec.unknown = true;
            bump();
          }, confirmMs);
          timers.add(h);
        }
      }
      prev = cur;
      bump();
    });
    const onKey = (e: KeyboardEvent) => {
      if (isEditable(e.target)) typedAt.current = clock.now();
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      off();
      document.removeEventListener('keydown', onKey, true);
      for (const h of timers) clock.clearTimeout(h);
    };
  }, [ctl, clock, confirmMs]);

  const byTool = useCallback((id: string) => snap.find((x) => x.toolCallId === id), [snap]);

  const recFor = (tool: ToolView): Rec | undefined => {
    if (tool.approvalId !== undefined) {
      const r = recs.current.get(tool.approvalId);
      if (r !== undefined) return r;
    }
    for (const r of recs.current.values()) if (r.toolCallId === tool.toolCallId) return r;
    return undefined;
  };

  const answer = useCallback(
    (req: ApprovalRequest, d: ApprovalDecision) => {
      const prev = recs.current.get(req.approvalId);
      recs.current.set(req.approvalId, { ...prev, toolCallId: req.toolCallId, answer: d });
      // the person's own press: this request's id and the session the card showed
      ctl.decide(req.approvalId, d, req.sessionId);
    },
    [ctl],
  );

  return {
    requestFor: (id) => byTool(id)?.req,
    endingOf: (id) => {
      for (const r of recs.current.values()) if (r.toolCallId === id) return r.ended;
      return undefined;
    },
    slipWord: (tool) => {
      const r = recFor(tool);
      if (r === undefined || tool.approval !== 'cancelled') return undefined;
      if (r.ended === 'expired') return t('coding.approval.expired');
      if (r.ended === 'answered') return t('coding.approval.unknown');
      return undefined;
    },
    pendingSlip: (parts) => {
      const id = parts.request?.approvalId ?? parts.tool.approvalId ?? parts.tool.toolCallId;
      const index = snap.findIndex((x) => x.approvalId === id);
      const rec = recFor(parts.tool);
      let view: View;
      if (index >= 0) view = { kind: 'live', entry: snap[index]!, ahead: index };
      else if (rec?.ended === 'answered')
        view = { kind: rec.unknown === true ? 'unknown' : 'sent' };
      else if (rec?.ended === 'expired') view = { kind: 'expired' };
      else if (rec?.ended === 'withdrawn') view = { kind: 'withdrawn' };
      else view = { kind: 'waiting' };
      return (
        <ApprovalSlip
          key={id}
          parts={parts}
          view={view}
          clock={clock}
          armMs={armMs}
          typedAt={typedAt}
          onAnswer={answer}
        />
      );
    },
  };
}

function clockText(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function ApprovalSlip(p: {
  parts: PendingSlipParts;
  view: View;
  clock: ApprovalClock;
  armMs: number;
  typedAt: { current: number };
  onAnswer: (req: ApprovalRequest, d: ApprovalDecision) => void;
}) {
  const { t } = useTranslation();
  const { parts, view, clock } = p;
  const wrap = useRef<HTMLDivElement>(null);
  const alwaysBtn = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const [tick, again] = useReducer((n: number) => n + 1, 0);
  const live = view.kind === 'live';
  const head = view.kind === 'live' && view.ahead === 0;
  const entry = view.kind === 'live' ? view.entry : undefined;

  // the clock on the slip: by the injected clock, refreshed once a second
  useEffect(() => {
    if (!live) return;
    const h = clock.setTimeout(again, 1000);
    return () => clock.clearTimeout(h);
  }, [live, clock, tick]);

  // The focus goes to Reject when this slip becomes the one to answer, but not out of a text field that is being typed in.
  useEffect(() => {
    if (!head) return;
    let h: unknown;
    const go = () => {
      const a = document.activeElement;
      const quiet = clock.now() - p.typedAt.current;
      if (isEditable(a) && quiet < TYPING_QUIET_MS) {
        h = clock.setTimeout(go, TYPING_QUIET_MS - quiet);
        return;
      }
      wrap.current?.querySelector<HTMLButtonElement>('button[data-act="reject"]')?.focus();
    };
    go();
    return () => clock.clearTimeout(h);
  }, [head, clock, p.typedAt]);

  // a request that is gone closes its dialog
  useEffect(() => {
    if (!head) setAsking(false);
  }, [head]);

  const x = useMemo(() => explainAction(parts.request ?? requestOf(parts.tool)), [parts]);
  const phase =
    view.kind === 'sent'
      ? 'coding.announce.approval_sent'
      : view.kind === 'unknown'
        ? 'coding.announce.approval_unknown'
        : view.kind === 'expired'
          ? 'coding.announce.approval_expired'
          : '';
  useAnnounce('approval', phase === '' ? '' : t(phase));

  const req = entry?.req;
  const offer = req !== undefined && head && canOfferAlways(req);
  const left = entry !== undefined ? entry.deadline - clock.now() : 0;

  let state: 'pending' | 'cancelled' = 'pending';
  let word = t('coding.work.slip.pending');
  let note: string | undefined;
  switch (view.kind) {
    case 'sent':
      word = t('coding.approval.sent');
      note = t('coding.approval.sent_note');
      break;
    case 'unknown':
      state = 'cancelled';
      word = t('coding.approval.unknown');
      note = t('coding.approval.unknown_note');
      break;
    case 'expired':
      state = 'cancelled';
      word = t('coding.approval.expired');
      note = t('coding.approval.expired_note');
      break;
    case 'withdrawn':
      state = 'cancelled';
      word = t('coding.approval.withdrawn');
      note = t('coding.approval.cancelled');
      break;
    case 'waiting':
      note = t('coding.work.waiting_plain');
      break;
    case 'live':
      if (view.ahead > 0) note = t('coding.approval.queued', { n: view.ahead });
      break;
  }

  const more =
    offer && req !== undefined ? (
      <button
        ref={alwaysBtn}
        type="button"
        className="fd-slip__btn"
        data-act="always"
        aria-haspopup="dialog"
        aria-expanded={asking}
        onClick={() => setAsking(true)}
      >
        {t('coding.approval.always')}
      </button>
    ) : undefined;

  const what = x.command !== undefined ? [x.command.text] : x.paths.items.map((i) => i.text);

  return (
    <div ref={wrap} className="fd-slip-wrap" data-view={view.kind}>
      <SlipPaper
        state={state}
        risk={parts.risk}
        riskLabel={parts.riskLabel}
        tool={parts.name}
        stateLabel={word}
        labels={{ reject: t('coding.approval.reject'), approve: t('coding.approval.allow') }}
        onReject={() => req !== undefined && p.onAnswer(req, 'reject')}
        onApprove={() => req !== undefined && p.onAnswer(req, 'approve')}
        clock={clock}
        armMs={p.armMs}
        actions={head ? 'on' : 'off'}
        autoFocus={false}
        more={more}
      >
        {parts.body}
        {live && (
          <>
            <p className="fd-slip__time">
              {t('coding.approval.time_left', { time: clockText(left) })}
            </p>
            <p className="fd-slip__fine">{t('coding.approval.default_note')}</p>
          </>
        )}
        {note !== undefined && <p className="fd-slip__fine">{note}</p>}
        {asking && head && req !== undefined && (
          <AlwaysDialog
            kind={x.command !== undefined ? 'command' : 'file'}
            what={what}
            clock={clock}
            armMs={p.armMs}
            onNo={() => {
              setAsking(false);
              alwaysBtn.current?.focus();
            }}
            onYes={() => {
              setAsking(false);
              p.onAnswer(req, 'approve_always');
            }}
          />
        )}
      </SlipPaper>
    </div>
  );
}
