// SPDX-License-Identifier: Apache-2.0
import { useId, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ApprovalRequest } from '@frapto/app-server-client';
import { explainAction, sanitizeShown } from '../../coding/explain';
import { MAX_ACTION_COMMAND_CHARS } from '@frapto/app-server-protocol';
import type { ToolView } from '../../coding/reducer';
import { riskKey, riskNoteKey, RISK_LABEL_KEY, type RiskLevel } from '../../coding/risk';
import { Cord } from '../../ui/Cord';
import { Patch, type PatchLabels } from '../../ui/Patch';
import { Risk } from '../../ui/Risk';
import { Slip } from '../../ui/Slip';
import {
  clipOutput,
  DIFF_FIRST_LINES,
  diffLinesOf,
  outputLinesOf,
  requestOf,
  slipOf,
  toolCord,
} from './ledgerModel';
import './ledger.css';

/** What the screen that answers a waiting approval (the slip with its two buttons, Task 16) is given to draw. */
export interface PendingSlipParts {
  tool: ToolView;
  /** The request as the approval controller holds it, when the caller has it. */
  request: ApprovalRequest | undefined;
  risk: RiskLevel;
  /** "Risk: Low", already in the person's language. */
  riskLabel: string;
  /** The tool in the interface's own words ("Change part of a file"). */
  name: string;
  /** The explanation, the target, the command, the model's own words and the diff: what is being allowed. */
  body: ReactNode;
}

function Output(p: { preview: string; failed: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { lines, hidden } = useMemo(() => outputLinesOf(p.preview), [p.preview]);
  const clip = clipOutput(lines, open);
  const foldable = clip.more > 0 || open;
  const id = useId();
  return (
    <div className="fd-work__result" data-failed={p.failed ? 'true' : undefined}>
      <p className="fd-work__k">
        {t(p.failed ? 'coding.work.result_failed' : 'coding.work.result')}
      </p>
      {lines.length === 0 ? (
        <p className="fd-work__plain">{t('coding.work.result_none')}</p>
      ) : (
        <div className="fd-work__out" id={id} data-open={open ? 'true' : undefined}>
          {clip.lines.map((l, i) => (
            <code key={i} className="fd-work__out-line fr-mono">
              {l === '' ? ' ' : l}
            </code>
          ))}
        </div>
      )}
      {hidden > 0 && <p className="fd-work__warn">{t('coding.warn.hidden')}</p>}
      {foldable && (
        <button
          type="button"
          className="fd-work__fold"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? t('coding.work.result_less') : t('coding.work.result_more', { n: clip.more })}
        </button>
      )}
    </div>
  );
}

function Diff(p: { diff: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const view = useMemo(() => diffLinesOf(p.diff), [p.diff]);
  const id = useId();
  if (view.lines.length === 0) return null;
  const shown = open ? view.lines : view.lines.slice(0, DIFF_FIRST_LINES);
  let added = 0;
  let removed = 0;
  for (const l of view.lines) {
    if (l.kind === 'add') added++;
    else if (l.kind === 'del') removed++;
  }
  const labels: PatchLabels = {
    region: t('coding.work.diff_region'),
    add: t('coding.patch.add'),
    del: t('coding.patch.del'),
    ctx: t('coding.patch.ctx'),
    meta: t('coding.patch.meta'),
    added: (n) => (n === 1 ? t('coding.patch.added_one') : t('coding.patch.added_many', { n })),
    removed: (n) =>
      n === 1 ? t('coding.patch.removed_one') : t('coding.patch.removed_many', { n }),
  };
  return (
    <div className="fd-work__diff" id={id}>
      <Patch lines={shown} labels={labels} totals={{ added, removed }} />
      {view.total > DIFF_FIRST_LINES && (
        <button
          type="button"
          className="fd-work__fold"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? t('coding.work.diff_less') : t('coding.work.diff_more', { n: view.total })}
        </button>
      )}
      {view.total > view.lines.length && <p className="fd-work__warn">{t('coding.warn.cut')}</p>}
    </div>
  );
}

/**
 * One action the model proposed, as one entry of the ledger: the line in the margin says how far it got, and the body says
 * what it is, in this order: the tool in the interface's own words, the FIXED sentence of what it does, the target and the
 * command as text, the model's own description in a box of its own (the only ink that is the model's), the fixed warnings, the
 * proposed change as bands, and after it the result.
 *
 * An action that somebody was asked about sits on a slip whose top edge shows where it stands (waiting, allowed, turned back,
 * withdrawn). While it waits, the slip is not drawn here: `pendingSlip` (the approval screen) draws it, with the parts it needs.
 * With no such function the entry only says it is waiting and has no button: nothing here can allow anything.
 * Every piece of text of the peer is cleaned and capped first (hidden characters become visible codes) and is drawn as a text node.
 */
