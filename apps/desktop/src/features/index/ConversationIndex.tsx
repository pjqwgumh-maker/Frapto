// SPDX-License-Identifier: Apache-2.0
import { Button, Dialog } from '@frapto/ui';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { currentAnnouncer } from '../../app/live/announcer';
import { storeErrorKey } from '../../i18n/keys';
import type { Conversation, ConversationStore } from '../../store/types';
import { groupByDay, whenLabel, type DayGroup } from './groupByDay';
import { useConversations, type LastError } from './useConversations';
import { useNarrow } from './useNarrow';

/** Where focus goes once the screen has settled after a change (the element it was on may be gone). */
type Focus = { kind: 'open'; id: string } | { kind: 'new' } | { kind: 'toggle' };

type Ask = { kind: 'delete'; id: string; name: string } | { kind: 'all' };

const GROUP_KEY: Record<DayGroup, string> = {
  today: 'index.group.today',
  yesterday: 'index.group.yesterday',
  older: 'index.group.older',
};

const fold = (s: string) => s.normalize('NFKC').toLocaleLowerCase();

function PlusGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
      <path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.75" />
    </svg>
  );
}

/** A triangle that points right while the list is folded and down while it is open: a shape, not a colour. */
function FoldGlyph({ open }: { open: boolean }) {
  return (
    <svg
      className="fd-index__fold"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      aria-hidden="true"
      focusable="false"
      data-fold={open ? 'open' : 'closed'}
    >
      <path d={open ? 'M2 4l4 5 4-5z' : 'M4 2l5 4-5 4z'} fill="currentColor" />
    </svg>
  );
}

/** A cross in a circle, so an error is a shape and words (the colour only repeats it). */
function CrossGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
      <circle cx="7" cy="7" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M4.75 4.75l4.5 4.5M9.25 4.75l-4.5 4.5" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

/**
 * The index of the ledger: one line per conversation, ruled, newest first and grouped by day. The one on
 * screen has a short brass tick at its left edge (and a heavier title); nothing is filled. A conversation
 * can be opened, renamed in place, or deleted after a question that names it; "delete all" asks too.
 *
 * Titles come from the store and are written by the person (or, later, taken from what they wrote): they are
 * rendered as text, in their own direction (`dir="auto"`), never as markup. Every failure is one of the
 * store's codes turned into a fixed sentence; what the store or the disk said is not shown.
 *
 * The keyboard: the list is one tab stop (the open conversation, or the last one focused); arrows, Home
 * and End move between conversations, Enter opens, F2 renames, Delete asks to delete. In a window of 900px
 * or less the whole index folds under a heading (`aria-expanded`).
 *
 * `onSelect(null)` means "no conversation": the one on screen was deleted (or all were). `refreshToken` is
 * how the screen says the store changed underneath (an answer finished, a title was set): reading again.
 */
