// SPDX-License-Identifier: Apache-2.0
import { memo, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { compose, useAnnounce } from '../../app/live/announcer';
import { buildContext, type Exchange } from '../../chat/context';
import type { ErrorCode } from '../../chat/errors';
import type { Stamp as StampData } from '../../chat/stamp';
import type { TurnState, TurnStatus } from '../../chat/turn';
import { buildStampLabels, cordKey, errorKey, unknownOutcomeKey } from '../../i18n/keys';
import type { Entry as StoredEntry, EntryStatus } from '../../store/types';
import { Cord } from '../../ui/Cord';
import { Entry } from '../../ui/Entry';
import { Stamp } from '../../ui/Stamp';
import { AnswerText } from './AnswerText';
import { Elapsed } from './Elapsed';
import { safeText } from './safeText';

/**
 * What the running turn adds to the entry it is writing: its own state, text and stamp, and the codes a
 * stored row does not keep (why it ended, whether it was cut at the size limit).
 */
interface Overlay {
  status: TurnStatus;
  text: string;
  stamp: StampData | undefined;
  errorCode: ErrorCode | undefined;
  truncated: boolean;
}

const RUNNING = new Set<string>(['waiting', 'streaming']);
const NOT_FINISHED_WELL = new Set<string>(['partial', 'stopped', 'unknown', 'failed']);

// One formatter per (language, zone, shape): building one is not free and a ledger can hold 2,000 entries.
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(
  lang: string,
  zone: string | undefined,
  shape: 'time' | 'date' | 'day',
): Intl.DateTimeFormat {
  const key = `${lang}|${zone ?? ''}|${shape}`;
  let f = formatters.get(key);
  if (!f) {
    const base: Intl.DateTimeFormatOptions =
      shape === 'time'
        ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
        : shape === 'date'
          ? { month: 'short', day: 'numeric' }
          : { year: 'numeric', month: '2-digit', day: '2-digit' };
    try {
      f = new Intl.DateTimeFormat(shape === 'day' ? 'en-CA' : lang, {
        ...base,
        ...(zone ? { timeZone: zone } : {}),
      });
    } catch {
      // A zone name that does not exist: the computer's own zone.
      f = new Intl.DateTimeFormat(shape === 'day' ? 'en-CA' : lang, base);
    }
    formatters.set(key, f);
  }
  return f;
}

/** "11:42" for today, "Dec 30 11:42" for another day. Not a date that means different things in different countries. */
function timeLabel(ms: number, today: string, lang: string, zone: string | undefined): string {
  if (!Number.isFinite(ms)) return '';
  const time = formatter(lang, zone, 'time').format(ms);
  if (formatter(lang, zone, 'day').format(ms) === today) return time;
  return `${formatter(lang, zone, 'date').format(ms)} ${time}`;
}

/** Which notes go under an answer, as catalogue keys, in reading order. */
function noteKeys(status: string, o: Overlay | undefined): string[] {
  const keys: string[] = [];
  if (o?.truncated) keys.push('entry.truncated');
  // The code says why it ended; a cut at the size limit has its own sentence above, so not "too long".
  else if (o?.errorCode !== undefined && NOT_FINISHED_WELL.has(status))
    keys.push(errorKey(o.errorCode));
  else if (status === 'failed') keys.push('entry.failedNote');
  if (status === 'stopped') keys.push('entry.stoppedNote');
  if (status === 'unknown') keys.push(unknownOutcomeKey());
  if (NOT_FINISHED_WELL.has(status)) keys.push('entry.notContext');
  return keys;
}

interface RowProps {
  entry: StoredEntry;
  overlay: Overlay | undefined;
  /** The day of "now", so a row can tell whether its time needs a date. A string, so rows stay equal. */
  today: string;
  timeZone: string | undefined;
  /** Only for a row that is still running (its elapsed seconds). */
  now: (() => number) | undefined;
}

/** One entry. It is redone only when it, its overlay or the day changes, not for every chunk of another row. */
const EntryRow = memo(function EntryRow({ entry, overlay, today, timeZone, now }: RowProps) {
  const { t, i18n } = useTranslation();
  const time = timeLabel(entry.createdAt, today, i18n.language, timeZone);

  if (entry.role === 'user') {
    return (
      <Entry role="user" speaker={t('entry.you')} time={time}>
        <div className="fd-plain">{safeText(entry.text)}</div>
      </Entry>
    );
  }

  // A stored `pending` row is running only while a live turn is writing it (the overlay). With none it is an
  // answer nobody is waiting for: the request may have been sent, so its outcome is unknown, never "running".
  const status: TurnStatus | EntryStatus = overlay
    ? overlay.status
    : entry.status === 'pending'
      ? 'unknown'
      : entry.status;
  const stamp = overlay?.stamp ?? entry.stamp;
  const notes = noteKeys(status, overlay);
  const running = RUNNING.has(status);
  const foot: ReactNode[] = [];
  if (stamp) foot.push(<Stamp key="stamp" stamp={stamp} labels={buildStampLabels(t)} />);
  if (running && now) {
    foot.push(
      <p key="elapsed" className="fd-note fd-note--elapsed">
        <Elapsed since={entry.createdAt} now={now} />
      </p>,
    );
  }
  for (const k of notes)
    foot.push(
      <p key={k} className="fd-note">
        {t(k)}
      </p>,
    );

  return (
    <Entry
      role="answer"
      speaker={t('entry.answer')}
      time={time}
      cord={<Cord state={status} label={t(cordKey(status))} />}
      foot={foot.length > 0 ? <>{foot}</> : undefined}
    >
      <AnswerText text={overlay ? overlay.text : entry.text} />
    </Entry>
  );
});

/** Pairs a question with the answer right after it, the way the context is built from them (D8). */
function contextCutAt(entries: readonly StoredEntry[]): number | undefined {
  const pairs: { at: number; ex: Exchange }[] = [];
  for (let i = 0; i + 1 < entries.length; i++) {
    const u = entries[i]!;
    const a = entries[i + 1]!;
    if (u.role === 'user' && a.role === 'answer') {
      pairs.push({ at: i, ex: { user: u.text, answer: a.text, status: a.status } });
      i++;
    }
  }
  // The same rule the request uses, asked with no new message: a lower bound of what the next one drops.
  const built = buildContext(
    pairs.map((p) => p.ex),
    '',
  );
  if (!built.droppedOlder) return undefined;
  const kept = (built.messages.length - 1) / 2;
  const usable = pairs.filter((p) => p.ex.status === 'complete' && p.ex.answer.trim() !== '');
  return kept === 0 ? entries.length : usable[usable.length - kept]!.at;
}

const STATUS_SAID: Record<string, string> = {
  waiting: 'ledger.said.waiting',
  streaming: 'ledger.said.streaming',
  complete: 'ledger.said.complete',
  partial: 'ledger.said.partial',
  stopped: 'ledger.said.stopped',
  unknown: 'ledger.said.unknown',
  failed: 'ledger.said.failed',
};

/**
 * The transcript: one ledger entry after another, oldest first, in a single column.
 *
 * `entries` are the stored ones. `live` is the turn in progress (or the one that just ended): it is drawn on
 * the stored answer that is still `pending`, or as an entry of its own when nothing is stored for it yet.
 * `now` is the clock (injected: the elapsed seconds and the "today" of the times come from it).
 *
 * Speech: the ledger is not a live region. The one region of the app (the announcer) is told how the turn is
 * going and how it ended, once each; the streamed text is never offered to it.
 */
export function Ledger(props: {
  entries: readonly StoredEntry[];
  live?: TurnState | undefined;
  now: () => number;
  /** IANA zone for the times. Default: the computer's. */
  timeZone?: string | undefined;
}) {
  const { entries, live, now, timeZone } = props;
  const { t, i18n } = useTranslation();

  const last = entries[entries.length - 1];
  const active = live !== undefined && live.status !== 'idle';
  const pendingLast = last?.role === 'answer' && last.status === 'pending';
  const liveRunning =
    live !== undefined && (live.status === 'waiting' || live.status === 'streaming');

  // Where the live turn goes: onto the stored pending answer, as a note on a finished answer that it
  // describes, or (when nothing is stored for it) as an entry of its own.
  const overlay: Overlay | undefined = useMemo(
    () =>
      active
        ? {
            status: live.status,
            text: live.text,
            stamp: live.stamp,
            errorCode: live.errorCode,
            truncated: live.truncated,
          }
        : undefined,
    [active, live],
  );
  const onLast =
    overlay !== undefined &&
    last?.role === 'answer' &&
    (pendingLast || (!liveRunning && last.status === overlay.status));
  const ownEntry = overlay !== undefined && !onLast && (liveRunning || last?.role !== 'answer');

  // The time of an entry that exists only on screen is when it first appeared, not "now" on every chunk.
  const appearedAt = useMemo(() => (ownEntry ? now() : 0), [ownEntry]);
  const ownRow: StoredEntry | undefined = useMemo(
    () =>
      ownEntry
        ? {
            id: 'live',
            conversationId: last?.conversationId ?? '',
            seq: (last?.seq ?? 0) + 1,
            role: 'answer',
            text: '',
            status: 'pending',
            createdAt: appearedAt,
          }
        : undefined,
    [ownEntry, appearedAt, last?.conversationId, last?.seq],
  );

  const today = formatter(i18n.language, timeZone, 'day').format(now());
  const cutAt = useMemo(() => contextCutAt(entries), [entries]);

  // Say how the turn is going, once per change of state; never the text.
  const said = active && live ? STATUS_SAID[live.status] : undefined;
  const sentence = useMemo(() => {
    if (!active || !live || said === undefined) return '';
    const parts = [t(said)];
    if (live.truncated) parts.push(t('entry.truncated'));
    else if (live.errorCode !== undefined && NOT_FINISHED_WELL.has(live.status))
      parts.push(t(errorKey(live.errorCode)));
    return compose(parts);
  }, [active, live?.status, live?.errorCode, live?.truncated, said, t]);
  useAnnounce('turn', sentence);

  // Follow the end while the reader is at the end; leave them alone when they have scrolled up to read.
  const region = useRef<HTMLElement>(null);
  const following = useRef(true);
  const first = entries[0]?.id;
  const lastUser = last?.role === 'user' ? last.id : undefined;
  const seenUser = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    following.current = true; // another conversation opens at its end
  }, [first]);
  useLayoutEffect(() => {
    if (lastUser !== undefined && lastUser !== seenUser.current) following.current = true; // a message was just sent
    seenUser.current = lastUser;
  }, [lastUser]);
  useLayoutEffect(() => {
    const el = region.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  });

  const rows: ReactNode[] = [];
  entries.forEach((entry, i) => {
    if (cutAt === i)
      rows.push(
        <p key="cut" className="fd-ledger__trim">
          {t('ledger.olderNotSent')}
        </p>,
      );
    const isLast = i === entries.length - 1;
    rows.push(
      <EntryRow
        key={entry.id}
        entry={entry}
        overlay={isLast && onLast ? overlay : undefined}
        today={today}
        timeZone={timeZone}
        now={isLast && onLast && liveRunning ? now : undefined}
      />,
    );
  });
  if (cutAt === entries.length && entries.length > 0)
    rows.push(
      <p key="cut" className="fd-ledger__trim">
        {t('ledger.olderNotSent')}
      </p>,
    );
  if (ownRow)
    rows.push(
      <EntryRow
        key="live"
        entry={ownRow}
        overlay={overlay}
        today={today}
        timeZone={timeZone}
        now={now}
      />,
    );

  return (
    <section
      ref={region}
      className="fd-ledger"
      aria-label={t('ledger.label')}
      aria-busy={liveRunning ? true : undefined}
      tabIndex={0}
      onScroll={(e) => {
        const el = e.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
      }}
    >
      {rows.length === 0 ? <p className="fd-ledger__empty">{t('ledger.empty')}</p> : rows}
    </section>
  );
}
