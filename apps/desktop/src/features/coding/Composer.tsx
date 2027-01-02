// SPDX-License-Identifier: Apache-2.0
//
// Where the person writes the next request of the coding ledger (Phase 4b T19). The feel is the chat composer's (features/composer):
// the field starts where the entries' text starts, and the key at its end is the send key that becomes the stop key while a turn
// runs. What is different is what the key means here, and how honest it is about it:
//
//  - Enter (or Ctrl/Cmd+Enter) sends, Shift+Enter is a line break, an Enter that confirms an IME conversion sends nothing, a held
//    Enter sends once (keys.ts, the same rule and vectors as the chat). Enter never stops anything; Escape does.
//  - Stop asks the session to stop ONCE per turn, however often it is pressed; while the answer is awaited the key says it is
//    stopping. A request nobody answered is "not known if it was heard" (and can be asked again); it is never shown as stopped.
//    Anything waiting for the person's answer is turned down by the stop (never allowed), and the composer says so. It never
//    blocks the person from answering an approval: it is not over the slip, it takes nothing away from it.
//  - A text over the limit in UTF-8 BYTES, or too wide once escaped, is not sent, and the text stays as written. Lone surrogate
//    halves (the one thing the protocol calls "not text") are replaced in the field and the message waits for the next press.
//    Nothing else is changed in what is sent; invisible and direction-changing characters are counted and told, not removed.
//  - The draft is kept when a send fails, when the connection ends and when another conversation is chosen (one draft per
//    `draftKey`, in memory only: nothing is written to a disk or to the browser's storage).
//  - With no conversation, or once the connection ended, sending is off and the reason is in words; once it ended the field is
//    off too and "Reconnect" is offered.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_SEND_TEXT_BYTES, utf8ByteLength } from '@frapto/app-server-protocol';
import { useAnnounce } from '../../app/live/announcer';
import { checkDraft, countInvisible } from '../../coding/draftText';
import { modeKey } from '../../coding/explain';
import type { StopResult } from '../../coding/session';
import { Key } from '../../ui/Key';
import { decideKey } from '../composer/keys';
import '../composer/composer.css';
import './composer.coding.css';

/** From this many bytes on, the size is shown. */
const SHOW_BYTES_FROM = 400_000;
/** Drafts kept for conversations other than the one on screen. */
const MAX_DRAFTS = 50;

export type ComposerLink = 'ready' | 'no_conversation' | 'closed';
export type SendOutcome = void | boolean | Promise<void | boolean>;

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function';

function Glyph(p: { kind: 'cross' | 'pause' | 'lamp' }) {
  return (
    <svg
      className="fd-composer__glyph"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
      data-glyph={p.kind}
    >
      {p.kind === 'cross' && (
        <>
          <circle cx="7" cy="7" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M4.75 4.75l4.5 4.5M9.25 4.75l-4.5 4.5" stroke="currentColor" strokeWidth="1.5" />
        </>
      )}
      {p.kind === 'pause' && (
        <path d="M4.5 2.5v9M9.5 2.5v9" stroke="currentColor" strokeWidth="2" />
      )}
      {p.kind === 'lamp' && (
        <>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="7" cy="7" r="2" fill="currentColor" />
        </>
      )}
    </svg>
  );
}

export interface CodingComposerProps {
  /** A turn is running: the key stops it, Enter waits. */
  running: boolean;
  /** Stop was asked for the running turn (the turn's own `stopping`). */
  stopping: boolean;
  /** How many approvals wait for the person's answer. */
  waiting: number;
  link: ComposerLink;
  /** The mode the server reported last (shown, never chosen here). */
  mode: string | undefined;
  /** The conversation (or 'new') whose draft is on screen. */
  draftKey: string;
  /** Starts the send. `false` (or a throw, a rejection) says it was not started: the text comes back. */
  onSend: (text: string) => SendOutcome;
  /** Asks the turn to stop. It is called once per turn except after an answer of `unknown`. */
  onStop: () => StopResult | void | Promise<StopResult | void>;
  /** "Reconnect": offered when the connection ended (T20 wires it). */
  onReconnect?: () => void;
}

