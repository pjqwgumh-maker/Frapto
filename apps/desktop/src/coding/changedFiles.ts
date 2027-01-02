// SPDX-License-Identifier: Apache-2.0
//
// The files this conversation touched, for the list beside the ledger (Phase 4b T17). Read from what the tools said they would
// write (`summary.paths`, at most 50 per action) and how each action ended, never from anything the model wrote about it.
//  - only the tools that write files are listed; a command may change files too, and what it changed is not known here, so the
//    list says that a command ran instead of pretending to be complete;
//  - a file with several actions is one row, and the state that matters most wins: a result that is not known beats everything;
//  - every path is text: hidden characters are marks, and a path outside the chosen folder is flagged (never hidden).
import type { ToolView, TurnView } from './reducer';
import { markHidden, MAX_PATH_CHARS, parseDiffCached, placeOf, type PathPlace } from './diffLines';

export type RailState = 'changed' | 'waiting' | 'running' | 'failed' | 'unknown' | 'kept';

/** Files listed. */
export const MAX_RAIL_FILES = 50;

const WRITERS: ReadonlySet<string> = new Set(['write_file', 'edit_file']);
const RANK: Readonly<Record<RailState, number>> = {
  kept: 0,
  failed: 1,
  changed: 2,
  waiting: 3,
  running: 4,
  unknown: 5,
};

export interface ChangedFile {
  /** The path as it came (capped); for keys and tests, never drawn. */
  raw: string;
  /** The path as shown. */
  path: string;
  place: PathPlace;
  state: RailState;
  actions: number;
  /** Lines added and removed by the actions that changed it, when an action names only this file. */
  added?: number;
  removed?: number;
}

export interface ChangedFiles {
  files: ChangedFile[];
  /** Files beyond the limit. */
  more: number;
  /** A command ran (and was allowed): what it changed is not in the list. */
  ranCommand: boolean;
}

function stateOf(t: ToolView): RailState {
  switch (t.approval) {
    case 'pending':
      return 'waiting';
    case 'rejected':
    case 'denied':
    case 'cancelled':
      return 'kept';
    default:
      break;
  }
  if (t.phase === 'unknown') return 'unknown';
  if (t.phase === 'proposed') return 'running';
  return t.isError === true ? 'failed' : 'changed';
}

/** The files of the turns, in the order they were first named. Total: whatever is not shaped like a turn is skipped. */
export function changedFilesOf(turns: readonly TurnView[], workspace?: string): ChangedFiles {
  const byPath = new Map<string, ChangedFile>();
  const dropped = new Set<string>();
  let ranCommand = false;
  if (!Array.isArray(turns)) return { files: [], more: 0, ranCommand: false };
  for (const turn of turns) {
    const tools: unknown = (turn as { tools?: unknown } | null | undefined)?.tools;
    if (!Array.isArray(tools)) continue;
    for (const t of tools as ToolView[]) {
      if (typeof t !== 'object' || t === null) continue;
      if (t.tool === 'run_command') {
        const s = stateOf(t);
        if (s === 'changed' || s === 'running' || s === 'unknown' || s === 'failed')
          ranCommand = true;
        continue;
      }
      if (!WRITERS.has(t.tool)) continue;
      const paths: unknown = t.summary?.paths;
      if (!Array.isArray(paths)) continue;
      const state = stateOf(t);
      const strings = (paths as unknown[]).filter(
        (p): p is string => typeof p === 'string' && p !== '',
      );
      const diff = t.summary?.diff;
      for (const p of strings.slice(0, MAX_RAIL_FILES)) {
        const raw = p.slice(0, MAX_PATH_CHARS);
        let f = byPath.get(raw);
        if (!f) {
          if (byPath.size >= MAX_RAIL_FILES) {
            dropped.add(raw);
            continue;
          }
          f = {
            raw,
            path: markHidden(raw, MAX_PATH_CHARS).text,
            place: placeOf(raw, workspace),
            state,
            actions: 0,
          };
          byPath.set(raw, f);
        }
        f.actions++;
        if (RANK[state] > RANK[f.state]) f.state = state;
        if (
          state === 'changed' &&
          strings.length === 1 &&
          typeof diff === 'string' &&
          diff !== ''
        ) {
          const d = parseDiffCached(diff, workspace);
          f.added = (f.added ?? 0) + d.added;
          f.removed = (f.removed ?? 0) + d.removed;
        }
      }
    }
  }
  return { files: [...byPath.values()], more: dropped.size, ranCommand };
}
