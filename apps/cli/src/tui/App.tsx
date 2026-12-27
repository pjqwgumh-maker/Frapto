// SPDX-License-Identifier: Apache-2.0
//
// The screen. One component owns the session's view state and every key; the pieces it draws are in Transcript.tsx,
// Gate.tsx and Prompt.tsx.
//
// Keys, by what is on the screen (the first that applies):
//   approval gate   y (once), a (always, when offered), n / r / Enter / Esc (deny), Ctrl-C (deny and stop the turn).
//                   Nothing else. A key that arrives in the first moments after the gate appeared is ignored
//                   (type-ahead), a text of more than one character is ignored (a paste), and an "allow" waits a
//                   few milliseconds for a second key: a "y" followed by anything in the same burst is not a "y".
//   /undo question  y yes, anything else no.
//   session picker  Up / Down, Enter, Esc.
//   prompt          editing (editor.ts); Enter sends; Ctrl-C stops the turn / clears / quits; Ctrl-D quits when empty.
import {
  Box,
  Static,
  Text,
  useBoxMetrics,
  useCursor,
  useInput,
  usePaste,
  useStdin,
  useWindowSize,
  type DOMElement,
} from 'ink';
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import type { AgentEvent, ApprovalDecision, McpServerStatus } from '@frapto/agent-core';
import {
  COMMANDS,
  MAX_FOCUS_CHARS,
  parseSlash,
  planCommand,
  type ParsedSlash,
} from './commands.ts';
import {
  backspace,
  continuesLine,
  deleteForward,
  deleteWordBack,
  down,
  emptyEditor,
  end,
  home,
  insertText,
  killToEnd,
  killToStart,
  layout,
  left,
  newline,
  right,
  stripContinuation,
  submit,
  up,
  wordLeft,
  wordRight,
  type EditorState,
} from './editor.ts';
import { Confirm, Gate, Picker, STACK_BELOW, TrustQuestion, type PickerRow } from './Gate.tsx';
import { planGate, planTrust, type GatePlan } from './gate-plan.ts';
import type { TrustOffer } from './trust-offers.ts';
import type { GuardedStdin } from './guarded-stdin.ts';
import type { ApprovalRequest, TuiHost } from './host.ts';
import { PromptView, StatusLine } from './Prompt.tsx';
import {
  isExternalTool,
  mcpLines,
  mcpShort,
  mcpStatusLine,
  sandboxLine,
  sandboxLines,
} from './mcp-view.ts';
import { initialState, reduce, shortTokens, type UiAction } from './reducer.ts';
import { GATE_TAG, scrubLine } from './safe.ts';
import { textWidth, type Theme } from './theme.ts';
import { ItemView, Welcome } from './Transcript.tsx';
import { padCells } from './width.ts';

export interface AppProps {
  host: TuiHost;
  theme: Theme;
  /** Called once when the person quits (0, or 130 for Ctrl-C). The caller unmounts and exits. */
  onExit(code: number): void;
  /** Keys this soon after an approval gate appears are ignored. Default 350. */
  approvalGuardMs?: number;
  /** How long streamed text is gathered before it is drawn. Default 40. */
  batchMs?: number;
  /** How long an "allow" key waits for a second key in the same burst. Default 12. */
  approveDelayMs?: number;
}

const MAX_QUEUE = 20;

type Modal =
  | { kind: 'picker'; rows: PickerRow[]; index: number }
  | { kind: 'confirm'; text: string; resolve: (yes: boolean) => void; shownAt: number }
  | { kind: 'trust'; offers: TrustOffer[]; shownAt: number };

interface GateEntry {
  id: string;
  shownAt: number;
  canRemember: boolean;
  resolve: (d: ApprovalDecision) => void;
  cleanup: () => void;
}

type Entry = { kind: 'welcome'; key: string } | { kind: 'item'; key: string; item: number };

/** Gathers streamed text so that a fast stream is drawn at a bounded rate. Every other event passes at once. */
function createBatcher(apply: (e: AgentEvent) => void, ms: number) {
  let buf = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (buf !== '') {
      const text = buf;
      buf = '';
      apply({ type: 'message_delta', text });
    }
  };
  return {
    push(e: AgentEvent): void {
      if (closed) return;
      if (e.type === 'message_delta') {
        buf += e.text;
        if (timer === undefined) timer = setTimeout(flush, ms);
      } else {
        flush();
        apply(e);
      }
    },
    flush,
    dispose(): void {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      buf = '';
    },
  };
}

