// SPDX-License-Identifier: Apache-2.0
//
// Undo, as the coding screen shows it (Phase 4b T18, plan D15). What it promises, and what it does not:
//
//  - Undo is offered only when the server says it has undo, no turn runs, and the last request wrote a file. The reason it is not
//    offered is said in words.
//  - Nothing is sent before a person confirms it on a slip (the same slip, arming wait and keys as the approval slip): the focus
//    starts on Cancel, Enter never confirms, a key that repeats answers nothing. The first slip names the files the request wrote;
//    a path that needs extra care (`.env`, `.git`, a shell start-up file) is confirmed ON ITS OWN slip, one path at a time. There is
//    no control for "all".
//  - What can be sent is nothing or ONE confirmed path inside the chosen folder. There is no overwrite of a file changed since and
//    no restore of a file outside the folder: the host refuses both, so this screen has no such button and says plainly that Undo
//    never touches files outside the work folder and never writes over a changed file.
//  - The answer is said as the server said it: "undone" only for `fullyUndone`, otherwise only part / nothing restored; a command
//    that ran and a cut list are always said; a request nobody answered is "unknown outcome" (never done, never failed), and is
//    never sent again unless the person asks again and confirms again.
//  - One request at a time. An answer that comes back after the conversation was left is dropped, not shown in another one.
//  - Everything aloud goes through the one announcer, as fixed sentences (never a path).
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAnnounce } from '../../app/live/announcer';
import { markHidden, placeOf } from '../../coding/diffLines';
import type { ChangedFiles } from '../../coding/changedFiles';
import type { UndoResult } from '../../coding/session';
import {
  confirmRequest,
  firstRequest,
  undoNotes,
  type ConflictReason,
  type UndoModel,
  type UndoRequest,
} from '../../coding/undoModel';
import { MAX_UNDO_PATH_CHARS } from '@frapto/app-server-protocol';
import { realClock, type SlipClock } from '../../ui/guard';
import { Slip as SlipPaper } from '../../ui/Slip';
import { PlaceFlag } from './DiffView';
import { APPROVAL_ARM_MS } from './Slip';
import './diff.css';
import './undo.css';

/** How long the slip's Restore waits after it appears: the same wait as Allow on the approval slip. */
const WORKING_MARK = '\u25CC';

export const UNDO_ARM_MS = APPROVAL_ARM_MS;
/** A list shows this many paths; the rest are behind a button. */
export const UNDO_FIRST_PATHS = 10;

type Out =
  | { kind: 'report'; model: UndoModel }
  | { kind: 'refused' }
  | { kind: 'unknown' }
  | { kind: 'blocked' };

type View =
  { k: 'idle' } | { k: 'ask' } | { k: 'run' } | { k: 'done'; out: Out; confirmed: number };

export interface UndoPanelProps {
  /** The server said it has undo (`capabilities.undo`). */
  supported: boolean;
  /** A turn is running: nothing can be undone now. */
  running: boolean;
  /** What the last request wrote (`changedFilesOf` of that turn). A guess that the server's answer replaces. */
  expected: ChangedFiles;
  /** The folder the person chose (an absolute path). */
  workspace: string | undefined;
  /** The controller's `undo`: one request, never repeated. */
  run: (req: UndoRequest) => Promise<UndoResult>;
  /** Changes when the panel must start again (a new request was sent). Defaults to the list of expected files. */
  resetKey?: string;
  clock?: SlipClock;
  armMs?: number;
}

const CONFLICT_KEY: Readonly<Record<ConflictReason, string>> = {
  modified_after: 'coding.undo.conflict.modified_after',
  missing: 'coding.undo.conflict.missing',
  unsafe_path: 'coding.undo.conflict.unsafe_path',
  needs_confirmation: 'coding.undo.conflict.needs_confirmation',
  backup_unusable: 'coding.undo.conflict.backup_unusable',
  io_error: 'coding.undo.conflict.io_error',
};
const OUTSIDE_KEY = {
  restored: 'coding.undo.outside.restored',
  removed: 'coding.undo.outside.removed',
  unchanged: 'coding.undo.outside.unchanged',
  left: 'coding.undo.outside.left',
} as const;
const FLAG_KEY: Readonly<Record<string, string>> = {
  outside_workspace: 'coding.undo.flag.outside_workspace',
  git_internal: 'coding.undo.flag.git_internal',
  dotenv: 'coding.undo.flag.dotenv',
  symlink_escape: 'coding.undo.flag.symlink_escape',
  exec_config: 'coding.undo.flag.exec_config',
  shell_startup: 'coding.undo.flag.shell_startup',
};
const NOTE_KEY = {
  shell_ran: 'coding.undo.shell_ran',
  truncated: 'coding.undo.truncated',
  partial: 'coding.undo.not_full',
} as const;

