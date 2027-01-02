// SPDX-License-Identifier: Apache-2.0
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { realClock, useArm, useKeys, type SlipClock } from './guard';
import { Risk, type RiskLevel } from './Risk';
import { useReducedMotion } from './useReducedMotion';

/**
 * Where an approval stands. A slip is pending while a person has not answered; the other three are how it
 * ended: allowed, turned back, or withdrawn (the server cancelled it, or it ran out of time).
 */
export type SlipState = 'pending' | 'approved' | 'rejected' | 'cancelled';

const GLYPH: Record<SlipState, string> = {
  pending: 'wait', // three dots: waiting
  approved: 'check',
  rejected: 'return',
  cancelled: 'void',
};

/** The perforation: dotted while pending, closed once allowed, cut (long dashes) when turned back, faint when withdrawn. */
const PERF: Record<SlipState, string> = {
  pending: 'dotted',
  approved: 'closed',
  rejected: 'cut',
  cancelled: 'faint',
};

function Glyph({ state }: { state: SlipState }) {
  return (
    <svg
      className="fd-slip__glyph"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      data-glyph={GLYPH[state]}
    >
      {state === 'pending' && (
        <>
          <circle cx="3" cy="8" r="1.6" fill="currentColor" />
          <circle cx="8" cy="8" r="1.6" fill="currentColor" />
          <circle cx="13" cy="8" r="1.6" fill="currentColor" />
        </>
      )}
      {state === 'approved' && <path d="m2.5 8.5 3.6 3.6 7.4-8" className="fd-slip__stroke" />}
      {state === 'rejected' && (
        <path d="M13 3v5.5H3.5M6.5 5.5l-3 3 3 3" className="fd-slip__stroke" />
      )}
      {state === 'cancelled' && (
        <>
          <circle cx="8" cy="8" r="5.5" className="fd-slip__stroke" />
          <path d="m4.2 11.8 7.6-7.6" className="fd-slip__stroke" />
        </>
      )}
    </svg>
  );
}

/** The top edge: a row of holes that says "this has not been torn off yet". Round notches bite into both ends. */
function Perforation({ state }: { state: SlipState }) {
  return (
    <svg className="fd-slip__perf" data-perf={PERF[state]} aria-hidden="true" focusable="false">
      <line className="fd-slip__perfline" x1="0" x2="100%" y1="1" y2="1" />
      <circle className="fd-slip__notch" cx="0" cy="1" r="6" />
      <circle className="fd-slip__notch" cx="100%" cy="1" r="6" />
    </svg>
  );
}

export type { SlipClock };

export interface SlipProps {
  state: SlipState;
  risk: RiskLevel;
  /** The word for the risk, translated ("Risk: low"). */
  riskLabel: string;
  /** What the action is, in the interface's own plain words ("Rewrite part of a file"). Never the model's. */
  tool: string;
  /**
   * The word for the state, translated ("Waiting for you"). The slip has no live region of its own: a change that
   * comes from the background (cancelled, timed out) is said by the app's one announcer, as for every ambient sentence.
   */
  stateLabel: string;
  labels: { reject: string; approve: string };
  onReject: () => void;
  onApprove: () => void;
  /** Small print at the end of the button row while pending ("9:42 left"). */
  note?: string;
  /** More buttons after Allow (the scoped, confirmed one). They are the caller's own and come last. */
  more?: ReactNode;
  /** Move the keyboard focus to Reject when the slip appears (default). Turn off only where it would jump the page. */
  autoFocus?: boolean;
  clock?: SlipClock;
  /**
   * How long the buttons wait before they answer (default 0). While waiting, Allow is marked `aria-disabled` and a key press
   * on either button is ignored, so a key the person was holding when the slip appeared cannot answer it.
   */
  armMs?: number;
  /** `off`: the slip is pending but has no buttons (answer sent, or waiting behind another). */
  actions?: 'on' | 'off';
  children: ReactNode;
}

/**
 * The approval slip: one strip of paper slipped into the ledger. Its dotted top edge is the meaning of the
 * state ("not yet torn off"): allowing closes it, rejecting cuts it and leaves the slip beside the ledger.
 *
 * Allowing is the heavy act: Reject is first, is a solid key and takes the focus; Allow is second, is only
 * outlined, and does not answer to Enter (a click or Space only), there is no shortcut, and an answer is taken
 * once. Once the slip is no longer pending it has no buttons at all, so a click that arrives late has nothing
 * to press. The slip never calls a handler on its own: every path that ends without a person pressing Allow
 * leaves Allow uncalled.
 */
