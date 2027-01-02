// SPDX-License-Identifier: Apache-2.0
//
// The answer of `session.undo` as something the screen can say plainly (plan D15), and the requests that follow it.
// Pure. Paths are the server's text and are kept as they are (capped, never parsed); every reason, flag and status is
// a word of a closed list; `fullyUndone` is said as it is: a "done" is never made up for a partial undo.
//
//  - a path that needs a go-ahead is confirmed ONE AT A TIME: there is no request that names all of them at once, and
//    a request can only name a path the server listed in this very report AND that lies inside the folder the person
//    chose (the host refuses any other);
//  - there is NO request with `force` and NO request with `restoreOutsidePaths`: the host (appserver_guard.rs) refuses
//    both, so this model cannot build them. A file changed after the agent wrote it is left as it is, and a file outside
//    the work folder is never touched by Undo (the screen says both in plain words);
//  - a shell command that ran is always said (its effects are not undone), and a cut list is always said.
import { MAX_UNDO_PATHS, MAX_UNDO_PATH_CHARS } from '@frapto/app-server-protocol';
import type { MethodParams, MethodResult } from '@frapto/app-server-protocol';
import { AppServerClientError } from '@frapto/app-server-client';
import { isOutcomeUnknown } from './errors';
import { HIDDEN_CHAR } from './hidden';
import { placeOf } from './diffLines';

export type UndoReport = MethodResult<'session.undo'>;
export type UndoRequest = Omit<MethodParams<'session.undo'>, 'sessionId'>;

export type ConflictReason =
  | 'modified_after'
  | 'missing'
  | 'unsafe_path'
  | 'needs_confirmation'
  | 'backup_unusable'
  | 'io_error';
export type OutsideStatus = 'restored' | 'removed' | 'unchanged' | 'left';
export type PathFlag = string;

/** What the screen says first. */
export type UndoHeadline =
  | 'undone'
  | 'partly_undone'
  /** The server answered with a report, but restored and removed nothing and did not say it was all undone. */
  | 'nothing_restored'
  | 'nothing_to_undo'
  | 'turn_running'
  | 'disabled'
  | 'unreadable';

export interface UndoModel {
  headline: UndoHeadline;
  /** The turn the server undid, when it said. */
  turn: number | undefined;
  restored: readonly string[];
  removed: readonly string[];
  conflicts: readonly { path: string; reason: ConflictReason }[];
  outside: readonly { path: string; status: OutsideStatus; copyKept: boolean }[];
  /** `confirmable`: the path may be named in a confirmation (inside the chosen folder, no hidden character). */
  needsConfirmation: readonly { path: string; flags: readonly PathFlag[]; confirmable: boolean }[];
  /** A command ran in the turn: whatever it did is not undone. */
  shellRan: boolean;
  /** The lists above are not all of it. */
  truncated: boolean;
  /** As the server said it. `false` is never shown as done. */
  fullyUndone: boolean;
}

const REASONS: ReadonlySet<string> = new Set([
  'modified_after',
  'missing',
  'unsafe_path',
  'needs_confirmation',
  'backup_unusable',
  'io_error',
]);
const OUTSIDE: ReadonlySet<string> = new Set(['restored', 'removed', 'unchanged', 'left']);
const FLAG_PATTERN = /^[a-z0-9_]{1,64}$/;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function paths(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const p of v.slice(0, MAX_UNDO_PATHS)) {
    if (typeof p === 'string') out.push(cutPath(p));
  }
  return out;
}
function rows(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.slice(0, MAX_UNDO_PATHS).filter(isObj) : [];
}
/** A path cut at the cap, never between the two halves of a surrogate pair. */
function cutPath(p: string): string {
  if (p.length <= MAX_UNDO_PATH_CHARS) return p;
  const last = p.charCodeAt(MAX_UNDO_PATH_CHARS - 1);
  return p.slice(
    0,
    last >= 0xd800 && last <= 0xdbff ? MAX_UNDO_PATH_CHARS - 1 : MAX_UNDO_PATH_CHARS,
  );
}
const pathOf = (v: unknown): string => (typeof v === 'string' ? cutPath(v) : '');

const EMPTY: Omit<UndoModel, 'headline'> = {
  turn: undefined,
  restored: [],
  removed: [],
  conflicts: [],
  outside: [],
  needsConfirmation: [],
  shellRan: false,
  truncated: false,
  fullyUndone: false,
};

