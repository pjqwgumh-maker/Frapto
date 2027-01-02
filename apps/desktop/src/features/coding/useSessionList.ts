// SPDX-License-Identifier: Apache-2.0
//
// The rules under the list of past conversations (plan D9, T14). The app-server is where they are kept: this reads the
// list for the folder the person chose (the controller asks with that folder and no other; nothing here can name one),
// and resumes one of them.
//
//  - the list is read once when the folder is shown, and again only when the person asks. A failure is `failed`, a
//    fixed state: no word of the server reaches the screen, and nothing is read again by itself;
//  - a resume is one request. While one is going, another press is `busy` (a lock that is set in the same task as the
//    press, not by what the screen has drawn yet). Only an id that is in the list on screen is ever asked for;
//  - how it went is a word from a closed list (`failed`, `full`, `unknown`, `refused`). `unknown` means no answer came
//    back: the server may have opened it, and it is NOT sent again by this code; the person may press again;
//  - the mode of the opened conversation is the one the screen holds and passes in: a resume does not pick its own;
//  - an answer for a folder that was left, or after the screen went away, is not shown.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApprovalMode } from '@frapto/app-server-client';
import type { CodingState, SessionRef } from '../../coding/reducer';
import type { CodingController, OpenResult } from '../../coding/session';

export type ListStatus = 'loading' | 'ready' | 'failed';
/** What is said after a press that did not open anything. */
export type ResumeFailure = 'failed' | 'full' | 'unknown' | 'refused';
export interface ResumeNote {
  id: string;
  result: ResumeFailure;
}
/** What `resume` answers: how it went, or why nothing was asked. */
export type ResumeOutcome = OpenResult | 'busy' | 'not_listed' | 'no_screen';

export interface SessionListApi {
  list: ListStatus;
  sessions: readonly SessionRef[];
  /** The conversation being opened now, if any. */
  resumingId: string | null;
  /** A new conversation is being started now. */
  starting: boolean;
  note: ResumeNote | undefined;
  /** The conversation that is open on the screen. */
  currentId: string | undefined;
  reload(): Promise<void>;
  resume(id: string): Promise<ResumeOutcome>;
  startNew(): Promise<ResumeOutcome>;
}

const FAILURES = new Set<string>(['failed', 'full', 'unknown', 'refused']);

export function useSessionList(p: {
  controller: CodingController | null;
  state: CodingState;
  /** The mode the screen holds (default: confirm everything). */
  mode?: ApprovalMode;
}): SessionListApi {
  const { controller, state } = p;
  const mode: ApprovalMode = p.mode ?? 'suggest';
  const [list, setList] = useState<ListStatus>('loading');
  const [resumingId, setResumingId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [note, setNote] = useState<ResumeNote | undefined>(undefined);
  /** The lock: set before the request goes out, in the same task as the press. */
  const busy = useRef(false);
  const alive = useRef(true);
  const stateRef = useRef(state);
  stateRef.current = state;
  const workspace = state.workspace;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const read = useCallback(
    async (isCurrent: () => boolean): Promise<void> => {
      if (controller === null) return;
      setList('loading');
      const r = await controller.refreshSessions();
      if (!isCurrent() || !alive.current) return;
      if (r === 'ok') setList('ready');
      else if (r === 'failed') setList('failed');
    },
    [controller],
  );

  // the list of a folder, read when the folder (or the controller) is new; what comes late for an old one is dropped
  useEffect(() => {
    let current = true;
    setNote(undefined);
    void read(() => current);
    return () => {
      current = false;
    };
  }, [read, workspace]);

  const reload = useCallback(async (): Promise<void> => {
    if (busy.current) return;
    const at = stateRef.current.workspace;
    await read(() => alive.current && stateRef.current.workspace === at);
  }, [read]);

  const open = useCallback(
    async (target: Parameters<CodingController['open']>[0]): Promise<ResumeOutcome> => {
      if (controller === null) return 'no_screen';
      if (busy.current) return 'busy';
      if (
        target.kind === 'resume' &&
        !stateRef.current.sessions.some((s) => s.id === target.sessionId)
      ) {
        return 'not_listed';
      }
      busy.current = true;
      setNote(undefined);
      if (target.kind === 'resume') setResumingId(target.sessionId);
      else setStarting(true);
      try {
        const r = await controller.open(target, { approvalMode: mode });
        if (alive.current && FAILURES.has(r) && target.kind === 'resume') {
          setNote({ id: target.sessionId, result: r as ResumeFailure });
        } else if (alive.current && FAILURES.has(r)) {
          setNote({ id: '', result: r as ResumeFailure });
        }
        return r;
      } finally {
        busy.current = false;
        if (alive.current) {
          setResumingId(null);
          setStarting(false);
        }
      }
    },
    [controller, mode],
  );

  const resume = useCallback(
    (id: string) => open({ kind: 'resume', sessionId: String(id) }),
    [open],
  );
  const startNew = useCallback(() => open({ kind: 'new' }), [open]);

  return {
    list: controller === null ? 'loading' : list,
    sessions: state.sessions,
    resumingId,
    starting,
    note,
    currentId: state.current?.sessionId,
    reload,
    resume,
    startNew,
  };
}
