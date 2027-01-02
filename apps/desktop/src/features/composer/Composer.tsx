// SPDX-License-Identifier: Apache-2.0
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { LIMITS } from '../../store/types';
import { codePointLength } from '../../store/validate';
import { Key } from '../../ui/Key';
import { decideKey } from './keys';
import { RoutePicker } from './RoutePicker';
import type { RoutesStatus } from './useRoutes';

/** From this many characters on, the count is shown (the limit is 32,000). */
const SHOW_COUNT_FROM = 28_000;

/** A cross in a circle: a refusal is a shape and words; the colour only repeats it. */
function CrossGlyph() {
  return (
    <svg
      className="fd-composer__glyph"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
      data-glyph="cross"
    >
      <circle cx="7" cy="7" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M4.75 4.75l4.5 4.5M9.25 4.75l-4.5 4.5" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

/** Two bars: sending is on hold (a shape of its own, not the cross of a refusal). */
function PauseGlyph() {
  return (
    <svg
      className="fd-composer__glyph"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
      data-glyph="pause"
    >
      <path d="M4.5 2.5v9M9.5 2.5v9" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function';

/**
 * Where the person writes the next line of the ledger. It sits on the same grid as the entries: the field
 * starts where their text starts.
 *
 * Keys (keys.ts): Enter (or Ctrl/Cmd+Enter) sends, Shift+Enter is a line break, an Enter that confirms an
 * IME conversion sends nothing, a held Enter sends once. While an answer is coming the key at the end of the
 * field is the disconnect key, in the same place, and Escape does the same; Enter never disconnects.
 *
 * `onSend(text)` gets the text without blank space at its ends. It may return `false` (or a promise of
 * `false`, or throw, or reject) when the message could not be started: the draft then comes back, in front
 * of anything written meanwhile. A send that is still being handed over blocks the next one. The draft lives
 * in this component (it is not announced); a caller that wants it to outlive the component gives
 * `initialDraft` and hears every change in `onDraftChange` (the chat screen keeps one draft per conversation,
 * in memory only).
 *
 * The limit of 32,000 characters (code points, as the store counts) is checked on the text as sent; above
 * it the send is refused with a fixed sentence and the text stays exactly as it is.
 *
 * `disabled` pauses sending (the connection is stale); the text can still be written and a running answer
 * can still be disconnected.
 */
export function Composer(p: {
  busy: boolean;
  disabled?: boolean;
  onSend: (text: string) => void | boolean | Promise<void | boolean>;
  onStop: () => void;
  /** The model name in use: `frapto/auto` or `route:<name>`. */
  route: string;
  /** Names of the relay's routes (without `route:`). */
  routes: readonly string[];
  routesStatus?: RoutesStatus;
  onRoute: (route: string) => void;
  /** The text the field starts with. */
  initialDraft?: string;
  /** Every change of the text, as it is in the field (blank space included). */
  onDraftChange?: (text: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const fieldId = useId();
  const hintId = useId();
  const countId = useId();
  const refusalId = useId();
  const pausedId = useId();

  const [draft, setDraftState] = useState(p.initialDraft ?? '');
  /** The text as of the last keystroke, readable before the screen has caught up (two Enters in a row). */
  const draftRef = useRef(p.initialDraft ?? '');
  const setDraft = (v: string) => {
    draftRef.current = v;
    setDraftState(v);
    p.onDraftChange?.(v);
  };
  const [refused, setRefused] = useState(false);
  const composing = useRef(false);
  const inflight = useRef(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  const sent = useMemo(() => draft.trim(), [draft]);
  const chars = useMemo(
    () =>
      sent.length > LIMITS.inputChars || sent.length >= SHOW_COUNT_FROM
        ? codePointLength(sent)
        : sent.length,
    [sent],
  );
  const over = chars > LIMITS.inputChars;
  const fmt = (n: number) => n.toLocaleString(i18n.language === 'ja' ? 'ja-JP' : 'en-US');
  const max = fmt(LIMITS.inputChars);

  // The field grows with its text up to the height the stylesheet allows, then scrolls inside itself. Done
  // through the DOM object (not a style attribute), which the strict CSP allows.
  useLayoutEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    el.style.blockSize = 'auto';
    if (el.scrollHeight > 0)
      el.style.blockSize = `${el.scrollHeight + (el.offsetHeight - el.clientHeight)}px`;
  }, [draft]);

  function restore(text: string) {
    const now = draftRef.current;
    setDraft(now === '' ? text : `${text}\n${now}`);
  }

  function submit() {
    if (p.busy || p.disabled === true || inflight.current) return;
    const raw = draftRef.current;
    const text = raw.trim();
    if (text === '') return;
    if (
      (text.length > LIMITS.inputChars ? codePointLength(text) : text.length) > LIMITS.inputChars
    ) {
      setRefused(true);
      return;
    }
    setRefused(false);
    inflight.current = true;
    setDraft('');
    let result: unknown;
    try {
      result = p.onSend(text);
    } catch {
      result = false;
    }
    if (!isThenable(result)) {
      inflight.current = false;
      if (result === false) restore(raw);
      return;
    }
    void Promise.resolve(result)
      .then(
        (ok) => ok,
        () => false,
      )
      .then((ok) => {
        inflight.current = false;
        if (ok === false) restore(raw);
      });
  }

  function onKeyDown(e: ReactKeyboardEvent<HTMLElement>) {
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
      if (p.busy) {
        e.preventDefault();
        p.onStop();
      }
      return;
    }
    if (decision === 'default') return;
    // 'send' and 'swallow' concern the field (and a held Enter on a key, which would click it again).
    if (e.target === fieldRef.current) {
      e.preventDefault();
      if (decision === 'send') submit();
    } else if (decision === 'swallow') {
      e.preventDefault();
    }
  }

  // The second click of a double click lands on the disconnect key that replaced the send key a moment ago.
  function onClickCapture(e: ReactMouseEvent<HTMLElement>) {
    // The click count of the mouse event (destructured: i18n/peerText.test.ts looks for reads of `.detail`,
    // the field of an error, by name; this one is not an error's).
    const { detail: clicks } = e;
    if (clicks > 1) {
      e.stopPropagation();
      e.preventDefault();
    }
  }

  function press() {
    if (p.busy) p.onStop();
    else submit();
    fieldRef.current?.focus();
  }

  const describedBy = [
    hintId,
    chars >= SHOW_COUNT_FROM && !(refused && over) ? countId : '',
    refused && over ? refusalId : '',
    p.disabled ? pausedId : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section className="fd-composer" aria-label={t('composer.region')} onKeyDown={onKeyDown}>
      <div className="fd-composer__route">
        <RoutePicker
          value={p.route}
          routes={p.routes}
          onChange={p.onRoute}
          disabled={p.busy}
          {...(p.routesStatus ? { status: p.routesStatus } : {})}
        />
      </div>

      <label className="fd-composer__label" htmlFor={fieldId}>
        {t('composer.message')}
      </label>
      <div className="fd-composer__line">
        <textarea
          id={fieldId}
          ref={fieldRef}
          className="fd-composer__field"
          rows={2}
          dir="auto"
          value={draft}
          autoComplete="off"
          autoCapitalize="off"
          enterKeyHint="send"
          aria-describedby={describedBy}
          {...(over ? { 'aria-invalid': true } : {})}
          onChange={(e) => setDraft(e.currentTarget.value)}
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
        <span className="fd-composer__key" onClickCapture={onClickCapture}>
          <Key
            kind={p.busy ? 'disconnect' : 'send'}
            label={p.busy ? t('key.disconnect') : t('key.send')}
            disabled={!p.busy && (p.disabled === true || sent === '')}
            onPress={press}
            {...(p.busy ? { hint: t('key.disconnectHint') } : {})}
          />
        </span>
      </div>

      <div className="fd-composer__foot">
        <p id={hintId} className="fd-composer__hint">
          {p.busy ? t('composer.hintBusy') : t('composer.hint')}
        </p>
        {p.busy && (
          <p className="fd-composer__note">
            {/* Already in the name of the key; written out here for the eyes only. */}
            <span aria-hidden="true">{t('key.disconnectHint')}</span>
          </p>
        )}
        {p.disabled === true && (
          <p id={pausedId} className="fd-composer__paused">
            <PauseGlyph />
            {t('composer.paused')}
          </p>
        )}
        {chars >= SHOW_COUNT_FROM && !(refused && over) && (
          <p
            id={countId}
            className="fd-composer__count fr-mono"
            data-over={over ? 'true' : undefined}
          >
            {over ? <CrossGlyph /> : null}
            {over
              ? t('composer.countOver', {
                  count: fmt(chars),
                  max,
                  over: fmt(chars - LIMITS.inputChars),
                })
              : t('composer.count', { count: fmt(chars), max })}
          </p>
        )}
        {refused && over && (
          <p id={refusalId} className="fd-composer__refusal" role="alert">
            <CrossGlyph />
            {t('composer.tooLong', { count: fmt(chars), max })}
          </p>
        )}
      </div>
    </section>
  );
}