type Refusal =
  | { k: 'too_long'; bytes: number; over: number }
  | { k: 'too_wide' }
  | { k: 'fixed'; count: number }
  | { k: 'not_sent' };

export function Composer(p: CodingComposerProps) {
  const { t, i18n } = useTranslation();
  const fieldId = useId();
  const hintId = useId();
  const countId = useId();
  const refusalId = useId();
  const reasonId = useId();
  const waitId = useId();
  const noteId = useId();
  const fmt = (n: number) => n.toLocaleString(i18n.language === 'ja' ? 'ja-JP' : 'en-US');

  const drafts = useRef(new Map<string, string>());
  const keyRef = useRef(p.draftKey);
  const [draft, setDraftState] = useState(() => drafts.current.get(p.draftKey) ?? '');
  /** The text as of the last keystroke, readable before the screen has caught up (two Enters in a row). */
  const draftRef = useRef('');
  const setDraft = (v: string): void => {
    draftRef.current = v;
    setDraftState(v);
    const m = drafts.current;
    m.delete(keyRef.current);
    if (v !== '') {
      m.set(keyRef.current, v);
      while (m.size > MAX_DRAFTS) m.delete(m.keys().next().value as string);
    }
  };
  const [refusal, setRefusal] = useState<Refusal | undefined>();
  const composing = useRef(false);
  const inflight = useRef(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  // Another conversation: its own draft (or none); this one stays where it was, for when the person comes back.
  useLayoutEffect(() => {
    if (keyRef.current === p.draftKey) return;
    keyRef.current = p.draftKey;
    const v = drafts.current.get(p.draftKey) ?? '';
    draftRef.current = v;
    setDraftState(v);
    setRefusal(undefined);
  }, [p.draftKey]);

  const over = useMemo(() => {
    // only a long draft is measured (every keystroke would otherwise walk the text)
    if (draft.length * 4 < SHOW_BYTES_FROM) return { bytes: 0, invisible: countInvisible(draft) };
    return { bytes: utf8ByteLength(draft.trim()), invisible: countInvisible(draft) };
  }, [draft]);
  const tooBig = over.bytes > MAX_SEND_TEXT_BYTES;
  const showCount = over.bytes >= SHOW_BYTES_FROM;

  // The field grows with its text up to the height the stylesheet allows (through the DOM object: the CSP forbids style attributes).
  useLayoutEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    el.style.blockSize = 'auto';
    if (el.scrollHeight > 0)
      el.style.blockSize = `${el.scrollHeight + (el.offsetHeight - el.clientHeight)}px`;
  }, [draft]);

  // ---- stop ----
  const stopFlight = useRef(false);
  /** The stop was asked for this run and heard (or the turn is ending): nothing is asked again. */
  const stopDone = useRef(false);
  const [stopNote, setStopNote] = useState<'unknown' | 'nothing' | undefined>();
  const [waitingForStop, setWaitingForStop] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!p.running) {
      stopFlight.current = false;
      stopDone.current = false;
      setStopNote(undefined);
      setWaitingForStop(false);
    }
  }, [p.running]);

  const stopping = p.running && (p.stopping || waitingForStop) && stopNote !== 'unknown';

  function stop(): void {
    if (!p.running || stopFlight.current || stopDone.current) return;
    stopFlight.current = true;
    setStopNote(undefined);
    setWaitingForStop(true);
    let r: StopResult | void | Promise<StopResult | void>;
    try {
      r = p.onStop();
    } catch {
      r = 'unknown';
    }
    void Promise.resolve(r)
      .then(
        (x) => x,
        () => 'unknown' as const,
      )
      .then((x) => {
        stopFlight.current = false;
        if (!mounted.current) return;
        if (x === 'unknown') {
          setWaitingForStop(false);
          setStopNote('unknown');
        } else {
          stopDone.current = true;
          if (x === 'nothing') setStopNote('nothing');
        }
      });
  }

  // ---- send ----
  function restore(text: string): void {
    const now = draftRef.current;
    setDraft(now === '' ? text : `${text}\n${now}`);
  }

  function submit(): void {
    if (p.running || p.link !== 'ready' || inflight.current) return;
    const raw = draftRef.current;
    const c = checkDraft(raw);
    if (c.kind === 'empty') return;
    if (c.kind === 'too_long') {
      setRefusal({ k: 'too_long', bytes: c.bytes, over: c.over });
      return;
    }
    if (c.kind === 'too_wide') {
      setRefusal({ k: 'too_wide' });
      return;
    }
    if (c.kind === 'fixed') {
      setDraft(c.text);
      setRefusal({ k: 'fixed', count: c.count });
      return;
    }
    setRefusal(undefined);
    inflight.current = true;
    setDraft('');
    const back = (): void => {
      restore(raw);
      setRefusal({ k: 'not_sent' });
    };
    let result: unknown;
    try {
      result = p.onSend(c.text);
    } catch {
      result = false;
    }
    if (!isThenable(result)) {
      inflight.current = false;
      if (result === false) back();
      return;
    }
    void Promise.resolve(result)
      .then(
        (ok) => ok,
        () => false,
      )
      .then((ok) => {
        inflight.current = false;
        if (ok === false && mounted.current) back();
      });
  }

  function onKeyDown(e: ReactKeyboardEvent<HTMLElement>): void {
    const native = e.nativeEvent;
    const decision = decideKey(
      {
        key: e.key,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        repeat: e.repeat,
        isComposing: native.isComposing,
        keyCode: e.keyCode,
      },
      composing.current,
    );
    if (decision === 'escape') {
      if (p.running && !e.repeat) {
        e.preventDefault();
        stop();
      }
      return;
    }
    if (decision === 'default') return;
    if (e.target === fieldRef.current) {
      e.preventDefault();
      if (decision === 'send') submit();
    } else if (decision === 'swallow') {
      e.preventDefault();
    }
  }

  // The second click of a double click lands on the stop key that replaced the send key a moment ago.
  function onClickCapture(e: ReactMouseEvent<HTMLElement>): void {
    if (e.detail > 1) {
      e.stopPropagation();
      e.preventDefault();
    }
  }

  function press(): void {
    if (p.running) stop();
    else submit();
    if (p.link !== 'closed') fieldRef.current?.focus();
  }

  // ---- words ----
  const closed = p.link === 'closed';
  const sentence = t(
    refusal?.k === 'too_long'
      ? 'coding.composer.too_long'
      : refusal?.k === 'too_wide'
        ? 'coding.composer.too_wide'
        : refusal?.k === 'fixed'
          ? 'coding.composer.fixed'
          : 'coding.composer.not_sent',
    refusal?.k === 'too_long'
      ? { over: fmt(refusal.over), bytes: fmt(refusal.bytes), max: fmt(MAX_SEND_TEXT_BYTES) }
      : refusal?.k === 'fixed'
        ? { count: fmt(refusal.count) }
        : {},
  );

  const said =
    stopNote === 'unknown'
      ? 'coding.announce.compose_stop_unknown'
      : stopping
        ? 'coding.announce.compose_stopping'
        : '';
  useAnnounce('compose', said === '' ? '' : t(said));

  const describedBy = [
    hintId,
    showCount && refusal?.k !== 'too_long' ? countId : '',
    refusal ? refusalId : '',
    closed || p.link === 'no_conversation' ? reasonId : '',
    p.running && p.waiting > 0 ? waitId : '',
    over.invisible > 0 ? noteId : '',
  ]
    .filter(Boolean)
    .join(' ');

  const stopLabel = stopping ? t('coding.composer.stopping') : t('coding.composer.stop');

  return (
    <section
      className="fd-composer fd-composer--coding"
      aria-label={t('coding.composer.region')}
      aria-busy={p.running ? true : undefined}
      data-link={p.link}
      data-running={p.running ? 'true' : 'false'}
      onKeyDown={onKeyDown}
    >
      <div className="fd-composer__route">
        {p.mode !== undefined && (
          <p className="fd-ccomp__mode" data-mode={p.mode}>
            <Glyph kind="lamp" />
            {t('coding.composer.mode_now', { mode: t(modeKey(p.mode as never)) })}
          </p>
        )}
      </div>

      <label className="fd-composer__label" htmlFor={fieldId}>
        {t('coding.composer.label')}
      </label>
      <div className="fd-composer__line">
        <textarea
          id={fieldId}
          ref={fieldRef}
          className="fd-composer__field"
          rows={2}
          dir="auto"
          value={draft}
          disabled={closed}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="send"
          aria-describedby={describedBy}
          {...(tooBig || refusal?.k === 'too_long' || refusal?.k === 'too_wide'
            ? { 'aria-invalid': true }
            : {})}
          onChange={(e) => {
            setDraft(e.currentTarget.value);
            if (refusal?.k !== 'not_sent') setRefusal(undefined);
          }}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          onBlur={() => {
            composing.current = false;
          }}
        />
        {closed ? (
          p.onReconnect !== undefined && (
            <span className="fd-composer__key">
              <button
                type="button"
                className="fd-ccomp__reconnect"
                data-act="reconnect"
                onClick={p.onReconnect}
              >
                {t('coding.composer.reconnect')}
              </button>
            </span>
          )
        ) : (
          <span className="fd-composer__key" onClickCapture={onClickCapture}>
            <Key
              kind={p.running ? 'disconnect' : 'send'}
              label={p.running ? stopLabel : t('coding.composer.send')}
              {...(p.running ? { hint: t('coding.composer.stop_hint') } : {})}
              disabled={p.running ? stopping : p.link !== 'ready' || draft.trim() === ''}
              onPress={press}
            />
          </span>
        )}
      </div>

      <div className="fd-composer__foot">
        <p id={hintId} className="fd-composer__hint">
          {p.running ? t('coding.composer.hint_busy') : t('coding.composer.hint')}
        </p>
        {p.running && stopping && (
          <p className="fd-composer__note">{t('coding.composer.stopping_note')}</p>
        )}
        {p.running && p.waiting > 0 && (
          <p id={waitId} className="fd-composer__note fd-ccomp__wait">
            {t('coding.composer.waiting')}
          </p>
        )}
        {stopNote === 'unknown' && (
          <p className="fd-composer__note fd-ccomp__unknown" data-stop="unknown">
            <Glyph kind="cross" />
            {t('coding.composer.stop_unknown')}
          </p>
        )}
        {stopNote === 'nothing' && (
          <p className="fd-composer__note">{t('coding.composer.stop_nothing')}</p>
        )}
        {(closed || p.link === 'no_conversation') && (
          <p id={reasonId} className="fd-composer__paused">
            <Glyph kind="pause" />
            {closed ? t('coding.composer.closed') : t('coding.composer.no_conversation')}
          </p>
        )}
        {over.invisible > 0 && (
          <p id={noteId} className="fd-ccomp__invisible" data-count={over.invisible}>
            {t('coding.composer.invisible', { count: fmt(over.invisible) })}
          </p>
        )}
        {showCount && refusal?.k !== 'too_long' && (
          <p
            id={countId}
            className="fd-composer__count fr-mono"
            data-over={tooBig ? 'true' : undefined}
          >
            {tooBig ? <Glyph kind="cross" /> : null}
            {t('coding.composer.count', { bytes: fmt(over.bytes), max: fmt(MAX_SEND_TEXT_BYTES) })}
          </p>
        )}
        {refusal !== undefined && (
          <p id={refusalId} className="fd-composer__refusal" role="alert" data-refusal={refusal.k}>
            <Glyph kind="cross" />
            {sentence}
          </p>
        )}
      </div>
    </section>
  );
}