const HEADLINE_MARK: Readonly<Record<string, string>> = {
  undone: '■',
  partly_undone: '◐',
  nothing_restored: '◌',
  nothing_to_undo: '◌',
  turn_running: '◌',
  disabled: '◌',
  unreadable: '?',
  unknown: '?',
  refused: '×',
  blocked: '◌',
};

/** What the page says aloud for a state. Fixed sentences only. */
function announceKey(view: View): string {
  if (view.k === 'run') return 'coding.announce.undo_running';
  if (view.k !== 'done') return '';
  const o = view.out;
  switch (o.kind) {
    case 'unknown':
      return 'coding.announce.undo_unknown';
    case 'refused':
      return 'coding.announce.undo_refused';
    case 'blocked':
      return 'coding.announce.undo_blocked';
    case 'report':
      switch (o.model.headline) {
        case 'undone':
          return 'coding.announce.undo_done';
        case 'partly_undone':
          return 'coding.announce.undo_partial';
        case 'nothing_restored':
          return 'coding.announce.undo_nothing_restored';
        case 'nothing_to_undo':
          return 'coding.announce.undo_none';
        case 'turn_running':
        case 'disabled':
          return 'coding.announce.undo_blocked';
        default:
          return 'coding.announce.undo_unknown';
      }
  }
}

function PathText(p: { path: string; workspace: string | undefined }) {
  const marked = markHidden(p.path, MAX_UNDO_PATH_CHARS).text;
  return (
    <>
      <code className="fd-diff__path fd-undo__path fr-mono">{marked}</code>
      <PlaceFlag place={placeOf(p.path, p.workspace)} />
    </>
  );
}

/** A list of paths that shows the first ten and folds the rest. */
function PathList(p: {
  className: string;
  paths: readonly string[];
  workspace: string | undefined;
}) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const id = useId();
  const shown = all ? p.paths : p.paths.slice(0, UNDO_FIRST_PATHS);
  const rest = p.paths.length - UNDO_FIRST_PATHS;
  return (
    <>
      <ul className={`fd-undo__list ${p.className}`} id={id}>
        {shown.map((path, i) => (
          <li key={i} className="fd-undo__item">
            <PathText path={path} workspace={p.workspace} />
          </li>
        ))}
      </ul>
      {rest > 0 && (
        <button
          type="button"
          className="fd-undo__fold"
          aria-expanded={all}
          aria-controls={id}
          onClick={() => setAll((v) => !v)}
        >
          {all ? t('coding.undo.fewer') : t('coding.undo.more', { n: rest })}
        </button>
      )}
    </>
  );
}