/** The report as the screen's model. Anything that is not a report of the protocol is `unreadable`, never "done". */
export function undoModelOf(r: unknown, workspace?: string): UndoModel {
  if (!isObj(r)) return { ...EMPTY, headline: 'unreadable' };
  const status = r['status'];
  if (status === 'nothing') return { ...EMPTY, headline: 'nothing_to_undo' };
  if (status === 'turn_in_progress') return { ...EMPTY, headline: 'turn_running' };
  if (status === 'disabled') return { ...EMPTY, headline: 'disabled' };
  if (status !== 'report') return { ...EMPTY, headline: 'unreadable' };

  const conflicts = rows(r['conflicts']).flatMap((c) =>
    typeof c['reason'] === 'string' && REASONS.has(c['reason'])
      ? [{ path: pathOf(c['path']), reason: c['reason'] as ConflictReason }]
      : [],
  );
  const outside = rows(r['outside']).flatMap((o) =>
    typeof o['status'] === 'string' && OUTSIDE.has(o['status'])
      ? [
          {
            path: pathOf(o['path']),
            status: o['status'] as OutsideStatus,
            copyKept: o['copyKept'] === true,
          },
        ]
      : [],
  );
  const needsConfirmation = rows(r['needsConfirmation'])
    .map((n) => ({
      path: pathOf(n['path']),
      flags: (Array.isArray(n['flags']) ? n['flags'] : [])
        .slice(0, 6)
        .filter((f): f is string => typeof f === 'string' && FLAG_PATTERN.test(f)),
      confirmable: false,
    }))
    .map((n) => ({ ...n, confirmable: canConfirmPath(n.path, workspace) }));
  const fullyUndone = r['fullyUndone'] === true;
  const turn =
    typeof r['turn'] === 'number' && Number.isSafeInteger(r['turn']) && r['turn'] >= 1
      ? r['turn']
      : undefined;
  const did = paths(r['restored']).length + paths(r['removed']).length;
  return {
    headline: fullyUndone ? 'undone' : did > 0 ? 'partly_undone' : 'nothing_restored',
    turn,
    restored: paths(r['restored']),
    removed: paths(r['removed']),
    conflicts,
    outside,
    needsConfirmation,
    shellRan: r['shellRan'] === true,
    truncated: r['truncated'] === true,
    fullyUndone,
  };
}

/**
 * The fixed sentences (keys) the screen must show with the report, besides the lists. A shell run and a cut list are
 * always among them when true; `partial` is present whenever the server did not say `fullyUndone`.
 */
export function undoNotes(m: UndoModel): readonly ('shell_ran' | 'truncated' | 'partial')[] {
  const notes: ('shell_ran' | 'truncated' | 'partial')[] = [];
  if (m.headline === 'partly_undone' || m.headline === 'nothing_restored') notes.push('partial');
  if (m.shellRan) notes.push('shell_ran');
  if (m.truncated) notes.push('truncated');
  return notes;
}

/** The request of the first press: it names nothing, so the server restores what needs no go-ahead and lists the rest. */
export function firstRequest(): UndoRequest {
  return {};
}

/**
 * May a path be named in a confirmation? Inside the folder the person chose (checked by its text, as the host does again),
 * no hidden or control character, not longer than the protocol allows. Without a known folder only a relative path passes.
 */
function canConfirmPath(path: string, workspace: string | undefined): boolean {
  if (path === '' || path.length > MAX_UNDO_PATH_CHARS || HIDDEN_CHAR.test(path)) return false;
  return placeOf(path, workspace) === 'inside';
}

/**
 * What may be sent, whatever the caller built: nothing, or exactly ONE confirmed path. `force` and `restoreOutsidePaths` are
 * never copied over (the host refuses them); more or fewer than one path, or a path that may not be confirmed, is null (refused
 * here, nothing is sent).
 */
export function safeUndoRequest(req: unknown, workspace: string | undefined): UndoRequest | null {
  if (!isObj(req)) return {};
  const c = req['confirmPaths'];
  if (c === undefined) return {};
  if (!Array.isArray(c) || c.length !== 1) return null;
  const p: unknown = c[0];
  if (typeof p !== 'string' || !canConfirmPath(p, workspace)) return null;
  return { confirmPaths: [p] };
}

/** A request that confirms exactly one path the report listed as needing it and that may be confirmed; otherwise null. */
export function confirmRequest(m: UndoModel, path: string): UndoRequest | null {
  if (!m.needsConfirmation.some((n) => n.path === path && n.confirmable)) return null;
  return { confirmPaths: [path] };
}

/** A failed undo request as what the screen says: the server said no (known), or nobody can say what happened. */
export function undoFailureOf(e: unknown): 'refused' | 'unknown' {
  if (e instanceof AppServerClientError && e.code === 'rpc') return 'refused';
  return isOutcomeUnknown(e) ? 'unknown' : 'refused';
}