export function Slip(p: SlipProps) {
  const ids = { state: useId(), tool: useId(), risk: useId() };
  const root = useRef<HTMLDivElement>(null);
  const reject = useRef<HTMLButtonElement>(null);
  const answered = useRef(false);
  // The slip moves once, when its state changes after it was drawn: never when it is first put on the page.
  const [seen, setSeen] = useState(p.state);
  const [moved, setMoved] = useState(false);
  if (seen !== p.state) {
    setSeen(p.state);
    setMoved(true);
  }
  const pending = p.state === 'pending';
  const reduce = useReducedMotion();
  const wasPending = useRef(pending);

  // A new pending slip is answered from the keyboard by Reject: the light act is the one under the thumb.
  const takeFocus = p.autoFocus ?? true;
  useEffect(() => {
    if (pending) {
      answered.current = false;
      if (takeFocus) reject.current?.focus();
    }
  }, [pending, takeFocus]);

  // The buttons go away when the slip is answered; if the focus was on one, it moves to the slip (not to the page top).
  useEffect(() => {
    if (wasPending.current && !pending) {
      const a = document.activeElement;
      if (!a || a === document.body) root.current?.focus();
    }
    wasPending.current = pending;
  }, [pending]);

  const clock = p.clock ?? realClock;
  const armMs = p.armMs ?? 0;
  const buttons = pending && p.actions !== 'off';
  const { armed, armedRef } = useArm(clock, armMs, buttons);
  const rejectKeys = useKeys(armedRef, clock, 'armed');
  const approveKeys = useKeys(armedRef, clock, 'never');

  // Buttons taken away (answered, or queued behind another): the focus goes to the slip, not to the page.
  const hadButtons = useRef(buttons);
  useEffect(() => {
    if (hadButtons.current && !buttons) {
      const a = document.activeElement;
      if (!a || a === document.body) root.current?.focus();
    }
    hadButtons.current = buttons;
  }, [buttons]);

  const press = (fn: () => void) => () => {
    if (answered.current || !pending) return;
    answered.current = true;
    try {
      fn();
    } catch (e) {
      answered.current = false; // nothing was answered: the person can press again or turn it back
      throw e;
    }
  };

  return (
    <div
      ref={root}
      className="fd-slip"
      role="group"
      aria-labelledby={`${ids.state} ${ids.tool}`}
      tabIndex={-1}
      data-state={p.state}
      data-risk={p.risk}
      data-armed={buttons ? String(armed) : undefined}
      data-moved={moved}
      data-motion={reduce ? 'reduce' : 'full'}
    >
      <Perforation state={p.state} />
      <div className="fd-slip__head">
        <span className="fd-slip__state" id={ids.state}>
          <Glyph state={p.state} />
          <span className="fd-slip__word">{p.stateLabel}</span>
        </span>
        <span className="fd-slip__risk" id={ids.risk}>
          <Risk level={p.risk} label={p.riskLabel} />
        </span>
      </div>
      <p className="fd-slip__tool" id={ids.tool}>
        {p.tool}
      </p>
      <div className="fd-slip__body">{p.children}</div>
      {buttons && (
        <div className="fd-slip__actions">
          <button
            ref={reject}
            type="button"
            className="fd-slip__btn"
            data-act="reject"
            aria-describedby={`${ids.tool} ${ids.risk}`}
            onKeyDown={rejectKeys.onKeyDown}
            onKeyUp={rejectKeys.onKeyUp}
            onBlur={rejectKeys.onBlur}
            onClick={(e) => {
              if (rejectKeys.take(e)) press(p.onReject)();
            }}
          >
            {p.labels.reject}
          </button>
          <button
            type="button"
            className="fd-slip__btn"
            data-act="approve"
            aria-describedby={`${ids.tool} ${ids.risk}`}
            aria-disabled={armed ? undefined : true}
            onKeyDown={approveKeys.onKeyDown}
            onKeyUp={approveKeys.onKeyUp}
            onBlur={approveKeys.onBlur}
            onClick={(e) => {
              // Allow answers only when armed, and then only from the pointer or a whole Space press.
              if (approveKeys.take(e) && armedRef.current) press(p.onApprove)();
            }}
          >
            {p.labels.approve}
          </button>
          {p.more}
          {p.note !== undefined && <span className="fd-slip__note">{p.note}</span>}
        </div>
      )}
    </div>
  );
}
