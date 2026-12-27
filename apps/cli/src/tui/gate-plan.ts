// SPDX-License-Identifier: Apache-2.0
//
// What the approval gate shows, as rows: the engine's summary of an action cut to the room the screen has.
//
// The gate must never be taller than the screen (Ink redraws a region that does not fit into scrollback again and
// again), and the title, the tool and the keys must never be pushed off it by what the model asked for. So the body
// is a list of ready-wrapped rows, and the plan decides which rows are shown:
//
//  - always: the summary (3 rows), the warnings, the reason (2 rows), a couple of paths
//  - the command and the diff share what is left; a part that does not fit shows its head and its tail with a marker
//    in between ("N lines hidden"), and the gate says that it is incomplete (and so cannot be remembered)
//  - `all` is every row, for the pager (`v`)
import type { Display } from '@frapto/agent-core';
import type { Translator } from '../messages/index.ts';
import type { PendingApproval } from './reducer.ts';
import { isExternalTool } from './mcp-view.ts';
import { scrub, scrubLine } from './safe.ts';
import type { Role, Theme } from './theme.ts';
import type { TrustOffer } from './trust-offers.ts';
import { wrapProse, wrapRows } from './width.ts';

export interface GateLine {
  text: string;
  role: Role;
}

export interface GatePlan {
  /** The rows the gate shows (at most the budget, a little over only when the pinned rows alone are more). */
  inline: GateLine[];
  /** Every row, for the pager. */
  all: GateLine[];
  /** `inline` leaves something out. */
  truncated: boolean;
  /** Rows left out. */
  hidden: number;
}

export const MAX_PATHS = 6;
/** The pager never holds more rows than this; the rest is counted in a last row. */
export const MAX_ALL_ROWS = 2000;
const SUMMARY_ROWS = 3;
const REASON_ROWS = 2;
const PATH_ROWS = 2;

const blank = (): GateLine => ({ text: '', role: 'body' });
const gap = (n: number): string => ' '.repeat(n);

/** Head and tail of `lines` in `budget` rows with a marker row between (head only when there is no room for both). */
function clip(lines: GateLine[], budget: number, marker: (n: number) => GateLine): GateLine[] {
  if (lines.length <= budget) return lines;
  const b = Math.max(1, budget);
  if (b === 1) return [marker(lines.length)];
  const tail = b >= 6 ? 2 : 0;
  const head = b - 1 - tail;
  const hidden = lines.length - head - tail;
  return [
    ...lines.slice(0, head),
    marker(hidden),
    ...(tail > 0 ? lines.slice(lines.length - tail) : []),
  ];
}

function diffRole(line: string, inHeader: boolean): Role {
  if (inHeader) return 'quiet';
  return line.startsWith('+') ? 'kept' : line.startsWith('-') ? 'struck' : 'quiet';
}