export function App({
  host,
  theme,
  onExit,
  approvalGuardMs = 500,
  batchMs = 40,
  approveDelayMs = 12,
}: AppProps): ReactElement {
  const { t, display } = host;
  const { columns, rows } = useWindowSize();
  const { stdin } = useStdin();
  const guardedIn = stdin as unknown as Partial<
    Pick<GuardedStdin, 'lastDroppedAt' | 'discardPending'>
  >;
  const droppedAt = (): number => guardedIn.lastDroppedAt?.() ?? 0;
  const width = textWidth(columns);

  const [state, dispatch] = useReducer(reduce, undefined, () =>
    initialState({
      mode: host.initial.mode,
      route: host.initial.route,
      viewport: { rows, columns: width },
    }),
  );
  const [editor, setEditorState] = useState<EditorState>(() => emptyEditor());
  const [modal, setModalState] = useState<Modal | undefined>(undefined);
  const [armed, setArmed] = useState(false);
  const [elapsed, setElapsed] = useState<number | undefined>(undefined);
  const [pagerTop, setPagerTopState] = useState<number | undefined>(undefined);

  // ---- refs: what handlers need to see NOW (state is only current after the next render)
  const editorRef = useRef(editor);
  const modalRef = useRef<Modal | undefined>(undefined);
  const stateRef = useRef(state);
  stateRef.current = state;
  const armedRef = useRef(false);
  const runningRef = useRef(false);
  const stoppingRef = useRef(false);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const queueRef = useRef<string[]>([]);
  const gateRef = useRef<GateEntry | undefined>(undefined);
  const deferRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastKeyRef = useRef(0);
  const planRef = useRef<GatePlan | undefined>(undefined);
  const pagerRef = useRef<number | undefined>(undefined);
  const pagerHeightRef = useRef(3);
  /** The person has scrolled to the end of a trust text that did not fit. */
  const readAllRef = useRef(false);
  const exitedRef = useRef(false);
  const mountedRef = useRef(true);
  const sizeRef = useRef(width);
  sizeRef.current = width;

  const setEditor = useCallback((e: EditorState): void => {
    editorRef.current = e;
    setEditorState(e);
  }, []);
  const setPager = useCallback((top: number | undefined): void => {
    pagerRef.current = top;
    setPagerTopState(top);
  }, []);
  const setModal = useCallback((m: Modal | undefined): void => {
    modalRef.current = m;
    setModalState(m);
  }, []);
  const arm = useCallback((on: boolean): void => {
    if (armedRef.current === on) return;
    armedRef.current = on;
    setArmed(on);
  }, []);
  const send = useCallback((a: UiAction | AgentEvent): void => {
    if (mountedRef.current) dispatch(a);
  }, []);
  const note = useCallback(
    (
      key: Parameters<typeof host.t>[0],
      params?: Parameters<typeof host.t>[1],
      tone: 'info' | 'warn' | 'error' = 'info',
    ): void => {
      send({
        type: 'notice',
        text: '',
        tone,
        msg: { key, ...(params !== undefined ? { params } : {}) },
      });
    },
    [host, send],
  );
  const say = useCallback(
    (text: string, tone: 'info' | 'warn' | 'error' = 'info'): void => {
      send({ type: 'notice', text, tone });
    },
    [send],
  );

  const quit = useCallback(
    (code: number): void => {
      if (exitedRef.current) return;
      exitedRef.current = true;
      onExit(code);
    },
    [onExit],
  );

  // ---- the batcher turns the loop's events into reducer actions
  const batcherRef = useRef<ReturnType<typeof createBatcher> | undefined>(undefined);
  if (batcherRef.current === undefined) {
    batcherRef.current = createBatcher((e) => {
      if (mountedRef.current) dispatch(e);
    }, batchMs);
  }

  // ---- the approval gate
  const settleGate = useCallback(
    (d: ApprovalDecision): void => {
      const g = gateRef.current;
      if (g === undefined) return;
      gateRef.current = undefined;
      g.cleanup();
      if (deferRef.current !== undefined) {
        clearTimeout(deferRef.current);
        deferRef.current = undefined;
      }
      send({ type: 'approval_dropped', id: g.id });
      g.resolve(d);
    },
    [send],
  );

  useEffect(() => {
    host.attachApprover(
      (req: ApprovalRequest, signal: AbortSignal) =>
        new Promise<ApprovalDecision>((resolve) => {
          if (signal.aborted || !mountedRef.current) {
            resolve('reject');
            return;
          }
          // only one question at a time; an older one that is still open is answered "no"
          if (gateRef.current !== undefined) settleGate('reject');
          const onAbort = (): void => {
            if (gateRef.current === entry) settleGate('reject');
          };
          const entry: GateEntry = {
            id: req.id,
            shownAt: Date.now(),
            canRemember: req.canRemember && !isExternalTool(req.tool),
            resolve,
            cleanup: () => signal.removeEventListener('abort', onAbort),
          };
          signal.addEventListener('abort', onAbort, { once: true });
          gateRef.current = entry;
          // what was typed before the question existed cannot answer it
          guardedIn.discardPending?.();
        }),
    );
    return () => {
      host.attachApprover(undefined);
      settleGate('reject');
    };
  }, [host, settleGate]);

  // ---- the MCP servers: a change of state redraws the status line, a late warning is said
  const [mcpList, setMcpList] = useState<readonly McpServerStatus[]>(() => host.status().mcp);
  useEffect(() => {
    setMcpList(host.status().mcp);
    return host.onMcp?.((e) => {
      if (e.warning !== undefined) say(e.warning, 'warn');
      setMcpList(host.status().mcp);
    });
  }, [host, say]);

  // ---- turns
  const startTurnRef = useRef<(text: string) => void>(() => undefined);
  const drain = useCallback((): void => {
    if (!mountedRef.current || runningRef.current) return;
    const next = queueRef.current.shift();
    if (next === undefined) return;
    send({ type: 'dequeued' });
    startTurnRef.current(next);
  }, [send]);

  const startTurn = useCallback(
    (text: string): void => {
      runningRef.current = true;
      stoppingRef.current = false;
      const ac = new AbortController();
      abortRef.current = ac;
      send({ type: 'user_submitted', text });
      let completed = false;
      const batcher = batcherRef.current;
      const emit = (e: AgentEvent): void => {
        if (e.type === 'turn_completed') completed = true;
        batcher?.push(e);
      };
      void host
        .run(text, ac.signal, emit)
        .catch(() => undefined)
        .then(() => {
          batcher?.flush();
          if (!completed) {
            send({
              type: 'turn_completed',
              turn: stateRef.current.turn,
              stopReason: 'error',
              usage: { promptTokens: 0, completionTokens: 0 },
              toolCalls: 0,
              // the run ended without a completed turn: nothing was counted (the loop's own count is the one used)
              deniedCount: 0,
            } as AgentEvent);
          }
          settleGate('reject');
          runningRef.current = false;
          stoppingRef.current = false;
          abortRef.current = undefined;
          drain();
        });
    },
    [host, send, settleGate, drain],
  );
  startTurnRef.current = startTurn;

  /** Holds the "a turn is running" flag while a command that changes the session runs, so no prompt starts under it. */
  const whileBusy = useCallback(
    async (fn: () => Promise<void>): Promise<void> => {
      runningRef.current = true;
      try {
        await fn();
      } catch (err) {
        note(
          'tui.cmd.failed',
          { problem: scrubLine(err instanceof Error ? err.message : String(err)) },
          'error',
        );
      } finally {
        runningRef.current = false;
        drain();
      }
    },
    [note, drain],
  );

  const askConfirm = useCallback(
    (key: 'tui.undo.confirm' | 'tui.undo.outside') =>
      (req: { path: string; flags: readonly string[] }): Promise<boolean> =>
        new Promise<boolean>((resolve) => {
          if (!mountedRef.current) {
            resolve(false);
            return;
          }
          setModal({
            kind: 'confirm',
            shownAt: Date.now(),
            resolve,
            text: t(key, {
              path: scrubLine(req.path),
              flags: req.flags.length > 0 ? scrubLine(req.flags.join(', ')) : '-',
            }),
          });
        }),
    [t, setModal],
  );

  // ---- commands
  const runCommand = useCallback(
    (parsed: ParsedSlash): void => {
      const plan = planCommand(parsed, {
        busy: runningRef.current,
        mode: stateRef.current.mode,
        route: stateRef.current.route,
      });
      switch (plan.do) {
        case 'notice':
          note(plan.key, plan.params, plan.tone ?? 'info');
          return;
        case 'exit':
          quit(0);
          return;
        case 'help': {
          const lines = [t('tui.help.title')];
          for (const c of COMMANDS) lines.push(`  ${padCells(c.usage, 18)}${t(c.help)}`);
          lines.push(t('tui.help.keys'));
          say(lines.join('\n'));
          return;
        }
        case 'status': {
          const s = host.status();
          const lines = [
            s.sessionId !== undefined
              ? t('tui.status.session', { id: scrubLine(s.sessionId) })
              : t('tui.status.no_session'),
            t('tui.status.mode', {
              mode: stateRef.current.mode,
              route: scrubLine(stateRef.current.route),
            }),
            t(s.undo ? 'tui.status.undo_on' : 'tui.status.undo_off'),
            t(s.project.trusted ? 'tui.status.project_trusted' : 'tui.status.project_untrusted'),
          ];
          const c = s.context;
          lines.push(
            t('tui.status.context', {
              used: shortTokens(c.estimatedTokens),
              window: shortTokens(c.windowTokens),
              percent: Math.min(999, Math.round((100 * c.estimatedTokens) / c.windowTokens)),
            }),
          );
          if (!c.windowSet) lines.push(t('tui.status.window_default'));
          lines.push(t('tui.status.compactions', { count: c.generation }));
          if (stateRef.current.elisions > 0)
            lines.push(t('tui.status.elisions', { count: stateRef.current.elisions }));
          if (!c.autoCompact) lines.push(t('tui.status.auto_off'));
          lines.push(sandboxLine(t, s.sandbox), ...mcpStatusLine(t, s.mcp));
          if (s.tainted) lines.push(t('tui.status.tainted'));
          say(lines.join('\n'));
          return;
        }
        case 'mcp':
          say(mcpLines(t, host.status().mcp).join('\n'));
          return;
        case 'sandbox':
          say(sandboxLines(t, host.status().sandbox).join('\n'));
          return;
        case 'approval':
          try {
            host.setMode(plan.mode);
            send({ type: 'mode', mode: plan.mode });
            note('tui.cmd.approval_set', { mode: plan.mode });
          } catch (err) {
            note('tui.cmd.failed', { problem: scrubLine(String(err)) }, 'error');
          }
          return;
        case 'route':
          try {
            host.setRoute(plan.route);
            send({ type: 'route', route: plan.route });
            note('tui.cmd.route_set', { route: scrubLine(plan.route) });
          } catch (err) {
            note('tui.cmd.failed', { problem: scrubLine(String(err)) }, 'error');
          }
          return;
        case 'new':
          void whileBusy(async () => {
            const r = await host.newSession();
            send({ type: 'reset' });
            for (const w of r.warnings) say(w, 'warn');
            if (r.sessionId !== undefined) note('tui.new_session', { id: scrubLine(r.sessionId) });
            else note('tui.new_session_none');
          });
          return;
        case 'trust': {
          const offers = host.trustOffers();
          if (offers.length === 0) {
            note('tui.trust.none');
            return;
          }
          // what was typed ahead is not an answer to a question that was not on the screen yet
          guardedIn.discardPending?.();
          readAllRef.current = false;
          setModal({ kind: 'trust', offers, shownAt: Date.now() });
          return;
        }
        case 'compact':
          void whileBusy(async () => {
            if (plan.cut === true) note('tui.compact.focus_cut', { max: MAX_FOCUS_CHARS }, 'warn');
            // its own AbortController: Ctrl-C stops the compaction (the history stays as it was), and a second
            // Ctrl-C leaves, exactly as for a turn
            const ac = new AbortController();
            abortRef.current = ac;
            stoppingRef.current = false;
            try {
              const r = await host.compact(plan.focus, ac.signal, (e) => send(e));
              // a turn that runs elsewhere refuses the request: nothing was done, and the person is told
              if (r.status === 'busy') note('tui.cmd.busy', undefined, 'warn');
            } finally {
              if (abortRef.current === ac) abortRef.current = undefined;
              stoppingRef.current = false;
              // whatever happened inside, the screen is not "compacting" any more
              send({ type: 'compaction_ended' });
            }
          });
          return;
        case 'undo':
          void whileBusy(async () => {
            note('tui.undo.running');
            const out = await host.undo({
              confirm: askConfirm('tui.undo.confirm'),
              restoreOutside: askConfirm('tui.undo.outside'),
            });
            say(
              out.lines.join('\n'),
              out.kind === 'undone' || out.kind === 'nothing' ? 'info' : 'warn',
            );
          });
          return;
        case 'resume':
          void whileBusy(async () => {
            const list = await host.listSessions();
            setModal({
              kind: 'picker',
              index: 0,
              rows: list.map((s) => ({
                id: s.id,
                when: s.createdAt.slice(0, 16).replace('T', ' '),
                preview: s.preview,
              })),
            });
          });
          return;
      }
    },
    [host, t, note, say, send, quit, whileBusy, askConfirm, setModal],
  );

  const submitLine = useCallback((): void => {
    const cur = editorRef.current;
    if (continuesLine(cur)) {
      setEditor(newline(stripContinuation(cur)));
      return;
    }
    const r = submit(cur);
    setEditor(r.state);
    if (r.text === '') return;
    const parsed = parseSlash(r.text);
    if (parsed !== undefined) {
      runCommand(parsed);
      return;
    }
    if (runningRef.current) {
      if (queueRef.current.length >= MAX_QUEUE) {
        note('tui.queue_full', undefined, 'warn');
        return;
      }
      queueRef.current.push(r.text);
      send({ type: 'queued', text: r.text });
      return;
    }
    startTurn(r.text);
  }, [setEditor, runCommand, startTurn, send, note]);

  const abortTurn = useCallback((): void => {
    stoppingRef.current = true;
    abortRef.current?.abort();
  }, []);

  // ---- keys
  const decide = useCallback(
    (
      yes: () => void,
      input: string,
      key: { ctrl: boolean; meta: boolean },
      allowed: string,
      /** When the person last touched the keyboard or the question opened, whichever is later. */
      since: number,
      openedAt: number,
      no: () => void,
    ) => {
      // returns nothing; shared by the gate and the /undo question
      const now = Date.now();
      if (now - since < approvalGuardMs) return;
      if (key.ctrl || key.meta) return;
      if (input.length !== 1) return;
      const k = input.toLowerCase();
      if (k === 'n' || k === 'r') no();
      else if (allowed.includes(k)) {
        // "always" is a decision about the future: it needs a person who has read the question for a while
        if (k === 'a' && now - openedAt < 2 * approvalGuardMs) return;
        deferRef.current = setTimeout(() => {
          deferRef.current = undefined;
          yes();
        }, approveDelayMs);
      }
    },
    [approvalGuardMs, approveDelayMs],
  );

  const onKey = useCallback(
    (input: string, key: Parameters<Parameters<typeof useInput>[0]>[1]): void => {
      // ---- the quiet time before a question may be answered counts EVERY key, the ignored ones too
      const idleSince = Math.max(lastKeyRef.current, droppedAt());
      lastKeyRef.current = Date.now();

      // ---- Ctrl-C works everywhere
      if (key.ctrl && input === 'c') {
        if (deferRef.current !== undefined) {
          clearTimeout(deferRef.current);
          deferRef.current = undefined;
        }
        if (gateRef.current !== undefined) {
          settleGate('reject');
          abortTurn();
          return;
        }
        const m = modalRef.current;
        if (m !== undefined) {
          setModal(undefined);
          if (m.kind === 'confirm') m.resolve(false);
          return;
        }
        if (runningRef.current) {
          if (stoppingRef.current) quit(130);
          else abortTurn();
          return;
        }
        if (editorRef.current.text === '' && armedRef.current) {
          quit(130);
          return;
        }
        setEditor(emptyEditor(editorRef.current.history));
        arm(true);
        return;
      }

      // ---- a second key right after an "allow" key means it was not a person pressing "y"
      if (deferRef.current !== undefined) {
        clearTimeout(deferRef.current);
        deferRef.current = undefined;
        return;
      }

      // ---- the approval gate
      const g = gateRef.current;
      if (g !== undefined) {
        const plan = planRef.current;
        const top = pagerRef.current;
        // `v` reads the whole text in a pager; it answers nothing, so it needs no quiet time
        if (!key.ctrl && !key.meta && input === 'v' && plan?.truncated === true) {
          setPager(top === undefined ? 0 : undefined);
          return;
        }
        if (top !== undefined && plan?.truncated === true) {
          const h = pagerHeightRef.current;
          const last = Math.max(0, plan.all.length - h);
          if (key.upArrow) return setPager(Math.max(0, top - 1));
          if (key.downArrow) return setPager(Math.min(last, top + 1));
          if (key.pageUp) return setPager(Math.max(0, top - h + 1));
          if (key.pageDown) return setPager(Math.min(last, top + h - 1));
          if (key.home) return setPager(0);
          if (key.end) return setPager(last);
          if (key.escape) return setPager(undefined); // leaves the pager; the question stays
        }
        const since = Math.max(idleSince, g.shownAt);
        if (key.return || key.escape) {
          if (Date.now() - since >= approvalGuardMs) settleGate('reject');
          return;
        }
        decide(
          () => undefined,
          input,
          key,
          g.canRemember && plan?.truncated !== true ? 'ya' : 'y',
          since,
          g.shownAt,
          () => settleGate('reject'),
        );
        // an allow key was accepted: replace the placeholder action with the real one
        if (deferRef.current !== undefined) {
          clearTimeout(deferRef.current);
          const k = input.toLowerCase();
          deferRef.current = setTimeout(() => {
            deferRef.current = undefined;
            if (gateRef.current === g) settleGate(k === 'a' ? 'approve_always' : 'approve');
          }, approveDelayMs);
        }
        return;
      }

      // ---- the /trust question: default no; only y, after the quiet time and after the whole text was read
      const m = modalRef.current;
      if (m !== undefined && m.kind === 'trust') {
        const plan = planRef.current;
        const top = pagerRef.current;
        const full = plan?.truncated === true;
        if (!key.ctrl && !key.meta && input === 'v' && full) {
          setPager(top === undefined ? 0 : undefined);
          return;
        }
        if (top !== undefined && full && plan !== undefined) {
          const h = pagerHeightRef.current;
          const last = Math.max(0, plan.all.length - h);
          const go = (n: number): void => {
            const to = Math.max(0, Math.min(last, n));
            if (to >= last) readAllRef.current = true;
            setPager(to);
          };
          if (key.upArrow) return go(top - 1);
          if (key.downArrow) return go(top + 1);
          if (key.pageUp) return go(top - h + 1);
          if (key.pageDown) return go(top + h - 1);
          if (key.home) return go(0);
          if (key.end) return go(last);
          if (key.escape) return setPager(undefined);
        }
        const close = (): void => {
          if (modalRef.current !== m) return;
          setModal(undefined);
          setPager(undefined);
        };
        const since = Math.max(idleSince, m.shownAt);
        if (key.return || key.escape) {
          if (Date.now() - since >= approvalGuardMs) close();
          return;
        }
        if (full && !readAllRef.current) {
          // the text did not fit and has not been read to its end: nothing but "no" is on offer
          if (Date.now() - since >= approvalGuardMs && input.toLowerCase() === 'n') close();
          return;
        }
        decide(() => undefined, input, key, 'y', since, m.shownAt, close);
        if (deferRef.current !== undefined) {
          clearTimeout(deferRef.current);
          deferRef.current = setTimeout(() => {
            deferRef.current = undefined;
            if (modalRef.current !== m) return;
            close();
            void whileBusy(async () => {
              const r = await host.trust();
              for (const w of r.warnings) say(w, 'warn');
              note('tui.trust.done');
            });
          }, approveDelayMs);
        }
        return;
      }

      // ---- the /undo question
      if (m !== undefined && m.kind === 'confirm') {
        const answer = (yes: boolean): void => {
          if (modalRef.current !== m) return;
          setModal(undefined);
          m.resolve(yes);
        };
        if (key.return || key.escape) {
          answer(false);
          return;
        }
        decide(
          () => undefined,
          input,
          key,
          'y',
          Math.max(idleSince, m.shownAt),
          m.shownAt,
          () => answer(false),
        );
        if (deferRef.current !== undefined) {
          clearTimeout(deferRef.current);
          deferRef.current = setTimeout(() => {
            deferRef.current = undefined;
            answer(true);
          }, approveDelayMs);
        }
        return;
      }

      // ---- the session picker
      if (m !== undefined && m.kind === 'picker') {
        if (key.escape) setModal(undefined);
        else if (key.upArrow) setModal({ ...m, index: Math.max(0, m.index - 1) });
        else if (key.downArrow) setModal({ ...m, index: Math.min(m.rows.length - 1, m.index + 1) });
        else if (key.return) {
          const row = m.rows[m.index];
          setModal(undefined);
          if (row !== undefined) {
            void whileBusy(async () => {
              const r = await host.resume(row.id);
              send({ type: 'reset' });
              for (const w of r.warnings) say(w, 'warn');
              note('tui.resumed', { id: scrubLine(row.id), messages: r.messages });
            });
          }
        }
        return;
      }

      // ---- the prompt
      arm(false);
      const e = editorRef.current;
      const w = sizeRef.current - 2;
      if (key.ctrl) {
        switch (input) {
          case 'd':
            if (e.text === '' && !runningRef.current) quit(0);
            return;
          case 'a':
            return setEditor(home(e));
          case 'e':
            return setEditor(end(e));
          case 'b':
            return setEditor(left(e));
          case 'f':
            return setEditor(right(e));
          case 'k':
            return setEditor(killToEnd(e));
          case 'u':
            return setEditor(killToStart(e));
          case 'w':
            return setEditor(deleteWordBack(e));
          case 'j':
            return setEditor(newline(e));
          case 'p':
            return setEditor(up(e, w));
          case 'n':
            return setEditor(down(e, w));
          default:
            return;
        }
      }
      if (key.return) {
        if (key.meta || key.shift) setEditor(newline(e));
        else submitLine();
        return;
      }
      if (key.meta) {
        if (input === 'b') setEditor(wordLeft(e));
        else if (input === 'f') setEditor(wordRight(e));
        else if (key.backspace) setEditor(deleteWordBack(e));
        return;
      }
      if (key.backspace) return setEditor(backspace(e));
      if (key.delete) return setEditor(deleteForward(e));
      if (key.leftArrow) return setEditor(key.ctrl ? wordLeft(e) : left(e));
      if (key.rightArrow) return setEditor(right(e));
      if (key.upArrow) return setEditor(up(e, w));
      if (key.downArrow) return setEditor(down(e, w));
      if (key.home) return setEditor(home(e));
      if (key.end) return setEditor(end(e));
      if (key.escape || key.tab || key.pageUp || key.pageDown) return;
      if (input === '\n') return setEditor(newline(e));
      if (input !== '') {
        const r = insertText(e, input);
        setEditor(r.state);
        if (r.truncated) note('tui.input_truncated', undefined, 'warn');
      }
    },
    [
      abortTurn,
      approvalGuardMs,
      approveDelayMs,
      arm,
      decide,
      host,
      note,
      quit,
      say,
      send,
      setEditor,
      setModal,
      setPager,
      settleGate,
      submitLine,
      whileBusy,
    ],
  );
  useInput(onKey);

  usePaste((text) => {
    lastKeyRef.current = Date.now();
    // a paste is text for the prompt and nothing else: it never answers a question and never sends
    if (gateRef.current !== undefined || modalRef.current !== undefined) return;
    arm(false);
    const r = insertText(editorRef.current, text);
    setEditor(r.state);
    if (r.truncated) note('tui.input_truncated', undefined, 'warn');
  });

  // ---- the screen changed size: the live answer is cut again to what fits
  useEffect(() => {
    dispatch({ type: 'viewport', rows, columns: width });
  }, [rows, width]);

  // ---- the elapsed-time counter: only with motion, at most once a second, and not while a question waits (nothing on
  // screen changes by itself then: a redraw is a chance for the terminal to repeat what is already there)
  const startedRef = useRef<number | undefined>(undefined);
  const questionOpen = state.pendingApproval !== undefined || modal !== undefined;
  useEffect(() => {
    if (!state.busy || !theme.motion) {
      startedRef.current = undefined;
      setElapsed(undefined);
      return undefined;
    }
    if (startedRef.current === undefined) {
      startedRef.current = Date.now();
      setElapsed(0);
    }
    if (questionOpen) return undefined;
    const id = setInterval(
      () => setElapsed(Math.floor((Date.now() - (startedRef.current ?? Date.now())) / 1000)),
      1000,
    );
    return () => clearInterval(id);
  }, [state.busy, theme.motion, questionOpen]);

  // ---- leaving
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      batcherRef.current?.dispose();
      if (deferRef.current !== undefined) clearTimeout(deferRef.current);
      abortRef.current?.abort();
      const m = modalRef.current;
      if (m !== undefined && m.kind === 'confirm') m.resolve(false);
    };
  }, []);

  // ---- the terminal cursor sits in the prompt (so an input method shows its text there)
  const promptBox = useRef<DOMElement>(null);
  const metrics = useBoxMetrics(promptBox);
  const { setCursorPosition } = useCursor();
  const promptShown = state.pendingApproval === undefined && modal === undefined;
  const lay = layout(editor, width - 2);
  // Ink wants the position during render (it draws right after the commit, before any effect runs); the box position
  // comes from the previous layout, which `useBoxMetrics` corrects with one more render when rows above change.
  if (promptShown && !theme.plain && metrics.hasMeasured) {
    setCursorPosition({ x: 2 + lay.cursorCol, y: metrics.top + lay.cursorRow });
  } else {
    setCursorPosition(undefined);
  }

  // ---- the gate: the engine's summary cut to the room the screen has
  const approval = state.pendingApproval;
  const stackedKeys = width < STACK_BELOW;
  // title, margins, keys (four when stacked), the status line and a little room for what is live above
  const gateBudget = Math.max(4, rows - (stackedKeys ? 12 : 9));
  const gateWidth = theme.plain ? width - (GATE_TAG.length + 1) : width - 2;
  const trustOffers = modal?.kind === 'trust' ? modal.offers : undefined;
  const plan = useMemo(
    () =>
      approval !== undefined
        ? planGate({ approval, theme, t, width: gateWidth, budget: gateBudget })
        : trustOffers !== undefined
          ? planTrust({
              offers: trustOffers,
              display,
              theme,
              t,
              width: gateWidth,
              budget: gateBudget,
            })
          : undefined,
    [approval, trustOffers, display, theme, t, gateWidth, gateBudget],
  );
  planRef.current = plan;
  pagerHeightRef.current = Math.max(3, gateBudget - 2);
  const approvalId = approval?.id;
  useEffect(() => {
    setPager(undefined);
  }, [approvalId, trustOffers, setPager]);
  const pagerOpen = pagerTop !== undefined && plan?.truncated === true;

  // ---- drawing
  const entries: Entry[] = [];
  if (state.epoch === 0) entries.push({ kind: 'welcome', key: 'welcome' });
  for (let i = 0; i < state.printed; i++) {
    entries.push({ kind: 'item', key: `i${state.items[i]?.key ?? i}`, item: i });
  }
  const live = state.items.slice(state.printed);
  const view = { theme, t, display, width };
  return (
    <Box flexDirection="column" width={width}>
      <Static key={state.epoch} items={entries}>
        {(e) =>
          e.kind === 'welcome' ? (
            <Welcome
              key={e.key}
              theme={theme}
              t={t}
              width={width}
              version={host.version}
              cwd={host.cwd}
              sessionId={host.initial.sessionId}
              warnings={host.initial.warnings}
              resumed={host.initial.resumed}
            />
          ) : (
            <ItemView key={e.key} {...view} item={state.items[e.item] ?? state.items[0]!} />
          )
        }
      </Static>
      {live.map((item) => (
        <ItemView key={item.key} {...view} item={item} />
      ))}
      {state.queue.map((q, i) => (
        <Box key={i} width={width} paddingLeft={2}>
          <Text {...theme.paint('quiet')} wrap="truncate-end">
            {t('tui.queued', { text: scrubLine(q) })}
          </Text>
        </Box>
      ))}
      {approval !== undefined && plan !== undefined ? (
        <Gate
          approval={approval}
          theme={theme}
          t={t}
          width={width}
          view={{
            plan,
            pager: pagerOpen ? { top: pagerTop, height: pagerHeightRef.current } : undefined,
          }}
        />
      ) : null}
      {modal?.kind === 'trust' && plan !== undefined ? (
        <TrustQuestion
          theme={theme}
          t={t}
          width={width}
          view={{
            plan,
            pager: pagerOpen ? { top: pagerTop, height: pagerHeightRef.current } : undefined,
          }}
          mayAccept={plan.truncated !== true || readAllRef.current}
        />
      ) : null}
      {modal?.kind === 'confirm' ? <Confirm text={modal.text} theme={theme} width={width} /> : null}
      {modal?.kind === 'picker' ? (
        <Picker rows={modal.rows} index={modal.index} theme={theme} t={t} width={width} />
      ) : null}
      {promptShown ? (
        <Box marginTop={1} ref={promptBox}>
          <PromptView editor={editor} theme={theme} width={width} />
        </Box>
      ) : null}
      <StatusLine
        state={state}
        theme={theme}
        t={t}
        width={width}
        hint={
          armed ? 'quit' : state.busy ? 'busy' : state.compacting === true ? 'compacting' : 'idle'
        }
        elapsed={elapsed}
        mcp={mcpShort(t, mcpList)}
      />
    </Box>
  );
}