export function ToolEntry(p: {
  tool: ToolView;
  /** 1-based place among the actions of the turn. */
  index: number;
  /** The turn it belongs to has not ended. */
  turnRunning: boolean;
  /** The live request of a waiting approval (the settled entries read the tool as the reducer kept it). */
  request?: ApprovalRequest | undefined;
  pendingSlip?: ((parts: PendingSlipParts) => ReactNode) | undefined;
  /** The word for the state of a settled slip, when the screen knows more than the reducer (time ran out, outcome unknown). */
  slipWord?: ((tool: ToolView) => string | undefined) | undefined;
}) {
  const { t } = useTranslation();
  const labelId = useId();
  const tool = p.tool;
  const req = p.request ?? requestOf(tool);
  const x = useMemo(() => explainAction(req), [req]);
  const cord = toolCord(tool, p.turnRunning);
  const slip = slipOf(tool);
  const name = t(x.tool.nameKey);
  const riskLabel = `${t(RISK_LABEL_KEY)}: ${t(riskKey(x.risk))}`;
  const pending = tool.approval === 'pending';
  // The command is shown whole (up to the protocol's cap), cleaned: the person is asked to allow exactly this text.
  const command = useMemo(() => {
    const c: unknown =
      req.summary !== undefined ? (req.summary as { command?: unknown }).command : undefined;
    return typeof c === 'string' ? sanitizeShown(c, MAX_ACTION_COMMAND_CHARS) : undefined;
  }, [req]);
  const warnings = x.warnings.filter(
    (k) =>
      k !== 'coding.warn.cut' ||
      x.paths.more > 0 ||
      x.modelSummary.cut ||
      x.paths.items.some((i) => i.cut) ||
      (command?.cut ?? false),
  );

  const body = (
    <>
      <p className="fd-work__explain">{t(x.tool.key)}</p>
      {x.risk === 'high' && <p className="fd-work__plain">{t(riskNoteKey('high'))}</p>}
      {x.paths.items.length > 0 && (
        <div className="fd-work__field">
          <p className="fd-work__k">{t('coding.work.target')}</p>
          <ul className="fd-work__paths">
            {x.paths.items.map((s, i) => (
              <li key={i}>
                <code className="fd-work__path fr-mono">{s.text}</code>
              </li>
            ))}
          </ul>
          {x.paths.more > 0 && (
            <p className="fd-work__plain">{t('coding.work.target_more', { n: x.paths.more })}</p>
          )}
        </div>
      )}
      {command !== undefined && (
        <div className="fd-work__field">
          <p className="fd-work__k">{t('coding.work.command')}</p>
          <code
            className="fd-work__cmd fr-mono"
            role="group"
            aria-label={t('coding.work.command')}
            tabIndex={0}
          >
            {command.text}
          </code>
        </div>
      )}
      {x.modelSummary.text !== '' && (
        <div className="fd-work__model">
          <p className="fd-work__model-k">{t('coding.approval.model_says')}</p>
          <p className="fd-work__model-t">{x.modelSummary.text}</p>
        </div>
      )}
      {warnings.length > 0 && (
        <ul className="fd-work__warns">
          {warnings.map((k) => (
            <li key={k} className="fd-work__warn">
              {t(k)}
            </li>
          ))}
        </ul>
      )}
      {tool.summary.diff !== undefined && tool.summary.diff !== '' && (
        <Diff diff={tool.summary.diff} />
      )}
    </>
  );

  let ticket: ReactNode;
  if (pending && p.pendingSlip) {
    ticket = p.pendingSlip({
      tool,
      request: p.request,
      risk: x.risk,
      riskLabel,
      name,
      body,
    });
  } else if (slip !== undefined && !pending) {
    ticket = (
      <Slip
        state={slip.state}
        risk={x.risk}
        riskLabel={riskLabel}
        tool={name}
        stateLabel={p.slipWord?.(tool) ?? t(slip.key)}
        labels={{ reject: t('coding.approval.reject'), approve: t('coding.approval.allow') }}
        onReject={noop}
        onApprove={noop}
        autoFocus={false}
      >
        {body}
      </Slip>
    );
  } else {
    ticket = (
      <div className="fd-work__ticket">
        <div className="fd-work__head">
          <p className="fd-work__name">{name}</p>
          <Risk level={x.risk} label={riskLabel} />
        </div>
        <div className="fd-work__body">{body}</div>
        {pending && <p className="fd-work__wait">{t('coding.work.waiting_plain')}</p>}
      </div>
    );
  }

  return (
    <article
      className="fd-work"
      data-state={cord.state}
      data-tool-state={tool.phase}
      aria-labelledby={labelId}
    >
      <div className="fd-work__margin">
        <span className="fd-work__label" id={labelId}>
          {t('coding.work.title', { n: p.index })}
        </span>
        <Cord state={cord.state} label={t(cord.key)} />
      </div>
      <div className="fd-work__col">
        {ticket}
        {tool.phase === 'completed' && (
          <Output preview={tool.preview ?? ''} failed={tool.isError === true} />
        )}
        {tool.phase === 'unknown' && (
          <p className="fd-work__plain">{t('coding.work.result_unknown')}</p>
        )}
      </div>
    </article>
  );
}

function noop(): void {
  // A settled slip has no buttons; this is never called.
}