export function planGate(o: {
  approval: PendingApproval;
  theme: Theme;
  t: Translator;
  /** Cells per row. */
  width: number;
  /** Rows the body may take. */
  budget: number;
}): GatePlan {
  const { approval, theme, t } = o;
  const w = Math.max(10, o.width);
  const a = approval.summary;
  const rowsOf = (text: string, role: Role, hard = false): GateLine[] =>
    (hard ? wrapRows(text, w).map((r) => r.text) : wrapProse(text, w)).map((x) => ({
      text: x,
      role,
    }));

  const summary = rowsOf(scrub(a.summary), 'body');
  const command = a.command !== undefined ? rowsOf(scrub(a.command), 'strong', true) : [];
  // a path the summary already names is not listed a second time (the summary is the engine's own text too)
  const named = a.paths.filter((p) => !a.summary.includes(p));
  const pathRows: GateLine[] = [];
  for (const p of named.slice(0, MAX_PATHS)) pathRows.push(...rowsOf(scrub(p), 'quiet', true));
  if (named.length > MAX_PATHS) pathRows.push({ text: theme.glyph('ellipsis'), role: 'quiet' });
  const diff: GateLine[] = [];
  if (a.diff !== undefined && a.diff !== '') {
    let header = true;
    const src = scrub(a.diff).split('\n');
    let done = 0;
    for (const l of src) {
      if (diff.length >= MAX_ALL_ROWS) break;
      if (l.startsWith('@@')) header = false;
      const role = diffRole(l, header && (l.startsWith('---') || l.startsWith('+++')));
      for (const r of wrapRows(l === '' ? gap(1) : l, w)) diff.push({ text: r.text, role });
      done++;
    }
    if (done < src.length) {
      diff.push({ text: t('tui.approval.more', { count: src.length - done }), role: 'quiet' });
    }
  }
  const warn = (text: string): GateLine[] => rowsOf(theme.glyph('warn') + gap(1) + text, 'gate');
  const warnings: GateLine[] = [
    ...(isExternalTool(approval.tool) ? warn(t('tui.approval.external')) : []),
    ...(approval.hazards > 0 ? warn(t('tui.approval.hazards', { count: approval.hazards })) : []),
    ...(approval.nonAscii > 0
      ? warn(t('tui.approval.non_ascii', { count: approval.nonAscii }))
      : []),
    ...(a.previewIncomplete === true ? warn(t('tui.approval.incomplete')) : []),
  ];
  const reason = rowsOf(scrub(approval.reason), 'quiet');

  const all: GateLine[] = [
    ...summary,
    ...(command.length > 0 ? [blank(), ...command] : []),
    ...pathRows,
    ...(diff.length > 0 ? [blank(), ...diff] : []),
    ...warnings,
    ...reason,
  ];
  if (all.length <= o.budget) return { inline: all, all, truncated: false, hidden: 0 };

  // ---- it does not fit: pin the small things, share the rest between the command and the diff
  const marker = (n: number): GateLine => ({
    text: t('tui.approval.hidden_lines', { count: n }),
    role: 'gate',
  });
  const note = rowsOf(t('tui.approval.truncated'), 'gate');
  const top = summary.slice(0, SUMMARY_ROWS);
  const paths = pathRows.slice(0, PATH_ROWS);
  const bottom = [...warnings, ...reason.slice(0, REASON_ROWS), ...note];
  const seps = (command.length > 0 ? 1 : 0) + (diff.length > 0 ? 1 : 0);
  const remaining = Math.max(3, o.budget - top.length - paths.length - bottom.length - seps);
  let cmdBudget = 0;
  let diffBudget = 0;
  if (command.length > 0 && diff.length > 0) {
    cmdBudget = Math.min(command.length, Math.max(3, Math.floor(remaining / 2)));
    diffBudget = Math.max(2, remaining - cmdBudget);
  } else if (command.length > 0) cmdBudget = remaining;
  else diffBudget = remaining;

  const cmdShown = clip(command, cmdBudget, marker);
  const diffShown = clip(diff, diffBudget, marker);
  const inline: GateLine[] = [
    ...top,
    ...(cmdShown.length > 0 ? [blank(), ...cmdShown] : []),
    ...paths,
    ...(diffShown.length > 0 ? [blank(), ...diffShown] : []),
    ...bottom,
  ];
  return {
    inline,
    all,
    truncated: true,
    hidden: Math.max(0, all.length - (inline.length - note.length)),
  };
}

/** The tool name as the title shows it. */
export const titleTool = (approval: PendingApproval): string => scrubLine(approval.tool);

/**
 * The `/trust` question as rows: for each thing the project asks to be trusted with, what it is and what it says
 * (through the display, then scrubbed; the offers hold escaped, redacted text already). A text that does not fit
 * the room is cut like the gate's, and then `y` is only offered after the person has read to the end in the pager.
 */
export function planTrust(o: {
  offers: readonly TrustOffer[];
  display: Display;
  theme: Theme;
  t: Translator;
  width: number;
  budget: number;
}): GatePlan {
  const { t, display } = o;
  const w = Math.max(10, o.width);
  const out: GateLine[] = [];
  const prose = (text: string, role: Role): void => {
    for (const x of wrapProse(scrub(display.render(text)), w)) out.push({ text: x, role });
  };
  const hard = (text: string, role: Role): void => {
    for (const l of scrub(display.render(text)).split('\n')) {
      for (const r of wrapRows(l === '' ? gap(1) : l, w)) out.push({ text: r.text, role });
    }
  };
  let first = true;
  for (const offer of o.offers) {
    if (!first) out.push(blank());
    first = false;
    if (offer.kind === 'project') {
      prose(t('tui.trust.project'), 'strong');
      out.push(blank());
      hard(offer.summary, 'body');
    } else {
      prose(t('tui.trust.instructions'), 'strong');
      for (const f of offer.files) {
        out.push(blank());
        prose(
          t(f.truncated ? 'tui.trust.file_cut' : 'tui.trust.file', {
            label: scrubLine(f.label),
            bytes: f.bytes,
          }),
          'strong',
        );
        if (f.hidden > 0) {
          prose(
            o.theme.glyph('warn') + gap(1) + t('tui.trust.hidden', { count: f.hidden }),
            'gate',
          );
        }
        hard(f.preview, 'body');
      }
    }
    out.push(blank());
    prose(t('tui.trust.digest', { digest: scrubLine(offer.sha256.slice(0, 16)) }), 'quiet');
  }
  if (out.length <= o.budget) return { inline: out, all: out, truncated: false, hidden: 0 };
  const marker = (n: number): GateLine => ({
    text: t('tui.approval.hidden_lines', { count: n }),
    role: 'gate',
  });
  const inline = clip(out, o.budget, marker);
  return { inline, all: out, truncated: true, hidden: out.length - inline.length + 1 };
}