export function ConversationIndex(p: {
  store: ConversationStore;
  /** The clock: stamps changes and decides which day is "today". */
  now: () => number;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  /** IANA zone for "today" and for the times shown. Default: this computer's. */
  timeZone?: string;
  newId?: () => string;
  refreshToken?: number;
  /**
   * The conversation that has an answer coming. It (and "delete all") cannot be deleted until that ends: the
   * answer is being written into it. Anything else can.
   */
  busyId?: string | null;
}) {
  const { t } = useTranslation();
  const narrow = useNarrow();
  const panelId = useId();
  const headingId = useId();
  const api = useConversations({
    store: p.store,
    now: p.now,
    newId: p.newId ?? (() => crypto.randomUUID()),
    ...(p.refreshToken !== undefined ? { refreshToken: p.refreshToken } : {}),
  });

  const [filter, setFilter] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; draft: string } | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [notice, setNotice] = useState<'busy' | 'busyAll' | null>(null);

  const rootRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [creating, setCreating] = useState(false);
  const [refocus, setRefocus] = useState(0); // bumped to put the cursor back in the rename field
  const pending = useRef<Focus | null>(null);
  const settled = useRef(false); // the rename in the field has been saved or dropped: a blur after that means nothing

  const untitled = t('index.untitled');
  const nameOf = (c: { title: string }) => (c.title === '' ? untitled : c.title);

  const needle = fold(filter.trim());
  const visible = useMemo(
    () =>
      needle === ''
        ? api.items
        : api.items.filter((c) => fold(c.title === '' ? untitled : c.title).includes(needle)),
    [api.items, needle, untitled],
  );
  const groups = useMemo(
    () => groupByDay(visible, p.now(), p.timeZone),
    // `p.now` is read for the day only: a new function each render must not redo the grouping.
    [visible, p.timeZone],
  );

  const visibleCount = useRef(0);
  visibleCount.current = visible.length;

  // The one tab stop of the list.
  const stopId =
    activeId !== null && visible.some((c) => c.id === activeId)
      ? activeId
      : p.selectedId !== null && visible.some((c) => c.id === p.selectedId)
        ? p.selectedId
        : (visible[0]?.id ?? null);

  useEffect(() => {
    setActiveId(null);
  }, [p.selectedId]);

  // Focus that has to wait for the screen to settle (the element it was on was replaced or removed).
  useEffect(() => {
    const f = pending.current;
    if (!f) return;
    pending.current = null;
    if (f.kind === 'new') rootRef.current?.querySelector<HTMLElement>('.fd-index__new')?.focus();
    else if (f.kind === 'toggle') toggleRef.current?.focus();
    else
      listRef.current
        ?.querySelectorAll<HTMLButtonElement>('[data-open]')
        .forEach((b) => b.dataset['id'] === f.id && b.focus());
  });

  // Said through the one announcer (topic `list`): how many match, and what went wrong.
  const firstFilter = useRef(true);
  useEffect(() => {
    if (firstFilter.current) {
      firstFilter.current = false;
      return;
    }
    const n = visibleCount.current;
    currentAnnouncer().say(
      'list',
      n === 0
        ? t('index.noMatch')
        : n === 1
          ? t('index.countOne')
          : t('index.countMany', { count: n }),
    );
  }, [needle, t]);

  const errorText = (e: LastError | null) => (e ? t(storeErrorKey(e.code)) : '');
  const say = (text: string) => currentAnnouncer().say('list', text);
  const errorSaid = useRef<LastError | null>(null);
  useEffect(() => {
    if (api.error && api.error !== errorSaid.current) say(errorText(api.error));
    errorSaid.current = api.error;
  }, [api.error]);

  const fold_ = () => {
    setExpanded(false);
    pending.current = { kind: 'toggle' };
  };

  function choose(id: string) {
    p.onSelect(id);
    if (narrow && expanded) fold_();
  }

  async function create() {
    setCreating(true);
    const c = await api.create();
    setCreating(false);
    if (!c) return;
    setFilter('');
    say(t('index.said.created'));
    p.onSelect(c.id);
    if (narrow && expanded) fold_();
  }

  // Rename ------------------------------------------------------------------------------------------
  function startRename(c: Conversation) {
    api.clearError();
    setNotice(null);
    settled.current = false;
    setEditing({ id: c.id, draft: c.title });
  }

  function stopRename() {
    settled.current = true;
    if (editing) pending.current = { kind: 'open', id: editing.id };
    setEditing(null);
    api.clearError();
  }

  async function commitRename() {
    if (!editing || settled.current) return;
    const c = api.items.find((x) => x.id === editing.id);
    if (!c || editing.draft === c.title) {
      stopRename();
      return;
    }
    settled.current = true;
    const ok = await api.rename(editing.id, editing.draft);
    if (ok) {
      say(t('index.said.renamed'));
      pending.current = { kind: 'open', id: editing.id };
      setEditing(null);
    } else {
      settled.current = false; // the field stays, with the reason under it
      setRefocus((n) => n + 1);
    }
  }

  // Delete ------------------------------------------------------------------------------------------
  const busyId = p.busyId ?? null;
  /** An answer is being written into `id` (or, for `null`, into any conversation: "delete all"). */
  const blocked = (id: string | null) => busyId !== null && (id === null || id === busyId);
  const NOTICE_KEY = { busy: 'index.busyDelete', busyAll: 'index.busyDeleteAll' } as const;
  function refuse(kind: 'busy' | 'busyAll') {
    setNotice(kind);
    say(t(NOTICE_KEY[kind]));
  }
  // The sentence is about an answer that is coming; once none is, it has nothing left to say.
  useEffect(() => {
    if (busyId === null) setNotice(null);
  }, [busyId]);

  function askDelete(c: Conversation) {
    api.clearError();
    if (blocked(c.id)) {
      refuse('busy');
      return;
    }
    setNotice(null);
    setAsk({ kind: 'delete', id: c.id, name: nameOf(c) });
  }

  async function confirm() {
    if (!ask) return;
    // An answer may have started while the question was open.
    if (blocked(ask.kind === 'all' ? null : ask.id)) {
      setAsk(null);
      refuse(ask.kind === 'all' ? 'busyAll' : 'busy');
      return;
    }
    if (ask.kind === 'all') {
      const ok = await api.removeAll();
      if (ok) {
        say(t('index.said.deletedAll'));
        if (p.selectedId !== null) p.onSelect(null);
        pending.current = { kind: 'new' };
      }
    } else {
      const at = visible.findIndex((c) => c.id === ask.id);
      const next = visible[at + 1] ?? visible[at - 1];
      const ok = await api.remove(ask.id);
      if (ok) {
        say(t('index.said.deleted'));
        if (p.selectedId === ask.id) p.onSelect(null);
        pending.current = next ? { kind: 'open', id: next.id } : { kind: 'new' };
      }
    }
    setAsk(null);
  }

  // Keyboard on a conversation ----------------------------------------------------------------------
  function onRowKey(e: ReactKeyboardEvent<HTMLButtonElement>, c: Conversation) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const buttons = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('[data-open]') ?? [],
    );
    const at = buttons.indexOf(e.currentTarget);
    let to: HTMLButtonElement | undefined;
    if (e.key === 'ArrowDown') to = buttons[Math.min(at + 1, buttons.length - 1)];
    else if (e.key === 'ArrowUp') to = buttons[Math.max(at - 1, 0)];
    else if (e.key === 'Home') to = buttons[0];
    else if (e.key === 'End') to = buttons[buttons.length - 1];
    else if (e.key === 'F2') {
      e.preventDefault();
      startRename(c);
      return;
    } else if (e.key === 'Delete') {
      e.preventDefault();
      askDelete(c);
      return;
    } else return;
    e.preventDefault();
    to?.focus();
  }

  function onRootKey(e: ReactKeyboardEvent<HTMLElement>) {
    if (e.key === 'Escape' && narrow && expanded && !e.defaultPrevented) {
      e.preventDefault();
      fold_();
    }
  }

  const failedToLoad = api.status === 'failed';
  const current = api.items.find((c) => c.id === p.selectedId);
  const errorLine = notice ? t(NOTICE_KEY[notice]) : api.error ? errorText(api.error) : '';
  const errorInField = editing !== null && errorLine !== '';
  const hidden = narrow && !expanded;

  return (
    <nav
      className="fd-index"
      ref={rootRef}
      aria-labelledby={headingId}
      data-narrow={narrow ? 'true' : 'false'}
      onKeyDown={onRootKey}
    >
      <div className="fd-index__head">
        <h2 className="fd-index__heading" id={headingId}>
          {narrow ? (
            <button
              type="button"
              className="fd-index__toggle"
              ref={toggleRef}
              aria-expanded={expanded}
              aria-controls={panelId}
              onClick={() => setExpanded((v) => !v)}
            >
              <FoldGlyph open={expanded} />
              <span className="fd-index__toggle-word">{t('index.title')}</span>
              {current && (
                <span className="fd-index__toggle-current" dir="auto">
                  {nameOf(current)}
                </span>
              )}
            </button>
          ) : (
            t('index.title')
          )}
        </h2>
        <Button
          variant="secondary"
          className="fd-index__new"
          busy={creating}
          onClick={() => void create()}
        >
          <PlusGlyph />
          {t('index.new')}
        </Button>
      </div>

      <div className="fd-index__panel" id={panelId} hidden={hidden}>
        <div className="fd-index__search">
          <input
            type="search"
            className="fr-control fd-index__filter"
            aria-label={t('index.filter')}
            placeholder={t('index.filter')}
            autoComplete="off"
            spellCheck={false}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && filter !== '') {
                e.preventDefault();
                setFilter('');
              }
            }}
          />
        </div>

        {errorLine !== '' && !errorInField && (
          <p className="fd-index__error" data-part="error">
            <CrossGlyph />
            <span>{errorLine}</span>
          </p>
        )}

        <div className="fd-index__list" ref={listRef}>
          {api.status === 'loading' && <p className="fd-index__note">{t('index.loading')}</p>}
          {failedToLoad && (
            <div className="fd-index__note">
              <Button variant="quiet" onClick={() => void api.reload()}>
                {t('index.retry')}
              </Button>
            </div>
          )}
          {api.status === 'ready' && api.items.length === 0 && errorLine === '' && (
            <p className="fd-index__note">{t('index.empty')}</p>
          )}
          {api.status === 'ready' && api.items.length > 0 && visible.length === 0 && (
            <p className="fd-index__note">{t('index.noMatch')}</p>
          )}

          {groups.map(({ group, items }) => (
            <GroupList key={group} group={group} labelKey={GROUP_KEY[group]}>
              {items.map((c) => {
                const name = nameOf(c);
                const isCurrent = c.id === p.selectedId;
                const when = whenLabel(c.updatedAt, group, p.timeZone);
                const isEditing = editing?.id === c.id;
                return (
                  <li
                    key={c.id}
                    className="fd-index__item"
                    data-current={isCurrent ? 'true' : undefined}
                  >
                    {isCurrent && (
                      <span className="fd-index__tick" data-part="tick" aria-hidden="true" />
                    )}
                    {isEditing ? (
                      <div className="fd-index__edit">
                        <RenameField
                          value={editing.draft}
                          label={t('index.renameLabel')}
                          invalid={errorInField}
                          describedBy={errorInField ? `${panelId}-rename-error` : undefined}
                          refocus={refocus}
                          onChange={(draft) => setEditing({ id: c.id, draft })}
                          onCommit={() => void commitRename()}
                          onCancel={stopRename}
                        />
                        {errorInField && (
                          <p
                            className="fd-index__error"
                            id={`${panelId}-rename-error`}
                            data-part="error"
                          >
                            <CrossGlyph />
                            <span>{errorLine}</span>
                          </p>
                        )}
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="fd-index__open"
                          data-open=""
                          data-id={c.id}
                          tabIndex={c.id === stopId ? 0 : -1}
                          aria-current={isCurrent ? 'true' : undefined}
                          aria-keyshortcuts="F2 Delete"
                          onFocus={() => setActiveId(c.id)}
                          onKeyDown={(e) => onRowKey(e, c)}
                          onClick={() => choose(c.id)}
                        >
                          <span className="fd-index__title" data-part="title" dir="auto">
                            {name}
                          </span>
                          {when.text !== '' && (
                            <time className="fd-index__when fr-mono" dateTime={when.iso}>
                              {when.text}
                            </time>
                          )}
                        </button>
                        <span className="fd-index__actions">
                          <button
                            type="button"
                            className="fd-index__act"
                            aria-label={t('index.renameRow', { name })}
                            onClick={() => startRename(c)}
                          >
                            {t('index.rename')}
                          </button>
                          <button
                            type="button"
                            className="fd-index__act"
                            aria-label={t('index.deleteRow', { name })}
                            onClick={() => askDelete(c)}
                          >
                            {t('index.delete')}
                          </button>
                        </span>
                      </>
                    )}
                  </li>
                );
              })}
            </GroupList>
          ))}
        </div>

        <div className="fd-index__foot">
          <Button
            variant="quiet"
            disabled={api.items.length === 0}
            onClick={() => {
              api.clearError();
              if (blocked(null)) {
                refuse('busyAll');
                return;
              }
              setNotice(null);
              setAsk({ kind: 'all' });
            }}
          >
            {t('index.deleteAll')}
          </Button>
        </div>
      </div>

      <Dialog
        open={ask !== null}
        title={ask?.kind === 'all' ? t('index.deleteAll.title') : t('index.delete.title')}
        closeLabel={t('index.close')}
        onClose={() => setAsk(null)}
      >
        {ask?.kind === 'delete' && (
          <p className="fd-index__named" dir="auto">
            {ask.name}
          </p>
        )}
        <p>{ask?.kind === 'all' ? t('index.deleteAll.body') : t('index.delete.body')}</p>
        <div className="fd-index__ask">
          <Button variant="secondary" onClick={() => setAsk(null)}>
            {t('index.cancel')}
          </Button>
          <Button variant="danger" busy={api.busy} onClick={() => void confirm()}>
            {ask?.kind === 'all' ? t('index.deleteAll.confirm') : t('index.delete.confirm')}
          </Button>
        </div>
      </Dialog>
    </nav>
  );
}

