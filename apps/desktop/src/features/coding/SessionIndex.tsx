// SPDX-License-Identifier: Apache-2.0
import { Button } from '@frapto/ui';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_LISTED_SESSIONS, MAX_SESSION_PREVIEW_CHARS } from '@frapto/app-server-protocol';
import { useAnnounce } from '../../app/live/announcer';
import { sanitizeShown } from '../../coding/explain';
import type { SessionRef } from '../../coding/reducer';
import type { ResumeFailure, SessionListApi } from './useSessionList';
import './sessions.css';

const RESULT_KEY = {
  failed: 'coding.index.result.failed',
  full: 'coding.index.result.full',
  unknown: 'coding.index.result.unknown',
  refused: 'coding.index.result.refused',
} as const satisfies Record<ResumeFailure, string>;

/** A preview is at most 200 characters; each hidden character may become up to 12 visible ones. */
const SHOWN_CAP = MAX_SESSION_PREVIEW_CHARS * 13;

/** The drawing of a result: a ring for "nothing changed", a dashed ring for "not known", a bar for "full". */
function Mark(p: { result: ResumeFailure }) {
  return (
    <svg
      className="fd-ix__mark"
      data-result={p.result}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      {p.result === 'full' ? (
        <path d="M3 5h10M3 8h10M3 11h10" />
      ) : p.result === 'unknown' ? (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M6.3 6.4a1.8 1.8 0 1 1 2.6 1.6c-.6.3-.9.7-.9 1.3M8 11.6v.2" />
        </>
      ) : (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M5.5 5.5l5 5M10.5 5.5l-5 5" />
        </>
      )}
    </svg>
  );
}

function When(p: { at: string; lang: string }) {
  const { t } = useTranslation();
  const d = p.at === '' ? undefined : new Date(p.at);
  if (d === undefined || Number.isNaN(d.getTime())) {
    return <span className="fd-ix__when">{t('coding.index.date_unknown')}</span>;
  }
  let text: string;
  try {
    text = new Intl.DateTimeFormat(p.lang, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(d);
  } catch {
    text = t('coding.index.date_unknown');
  }
  return (
    <time className="fd-ix__when" dateTime={d.toISOString()}>
      {text}
    </time>
  );
}

function Row(p: { s: SessionRef; index: SessionListApi; lang: string }) {
  const { t } = useTranslation();
  const { s, index } = p;
  const shown = sanitizeShown(s.preview, SHOWN_CAP);
  const current = index.currentId === s.id;
  const opening = index.resumingId === s.id;
  const locked = index.resumingId !== null || index.starting;
  const note = index.note?.id === s.id ? index.note : undefined;
  const cut = s.preview.length >= MAX_SESSION_PREVIEW_CHARS;
  const state = opening ? 'opening' : current ? 'current' : 'idle';
  return (
    <li className="fd-ix__item" data-state={state} data-result={note?.result}>
      <button
        type="button"
        className="fd-ix__row"
        aria-disabled={locked && !opening ? 'true' : undefined}
        aria-current={current ? 'true' : undefined}
        aria-busy={opening ? 'true' : undefined}
        onClick={() => {
          if (!locked && !current) void index.resume(s.id);
        }}
      >
        <When at={s.createdAt} lang={p.lang} />
        <span className="fd-ix__what">
          {shown.text === '' ? t('coding.index.untitled') : shown.text}
          {cut && (
            <span className="fd-ix__cut">
              {' '}
              {t('coding.index.cut', { n: MAX_SESSION_PREVIEW_CHARS })}
            </span>
          )}
        </span>
        {shown.hidden > 0 && <span className="fd-ix__hidden">{t('coding.index.hidden')}</span>}
        <span className="fd-ix__state">
          {opening
            ? t('coding.index.opening')
            : current
              ? t('coding.index.current')
              : t('coding.index.open')}
        </span>
      </button>
      {note && (
        <p className="fd-ix__note">
          <Mark result={note.result} />
          <span>{t(RESULT_KEY[note.result])}</span>
        </p>
      )}
    </li>
  );
}

/**
 * The conversations that were had in this folder (plan D9, T14), as the stubs left in a ledger: each is the day it
 * began and the first words of it, with a torn (dotted) edge on the left that turns solid for the one that is open.
 * What the words are is not up to the server: the preview was cleaned when it was read, and here a hidden or
 * reversing character is shown as a code. Everything is a text node; a row is one button, and while one conversation
 * is being opened the others do nothing. Failures and waiting are sentences that are fixed in this app.
 */
export function SessionIndex(p: { index: SessionListApi }) {
  const { t, i18n } = useTranslation();
  const { index } = p;
  const title = useId();
  const sessions = index.sessions.slice(0, MAX_LISTED_SESSIONS);

  const say =
    index.list === 'failed'
      ? t('coding.index.announce_failed')
      : index.list === 'ready'
        ? sessions.length === 0
          ? t('coding.index.announce_empty')
          : t('coding.index.announce_count', { n: sessions.length })
        : '';
  useAnnounce('list', say);
  useAnnounce(
    'work',
    index.note !== undefined
      ? t(RESULT_KEY[index.note.result])
      : index.currentId !== undefined
        ? t('coding.index.announce_opened')
        : '',
  );

  const startNote = index.note?.id === '' ? index.note : undefined;
  return (
    <section className="fd-ix" aria-labelledby={title} aria-busy={index.list === 'loading'}>
      <h2 className="fd-ix__title" id={title}>
        {t('coding.index.title')}
      </h2>
      <div className="fd-ix__start">
        <Button
          variant="secondary"
          busy={index.starting}
          onClick={() => {
            if (index.resumingId === null) void index.startNew();
          }}
        >
          {t('coding.index.new')}
        </Button>
        {startNote && (
          <p className="fd-ix__note">
            <Mark result={startNote.result} />
            <span>{t(RESULT_KEY[startNote.result])}</span>
          </p>
        )}
      </div>
      {index.list === 'loading' && <p className="fd-ix__plain">{t('coding.index.loading')}</p>}
      {index.list === 'failed' && (
        <div className="fd-ix__failed">
          <p className="fd-ix__plain">{t('coding.index.failed')}</p>
          <p className="fd-ix__plain fd-ix__muted">{t('coding.index.failed_next')}</p>
          <Button variant="secondary" onClick={() => void index.reload()}>
            {t('coding.index.reload')}
          </Button>
        </div>
      )}
      {index.list === 'ready' && sessions.length === 0 && (
        <p className="fd-ix__plain">{t('coding.index.empty')}</p>
      )}
      {index.list === 'ready' && sessions.length > 0 && (
        <>
          <p className="fd-ix__count">{t('coding.index.count', { n: sessions.length })}</p>
          <ul className="fd-ix__list">
            {sessions.map((s) => (
              <Row key={s.id} s={s} index={index} lang={i18n.language} />
            ))}
          </ul>
          {sessions.length >= MAX_LISTED_SESSIONS && (
            <p className="fd-ix__plain fd-ix__muted">
              {t('coding.index.limit', { n: MAX_LISTED_SESSIONS })}
            </p>
          )}
        </>
      )}
    </section>
  );
}
