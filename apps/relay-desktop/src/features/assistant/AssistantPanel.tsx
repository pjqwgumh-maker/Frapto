// SPDX-License-Identifier: Apache-2.0
import { Button } from '@frapto/ui';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useDedupedLive } from '../../app/live/announcer';
import { AssistantEmpty } from './AssistantEmpty';
import { AssistantError } from './AssistantError';
import { ComposeBox } from './ComposeBox';
import { ListenReview } from './ListenReview';
import type { RoutesState } from './panelTypes';
import { RoutePicker, type PanelStatus } from './RoutePicker';
import { TurnList } from './TurnList';
import type { AssistantState } from './useAssistant';
import './assistant.css';

export type { RoutesState } from './panelTypes';

export interface AssistantPanelProps {
  assistant: AssistantState;
  routes: RoutesState;
  /** False while the relay cannot be reached: the panel is read-only then. */
  connected: boolean;
  /** For an error that means the connection details are wrong: look again. */
  onRetryConnection(): void;
  /** The panel leaves the screen's way (a narrow window shows it over the page). */
  onLeave(): void;
  /** Hands a checked proposal to the config editor as a draft. Absent: the button is off. */
  onReviewProposal?: (toml: string) => void;
}

/**
 * The assistant. It shows the state of the state machine and nothing else: the person reads what
 * would leave (the line monitor), sends it, and reads the model's words in slips that carry the
 * stamp. Errors are fixed sentences. The conversation lives in memory only.
 */
export function AssistantPanel(p: AssistantPanelProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { phase, route, turns } = p.assistant;
  const [draft, setDraft] = useState('');
  const [changed, setChanged] = useState(false);
  const lastQuestion = useRef('');
  const pickerRef = useRef<HTMLSelectElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const reviewRef = useRef<HTMLDivElement>(null);
  const waitRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const replyRef = useRef<HTMLDivElement>(null);
  const prev = useRef({ kind: phase.kind, turns: turns.length });

  const noRoutes = p.connected && p.routes.status === 'ready' && p.routes.names.length === 0;
  const status: PanelStatus = !p.connected ? 'offline' : phase.kind;

  // A route that is gone from the list is not a choice any more.
  const { setRoute } = p.assistant;
  useEffect(() => {
    if (p.routes.status === 'ready' && route !== undefined && !p.routes.names.includes(route))
      setRoute(undefined);
  }, [p.routes.status, p.routes.names, route, setRoute]);

  // Opening the panel: the question box, or the picker when the box is off.
  useEffect(() => {
    const el = boxRef.current && !boxRef.current.disabled ? boxRef.current : pickerRef.current;
    if (el && !el.disabled) el.focus();
  }, []);

  // Focus follows the state, so a keyboard or screen-reader user never loses their place.
  useEffect(() => {
    const was = prev.current;
    prev.current = { kind: phase.kind, turns: turns.length };
    setChanged(phase.kind === 'review' && was.kind === 'waiting');
    if (phase.kind === 'review') reviewRef.current?.focus();
    else if (phase.kind === 'waiting') waitRef.current?.querySelector('button')?.focus();
    else if (phase.kind === 'error') errorRef.current?.focus();
    else if (turns.length > was.turns) {
      setDraft('');
      const reply = replyRef.current;
      if (reply) {
        // Reading starts at the top of the reply, not at wherever the focus happened to scroll.
        reply.focus({ preventScroll: true });
        const box = reply.closest('.as-scroll');
        if (box)
          box.scrollTop += reply.getBoundingClientRect().top - box.getBoundingClientRect().top;
      } else boxRef.current?.focus();
    } else if (was.kind !== 'idle') boxRef.current?.focus();
  }, [phase.kind, turns.length]);

  // One short sentence when a reply arrives; the reply itself is not read out.
  const [arrived, setArrived] = useState('');
  const seen = useRef(turns.length);
  useEffect(() => {
    if (turns.length > seen.current) setArrived(t('assistant.live.reply'));
    seen.current = turns.length;
  }, [turns.length, t]);
  const live = useDedupedLive(arrived);

  const ask = (q: string) => {
    lastQuestion.current = q;
    void p.assistant.ask(q);
  };
  const submit = () => {
    const q = draft.trim();
    if (q !== '' && p.connected && route !== undefined) ask(q);
  };
  // Escape closes the review first, wherever focus is in the panel (its own header included); the
  // shell closes the panel only for an Escape nobody used.
  const { cancel } = p.assistant;
  useEffect(() => {
    if (phase.kind !== 'review') return undefined;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [phase.kind, cancel]);

  const routeLabel = route ?? '';
  const busy = phase.kind === 'review' || phase.kind === 'waiting';
  const showEmpty = turns.length === 0 && phase.kind === 'idle';
  return (
    <div className="as" data-testid="assistant-panel" data-phase={phase.kind}>
      {noRoutes ? (
        <AssistantEmpty
          kind="noRoutes"
          onGo={() => {
            navigate('/routes');
            p.onLeave();
          }}
          onPick={() => undefined}
        />
      ) : (
        <>
          <RoutePicker
            routes={p.routes}
            value={route}
            onChange={p.assistant.setRoute}
            status={status}
            disabled={!p.connected || busy}
            selectRef={pickerRef}
          />
          <div className="as-scroll">
            {showEmpty && (
              <AssistantEmpty
                kind="noTurns"
                onGo={() => undefined}
                onPick={(q) => {
                  setDraft(q);
                  boxRef.current?.focus();
                }}
              />
            )}
            {turns.length > 0 && (
              <TurnList
                turns={turns}
                lastReplyRef={replyRef}
                onReviewProposal={p.onReviewProposal}
              />
            )}
          </div>
          <div className="as-foot">
            {phase.kind === 'review' && (
              <ListenReview
                pack={phase.pack}
                question={phase.question}
                history={phase.history}
                route={routeLabel}
                changed={changed}
                reviewRef={reviewRef}
                onSend={() => void p.assistant.confirm()}
                onCancel={p.assistant.cancel}
              />
            )}
            {phase.kind === 'waiting' && (
              <div className="as-wait" ref={waitRef}>
                <div className="as-turn as-turn--me">
                  <span className="as-me__who">{t('assistant.you')}</span>
                  <p className="as-me__text">{draft}</p>
                </div>
                <p className="as-note">{t('assistant.waiting.body', { route: routeLabel })}</p>
                <Button variant="secondary" onClick={p.assistant.cancel}>
                  {t('assistant.waiting.stop')}
                </Button>
                <p className="as-note">{t('assistant.waiting.note')}</p>
              </div>
            )}
            {phase.kind === 'error' && (
              <AssistantError
                code={phase.code}
                outcomeUnknown={phase.outcomeUnknown === true}
                errorRef={errorRef}
                onDismiss={p.assistant.cancel}
                onRetry={() => lastQuestion.current !== '' && ask(lastQuestion.current)}
                onPickRoute={() => pickerRef.current?.focus()}
                onCheckConnection={p.onRetryConnection}
                onLeave={p.onLeave}
              />
            )}
            {(phase.kind === 'idle' || phase.kind === 'error') && (
              <ComposeBox
                value={draft}
                onChange={setDraft}
                onSubmit={submit}
                inputRef={boxRef}
                offline={!p.connected}
                needRoute={route === undefined}
              />
            )}
          </div>
        </>
      )}
      <div
        className="fr-sr"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-assistant-live
      >
        {live}
      </div>
    </div>
  );
}