export function UndoPanel(p: UndoPanelProps) {
  const { t } = useTranslation();
  const clock = p.clock ?? realClock;
  const armMs = p.armMs ?? UNDO_ARM_MS;
  const [view, setView] = useState<View>({ k: 'idle' });
  const [askPath, setAskPath] = useState<number | null>(null);
  const [said, setSaid] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const lock = useRef(false);
  const epoch = useRef(0);
  const back = useRef<'open' | number | null>(null);
  const titleId = useId();
  const reasonId = useId();
  const runId = useId();

  const expected = useMemo(
    () => p.expected.files.filter((f) => f.state === 'changed' || f.state === 'unknown'),
    [p.expected],
  );
  const signature = p.resetKey ?? expected.map((f) => f.raw).join('\n');

  // Another conversation, folder or request: what was shown belongs to the old one. An answer still on its way is dropped.
  useEffect(() => {
    epoch.current++;
    lock.current = false;
    setView({ k: 'idle' });
    setAskPath(null);
    return () => {
      epoch.current++;
    };
  }, [p.workspace, signature]);

  const reason: string | undefined = !p.supported
    ? 'coding.undo.headline.disabled'
    : p.running
      ? 'coding.undo.headline.turn_running'
      : expected.length === 0
        ? 'coding.undo.headline.nothing_to_undo'
        : undefined;

  const key = announceKey(view);
  useAnnounce('undo', key === '' ? '' : t(key), said);

  // The answer takes the focus (it is new content the keyboard would otherwise have to hunt for).
  useLayoutEffect(() => {
    if (view.k === 'done') result.current?.focus();
  }, [view]);
  // A slip that was cancelled gives the focus back to what opened it.
  useLayoutEffect(() => {
    const b = back.current;
    if (b === null) return;
    back.current = null;
    const sel = b === 'open' ? '[data-undo="open"]' : `[data-row="${b}"] [data-undo="review"]`;
    root.current?.querySelector<HTMLElement>(sel)?.focus();
  }, [view, askPath]);

  async function go(req: UndoRequest): Promise<void> {
    if (lock.current) return;
    lock.current = true;
    const at = epoch.current;
    const confirmed = view.k === 'done' ? view.confirmed + (req.confirmPaths ? 1 : 0) : 0;
    setAskPath(null);
    setView({ k: 'run' });
    let r: UndoResult;
    try {
      r = await p.run(req);
    } catch {
      r = { kind: 'unknown' };
    }
    if (epoch.current !== at) return; // left meanwhile: nothing of it is shown here
    lock.current = false;
    setSaid((n) => n + 1);
    switch (r.kind) {
      case 'report':
        setView({ k: 'done', out: { kind: 'report', model: r.model }, confirmed });
        break;
      case 'turn_running':
        setView({ k: 'done', out: { kind: 'blocked' }, confirmed });
        break;
      case 'refused':
        setView({ k: 'done', out: { kind: 'refused' }, confirmed });
        break;
      case 'unknown':
        setView({ k: 'done', out: { kind: 'unknown' }, confirmed });
        break;
      case 'no_session':
        setView({ k: 'idle' });
        break;
    }
  }

  const busy = view.k === 'run';
  const canOpen = reason === undefined && !busy && view.k === 'idle';
  const riskLabel = `${t('coding.risk.label')}: ${t('coding.risk.medium')}`;

  const openAll = (
    <div className="fd-undo__ask">
      <button
        type="button"
        className="fd-undo__btn"
        data-undo="open"
        aria-disabled={canOpen ? undefined : true}
        aria-describedby={canOpen ? undefined : busy ? runId : reasonId}
        onClick={() => {
          if (canOpen) setView({ k: 'ask' });
        }}
      >
        {t('coding.undo.button')}
      </button>
      {!canOpen && reason !== undefined && (
        <p className="fd-undo__reason" id={reasonId}>
          {t(reason)}
        </p>
      )}
    </div>
  );

  const done = view.k === 'done' ? view.out : undefined;
  const model = done?.kind === 'report' ? done.model : undefined;

  return (
    <section
      ref={root}
      className="fd-undo"
      aria-labelledby={titleId}
      aria-busy={busy ? true : undefined}
    >
      <h2 className="fd-undo__title" id={titleId}>
        {t('coding.undo.title')}
      </h2>
      <p className="fd-undo__note">{t('coding.undo.intro')}</p>
      <ul className="fd-undo__promises">
        <li>{t('coding.undo.outside_note')}</li>
        <li>{t('coding.undo.changed_note')}</li>
        <li>{t('coding.undo.shell_ran')}</li>
      </ul>

      {view.k === 'idle' && (
        <>
          {expected.length > 0 && (
            <div className="fd-undo__expected">
              <h3 className="fd-undo__sub">{t('coding.undo.expected_title')}</h3>
              <PathList
                className="fd-undo__expected-list"
                paths={expected.map((f) => f.raw)}
                workspace={p.workspace}
              />
              <p className="fd-undo__note">{t('coding.undo.expected_note')}</p>
            </div>
          )}
          {openAll}
        </>
      )}

      {view.k === 'ask' && (
        <SlipPaper
          state="pending"
          risk="medium"
          riskLabel={riskLabel}
          tool={t('coding.undo.slip.tool_all')}
          stateLabel={t('coding.undo.slip.state')}
          labels={{
            reject: t('coding.undo.slip.cancel'),
            approve: t('coding.undo.slip.confirm_all'),
          }}
          onReject={() => {
            back.current = 'open';
            setView({ k: 'idle' });
          }}
          onApprove={() => void go(firstRequest())}
          clock={clock}
          armMs={armMs}
        >
          <PathList
            className="fd-undo__slip-list"
            paths={expected.map((f) => f.raw)}
            workspace={p.workspace}
          />
          <p className="fd-slip__fine">{t('coding.undo.slip.risk_note')}</p>
          <p className="fd-slip__fine">{t('coding.undo.slip.fine_all')}</p>
        </SlipPaper>
      )}

      {busy && (
        <>
          {openAll}
          <p className="fd-undo__running" id={runId}>
            <span className="fd-undo__mark" aria-hidden="true">
              {WORKING_MARK}
            </span>
            {t('coding.undo.running')}
          </p>
        </>
      )}

      {done !== undefined && (
        <div
          ref={result}
          className="fd-undo__result"
          tabIndex={-1}
          data-outcome={model !== undefined ? model.headline : done.kind}
        >
          <Headline out={done} />
          {model !== undefined && (
            <Details
              model={model}
              workspace={p.workspace}
              askPath={askPath}
              busy={busy}
              clock={clock}
              armMs={armMs}
              riskLabel={riskLabel}
              onAsk={(i) => setAskPath(i)}
              onCancel={(i) => {
                back.current = i;
                setAskPath(null);
              }}
              onConfirm={(path) => {
                const r = confirmRequest(model, path);
                if (r !== null) void go(r);
              }}
            />
          )}
          {(done.kind === 'unknown' || done.kind === 'refused' || done.kind === 'blocked') && (
            <button
              type="button"
              className="fd-undo__btn"
              data-undo="again"
              onClick={() => {
                back.current = 'open';
                setView({ k: 'idle' });
              }}
            >
              {t('coding.undo.ask_again')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function Headline(p: { out: Out }) {
  const { t } = useTranslation();
  const o = p.out;
  let mark: string;
  let text: string;
  let note: string | undefined;
  switch (o.kind) {
    case 'unknown':
      mark = HEADLINE_MARK['unknown']!;
      text = t('coding.undo.headline.unknown');
      note = t('coding.undo.headline.unknown_note');
      break;
    case 'refused':
      mark = HEADLINE_MARK['refused']!;
      text = t('coding.undo.headline.refused');
      break;
    case 'blocked':
      mark = HEADLINE_MARK['blocked']!;
      text = t('coding.undo.headline.turn_running');
      break;
    case 'report':
      mark = HEADLINE_MARK[o.model.headline] ?? '?';
      text = t(`coding.undo.headline.${o.model.headline}`);
      break;
  }
  return (
    <>
      <p className="fd-undo__headline">
        <span className="fd-undo__mark" aria-hidden="true">
          {mark}
        </span>
        {text}
      </p>
      {note !== undefined && <p className="fd-undo__note">{note}</p>}
    </>
  );
}

function Details(p: {
  model: UndoModel;
  workspace: string | undefined;
  askPath: number | null;
  busy: boolean;
  clock: SlipClock;
  armMs: number;
  riskLabel: string;
  onAsk(i: number): void;
  onCancel(i: number): void;
  onConfirm(path: string): void;
}) {
  const { t } = useTranslation();
  const m = p.model;
  const notes = undoNotes(m);
  // a path that asks for a go-ahead is shown once, in its own section, not again as a conflict
  const asking = new Set(m.needsConfirmation.map((n) => n.path));
  const left = m.conflicts.filter(
    (c) => !(c.reason === 'needs_confirmation' && asking.has(c.path)),
  );
  const blocked = m.needsConfirmation.filter((n) => !n.confirmable);
  const mayAsk = m.needsConfirmation.filter((n) => n.confirmable);
  return (
    <>
      {notes.length > 0 && (
        <ul className="fd-undo__notes">
          {notes.map((n) => (
            <li key={n}>{t(NOTE_KEY[n])}</li>
          ))}
        </ul>
      )}
      {m.restored.length > 0 && (
        <Group title={t('coding.undo.section.restored', { n: m.restored.length })}>
          <PathList className="fd-undo__restored" paths={m.restored} workspace={p.workspace} />
        </Group>
      )}
      {m.removed.length > 0 && (
        <Group title={t('coding.undo.section.removed', { n: m.removed.length })}>
          <PathList className="fd-undo__removed" paths={m.removed} workspace={p.workspace} />
        </Group>
      )}
      {mayAsk.length > 0 && (
        <Group title={t('coding.undo.section.needs', { n: mayAsk.length })}>
          <ul className="fd-undo__list fd-undo__needs">
            {mayAsk.map((n) => {
              const i = m.needsConfirmation.indexOf(n);
              const open = p.askPath === i;
              return (
                <li key={i} className="fd-undo__item fd-undo__item--row" data-row={i}>
                  {!open && (
                    <>
                      <PathText path={n.path} workspace={p.workspace} />
                      <FlagWords flags={n.flags} />
                      <button
                        type="button"
                        className="fd-undo__btn"
                        data-undo="review"
                        aria-disabled={p.busy ? true : undefined}
                        onClick={() => !p.busy && p.onAsk(i)}
                      >
                        {t('coding.undo.review_one')}
                      </button>
                    </>
                  )}
                  {open && (
                    <SlipPaper
                      state="pending"
                      risk="medium"
                      riskLabel={p.riskLabel}
                      tool={t('coding.undo.slip.tool_one')}
                      stateLabel={t('coding.undo.slip.state')}
                      labels={{
                        reject: t('coding.undo.slip.cancel'),
                        approve: t('coding.undo.confirm_one'),
                      }}
                      onReject={() => p.onCancel(i)}
                      onApprove={() => p.onConfirm(n.path)}
                      clock={p.clock}
                      armMs={p.armMs}
                    >
                      <PathText path={n.path} workspace={p.workspace} />
                      <FlagWords flags={n.flags} />
                      <p className="fd-slip__fine">{t('coding.undo.slip.risk_note')}</p>
                      <p className="fd-slip__fine">{t('coding.undo.slip.fine_one')}</p>
                    </SlipPaper>
                  )}
                </li>
              );
            })}
          </ul>
        </Group>
      )}
      {(left.length > 0 || blocked.length > 0) && (
        <Group title={t('coding.undo.section.left', { n: left.length + blocked.length })}>
          <ul className="fd-undo__list fd-undo__left">
            {left.map((c, i) => (
              <li key={`c${i}`} className="fd-undo__item fd-undo__item--row" data-reason={c.reason}>
                <PathText path={c.path} workspace={p.workspace} />
                <span className="fd-undo__why">{t(CONFLICT_KEY[c.reason])}</span>
              </li>
            ))}
            {blocked.map((n, i) => (
              <li key={`b${i}`} className="fd-undo__item fd-undo__item--row" data-reason="blocked">
                <PathText path={n.path} workspace={p.workspace} />
                <FlagWords flags={n.flags} />
                <span className="fd-undo__why">{t('coding.undo.not_confirmable')}</span>
              </li>
            ))}
          </ul>
        </Group>
      )}
      {m.outside.length > 0 && (
        <Group title={t('coding.undo.section.outside', { n: m.outside.length })}>
          <ul className="fd-undo__list fd-undo__outside">
            {m.outside.map((o, i) => (
              <li key={i} className="fd-undo__item fd-undo__item--row" data-status={o.status}>
                <PathText path={o.path} workspace={p.workspace} />
                <span className="fd-undo__why">
                  {t(OUTSIDE_KEY[o.status])}
                  {o.copyKept ? ` ${t('coding.undo.copy_kept')}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </Group>
      )}
    </>
  );
}

function FlagWords(p: { flags: readonly string[] }) {
  const { t } = useTranslation();
  if (p.flags.length === 0) return null;
  return (
    <span className="fd-undo__flags">
      {p.flags.map((f) => (
        <span key={f} className="fd-undo__flag">
          {t(Object.hasOwn(FLAG_KEY, f) ? FLAG_KEY[f]! : 'coding.undo.flag.unknown')}
        </span>
      ))}
    </span>
  );
}

function Group(p: { title: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <section className="fd-undo__group" aria-labelledby={id}>
      <h3 className="fd-undo__sub" id={id}>
        {p.title}
      </h3>
      {p.children}
    </section>
  );
}