/** One day's heading and its list, the list named by the heading. */
function GroupList(p: { group: DayGroup; labelKey: string; children: ReactNode }) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <div className="fd-index__group" data-group={p.group}>
      <h3 className="fd-index__day" id={id}>
        {t(p.labelKey)}
      </h3>
      <ul className="fd-index__items" aria-labelledby={id}>
        {p.children}
      </ul>
    </div>
  );
}

/**
 * The title as it is being renamed, in the row. It takes the cursor (and selects the old name) when it
 * appears. Enter saves (not the Enter that confirms an input-method conversion, which is how Japanese is
 * typed), Escape drops the change, leaving the field saves a changed name.
 */
function RenameField(p: {
  value: string;
  label: string;
  invalid: boolean;
  describedBy: string | undefined;
  /** Changes when the field should take the cursor again (a save was refused). */
  refocus: number;
  onChange: (v: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else ref.current?.focus();
  }, [p.refocus]);
  return (
    <input
      type="text"
      className="fr-control fd-index__rename"
      ref={ref}
      aria-label={p.label}
      aria-invalid={p.invalid ? true : undefined}
      aria-describedby={p.describedBy}
      autoComplete="off"
      spellCheck={false}
      dir="auto"
      value={p.value}
      onChange={(e) => p.onChange(e.target.value)}
      onBlur={p.onCommit}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          p.onCommit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          p.onCancel();
        }
      }}
    />
  );
}
