// SPDX-License-Identifier: Apache-2.0
import { Banner, Button, Dialog, EmptyState, Lamp } from '@frapto/ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker } from 'react-router-dom';
import { PreconditionConflict } from '../../app/conflict/PreconditionConflict';
import { useIsStale } from '../../app/connection/useConnectionState';
import { DraftMark } from '../routes/editIcons';
import { ConflictText } from './ConflictText';
import { DiffView } from './DiffView';
import { Editor, type EditorHandle } from './Editor';
import { Problems, toItems, type Item } from './Problems';
import { ProposalNotice } from './ProposalNotice';
import { useConfigEditor } from './useConfigEditor';
import './config.css';

/** The proposals whose notice has already taken focus (by identity; gone with the proposal). */
const focused = new WeakSet<object>();

/** Settings: the relay's config file as text, with checks and a diff before anything is written. */
export function ConfigScreen() {
  const { t, i18n } = useTranslation();
  const ed = useConfigEditor();
  const stale = useIsStale();
  const editor = useRef<EditorHandle>(null);
  const [confirming, setConfirming] = useState(false);
  const [toTomlAsk, setToTomlAsk] = useState(false);
  const [switchBlocked, setSwitchBlocked] = useState(false);
  const [saved, setSaved] = useState(false);
  const [dismissed, setDismissed] = useState<unknown>(null);
  const noticeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (ed.dirty) setSaved(false);
  }, [ed.dirty]);

  // A proposal has just been put here: reading starts at the notice, not wherever focus was. Only
  // once per proposal: coming back to Settings while the draft is still it does not pull focus again.
  const proposal = ed.source;
  useEffect(() => {
    if (proposal === null || focused.has(proposal)) return;
    focused.add(proposal);
    noticeRef.current?.focus();
  }, [proposal]);

  // Leaving with unsaved text asks first.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      ed.dirty && currentLocation.pathname !== nextLocation.pathname,
  );

  const format = ed.mode === 'toml' ? t('config.mode.toml') : t('config.mode.json');

  // Everything wrong with the text, in the order it matters: the syntax first.
  const problems = useMemo<Item[]>(() => {
    const out: Item[] = [];
    if (ed.syntax) {
      const m = ed.syntax.message;
      const reasonKey = `config.reason.${m}`;
      const reason = i18n.exists(reasonKey) ? t(reasonKey) : '';
      const head =
        m === 'empty'
          ? t('config.problem.empty')
          : m === 'not_object'
            ? t('config.problem.notObject')
            : ed.syntax.line !== undefined
              ? t('config.problem.syntaxAt', {
                  format,
                  line: ed.syntax.line,
                  column: ed.syntax.column ?? 1,
                })
              : t('config.problem.syntax', { format });
      out.push({
        severity: 'error',
        message: reason !== '' && m !== 'empty' && m !== 'not_object' ? `${head}: ${reason}` : head,
        line: ed.syntax.line,
      });
    }
    if (ed.hasMarker) out.push({ severity: 'error', message: t('config.problem.marker') });
    out.push(...toItems(ed.refused, 'error', ed.text, ed.mode));
    if (ed.refused.length === 0)
      out.push(...toItems(ed.verdict?.problems ?? [], 'error', ed.text, ed.mode));
    return out;
  }, [ed.syntax, ed.hasMarker, ed.refused, ed.verdict, ed.text, ed.mode, format, t]);
  const warnings = useMemo(
    () => toItems(ed.verdict?.warnings ?? [], 'warning', ed.text, ed.mode),
    [ed.verdict, ed.text, ed.mode],
  );
  // These describe the file on disk, not the text in the editor: no lines to point at.
  const diskProblems = useMemo(
    () => toItems(ed.file?.problems ?? [], 'error', null, ed.mode),
    [ed.file, ed.mode],
  );

  if (!ed.ready) {
    if (ed.loadFailed) {
      return (
        <EmptyState
          title={t('config.loadFailed.title')}
          body={t('config.loadFailed.body')}
          action={
            <Button variant="secondary" onClick={ed.reload}>
              {t('config.loadFailed.retry')}
            </Button>
          }
        />
      );
    }
    return <p className="cfg-note">{t('config.loading')}</p>;
  }

  const busy = ed.saving || ed.resolving;
  const locked = ed.status === 'conflict';
  const err = ed.error;
  const conflictOpen =
    ed.status === 'conflict' && ed.conflict !== null && dismissed !== ed.conflict.theirs;

  function chooseMode(m: 'toml' | 'json') {
    if (m === ed.mode) return;
    if (m === 'toml' && ed.jsonEdited) {
      setToTomlAsk(true);
      return;
    }
    const r = ed.setMode(m);
    setSwitchBlocked(!r.ok);
  }

  async function save() {
    const r = await ed.save();
    setConfirming(false);
    if (r === 'saved') setSaved(true);
  }

  const verdictLamp = ed.checkFailed ? (
    <Lamp state="unknown" label={t('config.check.failed')} />
  ) : ed.checking ? (
    <Lamp state="cooling" label={t('config.check.checking')} />
  ) : problems.length > 0 ? (
    <Lamp state="invalid" label={t('config.check.problems', { count: problems.length })} />
  ) : ed.dirty ? (
    <Lamp state="ok" label={t('config.check.valid')} />
  ) : (
    <Lamp state="ok" label={t('config.check.noChanges')} />
  );

  const statusText = busy
    ? t('config.status.saving')
    : stale && ed.dirty
      ? t('config.status.offline')
      : ed.dirty
        ? t('config.status.dirty')
        : saved
          ? t('config.status.saved')
          : t('config.status.clean');

  const changeCount = ed.changes?.length ?? 0;

  return (
    <div className="cfg" data-testid="config-screen">
      <p className="cfg-intro">{t('config.intro')}</p>

      {ed.source && ed.dirty && <ProposalNotice ref={noticeRef} source={ed.source} />}

      {ed.file && !ed.file.valid && (
        <Banner tone="warn" title={t('config.banner.fileInvalid.title')}>
          {t('config.banner.fileInvalid.body')}
          <Problems items={diskProblems} onGoto={() => undefined} />
        </Banner>
      )}
      {ed.hasLiterals && (
        <Banner tone="warn" title={t('config.banner.literals.title')}>
          {t('config.banner.literals.body')}
        </Banner>
      )}
      {ed.serverMoved && ed.status !== 'conflict' && (
        <Banner tone="info" title={t('config.banner.moved.title')}>
          {t('config.banner.moved.body')}
        </Banner>
      )}
      {switchBlocked && <Banner tone="warn" title={t('config.switch.syntax')} />}
      {ed.status === 'conflict' && !conflictOpen && (
        <Banner tone="warn" title={t('config.conflict.pending')}>
          <Button variant="secondary" onClick={() => setDismissed(null)}>
            {t('config.conflict.review')}
          </Button>
        </Banner>
      )}
      {ed.status === 'error' && ed.unknownOutcome && (
        <Banner tone="warn" title={t('config.banner.unknownOutcome.title')}>
          {t('config.banner.unknownOutcome.body')}{' '}
          <Button variant="secondary" onClick={ed.reload}>
            {t('config.banner.unknownOutcome.reload')}
          </Button>
        </Banner>
      )}
      {ed.status === 'error' && !ed.unknownOutcome && err?.type === 'config_has_unknown_keys' && (
        <Banner tone="warn" title={t('config.banner.unknownKeys.title')}>
          {t('config.banner.unknownKeys.body')}
        </Banner>
      )}
      {ed.status === 'error' && !ed.unknownOutcome && err?.type === 'config_locked' && (
        <Banner tone="info" title={t('config.banner.locked.title')}>
          {t('config.banner.locked.body')}
        </Banner>
      )}
      {ed.status === 'error' && !ed.unknownOutcome && ed.refused.length > 0 && (
        <Banner tone="warn" title={t('config.banner.refused.title')}>
          {t('config.banner.refused.body')}
        </Banner>
      )}
      {ed.status === 'error' &&
        !ed.unknownOutcome &&
        ed.refused.length === 0 &&
        err &&
        err.type !== 'config_has_unknown_keys' &&
        err.type !== 'config_locked' && (
          <Banner tone="warn" title={t('config.banner.error.title')}>
            {[err.type, err.message].join(': ')}
          </Banner>
        )}

      <div
        className="cfg-bar"
        role="group"
        aria-label={t('config.group')}
        data-dirty={ed.dirty ? 'true' : 'false'}
      >
        <div className="cfg-modes" role="group" aria-label={t('config.mode.label')}>
          {(['toml', 'json'] as const).map((m) => (
            <button
              type="button"
              key={m}
              className="cfg-mode"
              aria-pressed={ed.mode === m}
              disabled={busy || locked}
              onClick={() => chooseMode(m)}
            >
              {m === 'toml' ? t('config.mode.toml') : t('config.mode.json')}
            </button>
          ))}
        </div>
        <p className="cfg-bar__status" role="status" aria-live="polite">
          {(ed.dirty || saved) && <DraftMark unsaved={ed.dirty} />}
          <span>{statusText}</span>
        </p>
        <div className="cfg-bar__actions">
          <Button variant="quiet" disabled={!ed.dirty || busy} onClick={ed.revert}>
            {t('config.discard')}
          </Button>
          <Button
            variant="primary"
            busy={busy}
            disabled={!ed.canSave || stale}
            onClick={() => setConfirming(true)}
          >
            {t('config.save')}
          </Button>
        </div>
      </div>

      {ed.losesComments ? (
        <Banner tone="warn" title={t('config.format.jsonTitle')}>
          {t('config.format.jsonBody')}
        </Banner>
      ) : ed.source?.dropsComments ? null : (
        <p className="cfg-format-note">
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
            <path d="M2.5 7.5l3 3 6-6.5" fill="none" stroke="currentColor" strokeWidth="1.75" />
          </svg>
          {t('config.format.tomlNote')}
        </p>
      )}

      <div className="cfg-work">
        <section className="cfg-editor" aria-busy={ed.checking ? 'true' : undefined}>
          <Editor
            ref={editor}
            value={ed.text}
            mode={ed.mode}
            label={t('config.editor.label')}
            description={t('config.editor.hint')}
            readOnly={locked || busy}
            marks={ed.problemLines}
            onChange={ed.setText}
          />
          <p className="cfg-hint" id="cfg-hint">
            {t('config.editor.hint')}
          </p>
        </section>

        <aside className="cfg-side" aria-label={t('config.diff.title')}>
          <p className="cfg-verdict" role="status" aria-live="polite">
            {verdictLamp}
          </p>
          {problems.length > 0 && (
            <section className="cfg-block">
              <h2 className="cfg-block__title">{t('config.problems.title')}</h2>
              <Problems items={problems} onGoto={(l) => editor.current?.goToLine(l)} />
            </section>
          )}
          {warnings.length > 0 && (
            <section className="cfg-block">
              <h2 className="cfg-block__title">{t('config.warnings.title')}</h2>
              <Problems items={warnings} onGoto={(l) => editor.current?.goToLine(l)} />
            </section>
          )}
          {ed.changes && changeCount > 0 && (
            <section className="cfg-block">
              <h2 className="cfg-block__title">
                {t('config.diff.title')}
                <span className="cfg-block__count fr-mono">{changeCount}</span>
              </h2>
              <DiffView changes={ed.changes} />
            </section>
          )}
        </aside>
      </div>

      <Dialog
        open={confirming}
        title={t('config.confirm.title')}
        closeLabel={t('config.confirm.close')}
        onClose={() => !busy && setConfirming(false)}
      >
        <div className="cfg-dialog">
          <p className="cfg-dialog__note">{t('config.confirm.body')}</p>
          {ed.losesComments && (
            <Banner tone="warn" title={t('config.format.jsonTitle')}>
              {t('config.format.jsonBody')}
            </Banner>
          )}
          {changeCount === 0 ? (
            <p className="cfg-dialog__note">{t('config.confirm.textOnly')}</p>
          ) : (
            <div className="cfg-dialog__diff">
              <DiffView changes={ed.changes ?? []} />
            </div>
          )}
          <div className="cfg-dialog__actions">
            <Button variant="quiet" disabled={busy} onClick={() => setConfirming(false)}>
              {t('config.confirm.cancel')}
            </Button>
            <Button variant="primary" busy={busy} onClick={() => void save()}>
              {t('config.save')}
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={toTomlAsk}
        title={t('config.switch.title')}
        closeLabel={t('config.switch.close')}
        onClose={() => setToTomlAsk(false)}
      >
        <div className="cfg-dialog">
          <p className="cfg-dialog__note">{t('config.switch.body')}</p>
          <div className="cfg-dialog__actions">
            <Button variant="primary" onClick={() => setToTomlAsk(false)}>
              {t('config.switch.stay')}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                ed.setMode('toml');
                setSwitchBlocked(false);
                setToTomlAsk(false);
              }}
            >
              {t('config.switch.go')}
            </Button>
          </div>
        </div>
      </Dialog>

      <PreconditionConflict
        open={conflictOpen}
        mine={ed.conflict?.mine ?? ''}
        theirs={ed.conflict?.theirs ?? ''}
        render={(v) => (
          <ConflictText
            side={v === ed.conflict?.theirs && v !== ed.conflict?.mine ? 'theirs' : 'mine'}
            theirs={ed.conflict?.theirs ?? ''}
            mine={ed.conflict?.mine ?? ''}
          />
        )}
        busy={ed.resolving}
        keepLabel={t('config.conflict.keepMine')}
        takeLabel={t('config.conflict.takeTheirs')}
        keepVariant="primary"
        note={
          ed.conflict?.mode === 'json'
            ? t('config.conflict.json')
            : ed.conflict?.canMerge
              ? t('config.conflict.merge')
              : t('config.conflict.mergeNo')
        }
        onKeepMine={() => void ed.resolveKeepMine()}
        onTakeTheirs={ed.resolveTakeTheirs}
        onClose={() => setDismissed(ed.conflict?.theirs ?? null)}
      />

      <Dialog
        open={blocker.state === 'blocked'}
        title={t('config.leave.title')}
        closeLabel={t('config.leave.close')}
        onClose={() => blocker.reset?.()}
      >
        <div className="cfg-dialog">
          <p className="cfg-dialog__note">{t('config.leave.body')}</p>
          <div className="cfg-dialog__actions">
            <Button variant="primary" onClick={() => blocker.reset?.()}>
              {t('config.leave.stay')}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                ed.revert();
                blocker.proceed?.();
              }}
            >
              {t('config.leave.go')}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
