// SPDX-License-Identifier: Apache-2.0
//
// /undo for the interactive mode (Task 15) and for tests: asks the checkpointer, tells the truth about what came
// of it, and records an undone turn in the session log (and drops it from what the model sees) only when the turn is
// fully undone: no shell command ran in it and no outside file was left changed.
//
//  - "undone" is said only when the report is `fullyUndone` (nothing that a shell command did, nothing left outside
//    the project); any conflict, left file or shell command makes it "partial", and the report says why
//  - `confirm` and `restoreOutside` are what the caller passes: they are never defaulted to "yes" here (a person
//    must say yes to a .env or an outside file)
//  - every line passes the display: a file name is attacker-influenced text
import type { UndoOptions, UndoReport } from '@frapto/agent-core';
import type { Runtime } from './compose.ts';
import { createTranslator, type MessageKey, type Translator } from './messages/index.ts';

export type UndoKind = 'undone' | 'partial' | 'nothing' | 'turn_in_progress' | 'disabled';

export interface UndoOutcome {
  kind: UndoKind;
  /** Ready to print: redacted and terminal-safe. */
  lines: string[];
  report?: UndoReport;
}

export async function runUndo(
  rt: Runtime,
  opts: Pick<UndoOptions, 'force' | 'confirm' | 'restoreOutside'>,
  t: Translator = createTranslator('en'),
): Promise<UndoOutcome> {
  const show = rt.display.render;
  const r = await rt.checkpointer.undoLastTurn({
    ...(opts.force !== undefined ? { force: opts.force } : {}),
    ...(opts.confirm !== undefined ? { confirm: opts.confirm } : {}),
    ...(opts.restoreOutside !== undefined ? { restoreOutside: opts.restoreOutside } : {}),
  });
  switch (r.status) {
    case 'disabled':
      return { kind: 'disabled', lines: [show(t('undo.disabled'))] };
    case 'nothing':
      return { kind: 'nothing', lines: [show(t('undo.nothing'))] };
    case 'turn_in_progress':
      return {
        kind: 'turn_in_progress',
        lines: [show(t('undo.turn_in_progress', { turn: r.turn }))],
      };
    case 'report':
      break;
  }

  const lines: string[] = [t(r.fullyUndone ? 'undo.done' : 'undo.partial', { turn: r.turn })];
  for (const p of r.restored) lines.push(t('undo.restored', { path: p }));
  for (const p of r.removed) lines.push(t('undo.removed', { path: p }));
  for (const p of r.unchanged) lines.push(t('undo.unchanged', { path: p }));
  for (const c of r.conflicts) {
    lines.push(
      t('undo.conflict', { path: c.path, reason: t(`undo.reason.${c.reason}` as MessageKey) }),
    );
  }
  for (const o of r.outside) {
    lines.push(
      t('undo.outside', { path: o.path, status: t(`undo.outside_${o.status}` as MessageKey) }),
    );
  }
  if (r.shellRan) lines.push(t('undo.shell_ran'));

  if (r.complete && rt.session !== undefined) {
    if (!r.fullyUndone) {
      // A shell command ran, or a file outside the project was left: the turn's effects are still there. It is not
      // recorded as undone and stays in what the model sees, so that it still knows what it did (a resume shows the
      // same, because nothing was written). The files that could be restored were.
      lines.push(t('undo.history_effects', { turn: r.turn }));
    } else {
      let recorded = false;
      try {
        rt.session.append({ type: 'undo', turn: r.turn, ts: new Date().toISOString() });
        recorded = true;
      } catch (e) {
        lines.push(
          t('error.session', {
            message: e instanceof Error ? e.message : 'the log could not be written',
          }),
        );
      }
      // The history the model sees is rebuilt from the log, not cut by position: after a compaction a position
      // means nothing, and the log is what a resume will show. A failed reload leaves the history as it was and says so.
      if (recorded) {
        const reloaded = await rt.reloadHistory();
        if (!reloaded.ok) lines.push(t('undo.history_kept', { turn: r.turn }));
        else lines.push(...reloaded.warnings);
      }
    }
  }
  return { kind: r.fullyUndone ? 'undone' : 'partial', lines: lines.map(show), report: r };
}
