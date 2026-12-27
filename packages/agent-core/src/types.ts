// SPDX-License-Identifier: Apache-2.0
//
// The vocabulary of the agent: tools, permissions, the events a turn emits and the state it works on.
// Nothing in this file touches the screen, the network or the file system.
//
// `WorkspaceLike`, `CheckpointHook`, `TurnCheckpoint`, `ChildEnvPolicy`, `PathVerdict` and `SessionSink` are only
// declared here (the loop needs their shape); Tasks 7, 10, 12 and 13 supply the implementations. The names are
// deliberately not `Workspace` / `Checkpointer`: those are the classes of Tasks 7 and 13, which satisfy these
// interfaces. `SessionRecord` lives here and only here: Task 12 imports it, it does not declare it again.
//
// ---------------------------------------------------------------------------------------------------------
// THE EVENT CONTRACT (`AgentEvent`) - what Tasks 12-15 (session log, `-p` printer, TUI) and the Phase 3b
// app-server consume. `runTurn` emits these, in this order, and keeps these promises:
//
//   turn_started
//   ( relay_meta?                      once per model call, when the relay answered
//     message_delta*                   display-safe text (sanitised for a terminal AND redacted); the pieces
//                                      concatenate to `assistant_message.text`
//     retrying?                        the model call broke and is made once more: DISCARD the text streamed
//                                      since the last `relay_meta` / `turn_started`, it is not in the history
//     assistant_message?               the whole text of the model call (same text as the deltas). Present
//                                      whenever deltas were emitted and kept: when the call was cut short by an
//                                      abort or an error it comes with `partial: true`, so a consumer can always
//                                      close its streaming block on it. No text, no message.
//     ( tool_proposed                  EVERY tool call the model made gets exactly one of these ...
//       ( approval_requested?          ... only when a person has to decide (`canRemember`: offer "always")
//         approval_resolved? )         ... also for a policy `deny` (decision 'denied', no request before it)
//       tool_completed )*              ... and exactly one of these, even when the call was never run
//                                      (unknown tool, bad arguments, denied, rejected, skipped, cancelled)
//     ( compaction_started             context compaction, only BEFORE a model call (never while a tool call is
//       compaction_completed |         proposed and not yet completed, never after the last model call): every
//         compaction_failed )*         `compaction_started` is followed by exactly one `compaction_completed` or
//                                      `compaction_failed`. `compaction_failed.fallback` says what the turn does
//                                      next: 'continued' (the model call goes on with the history as it was),
//                                      'elided' (a second started/end pair follows: old tool results are cut) or
//                                      'stopped' (the turn ends: aborted, a broken log, or `context_full`).
//   )*                                 a turn is a loop of model calls
//   error?                             `code` is machine-readable (`LOOP_ERROR_CODES`). It comes with
//                                      stopReason 'error'; the one exception is a session log that breaks
//                                      while the turn is being closed, which turns the stop into 'error' too
//   turn_completed                     ALWAYS the last event, exactly once, whatever happened. `detail` is a
//                                      sentence for people (English, may change); `detailCode` (`DETAIL_CODES`)
//                                      is the machine-readable cause that comes with it, and the ONLY thing a
//                                      program may branch on: exit codes, JSON fields and notifications use it,
//                                      never the wording. A turn that has a `detail` always has a `detailCode`.
//
// Tool call ids in events and in the history are unique for the whole session: when the model or the backend
// reuses an id (providers that do not send ids restart at `call_0` in every message), the loop renames the
// later call BEFORE anything is emitted or stored, so an event, a session record and a tool message always name
// the same call by the same id. The id the model sent is not kept (the model is only ever shown the new one).
//
// Every string in an event is safe to show and to store. Free text (deltas, previews, error messages, `reason`)
// has been through the terminal sanitiser and the redactor, in that order. The texts of an action (`summary`,
// `paths`, `command`, `diff`) are for people to judge, so hidden and control characters are not removed but
// SHOWN escaped (`\x1b`, `\u202e`, as `createDisplay(...).approval()` does) and counted in `hazards` (and
// `nonAscii`) so a screen can print a banner. They are redacted and capped (`capText`, with an omission
// marker), so a consumer must NOT escape them a second time. No event ever carries a token or a key (the relay
// token never enters the loop at all). Tool call arguments are stored (history, session log) in a redacted
// form that is still valid JSON; the tool itself gets the real values, which exist only in memory.
//
// Events are plain JSON-able data (no classes, functions or Dates), so the app-server can forward them as
// notifications unchanged. `emit` is called synchronously and nothing waits for the consumer: a consumer that
// needs a queue (the app-server) owns it. A consumer that throws does not break the turn: the error goes to
// `AgentDeps.onConsumerError` (if given) and is counted in `turn_completed.consumerErrors`.
//
// Time: `limits.turnWallClockMs` counts everything, including the time a person takes to answer an approval.
//
// A tool that was abandoned after an abort (it did not stop within the grace period) may still be running when
// the next turn starts and may call the checkpoint (`beforeWrite`) after `beginTurn` of the NEXT turn: such a
// write is journaled under the turn that was current when the tool call started, because the loop gives every
// call `ToolContext.turn` / `toolCallId` and, when `AgentDeps.checkpoint.hookFor` exists, a checkpoint hook bound
// to that turn.
// ---------------------------------------------------------------------------------------------------------

import type {
  ChatBackend,
  ChatMessage,
  RelayMeta,
  ToolCall,
  ToolSpec,
  Usage,
} from '@frapto/relay-client';
import type { ContextSettings } from './context/settings.js';
import type { SummaryState } from './context/message.js';
import type { Limits } from './limits.js';
import type { Redactor } from './redact.js';
import type { ResolvedSandbox } from './shell/sandbox.js';
import type { MediaPort } from './tools/mediaCommon.js';
import type { ToolRegistry } from './tools/registry.js';

export type { ChatBackend, ChatMessage, RelayMeta, ToolCall, ToolSpec, Usage };
export type { Limits };

// ---------------------------------------------------------------- declared here, implemented later

/**
 * What is special about a path, besides being inside or outside the workspace.
 *  - `git_internal`: a `.git` element (hooks, config, filters run code).
 *  - `dotenv`: `.env` / `.env.*` (not .example / .sample / .template).
 *  - `exec_config`: a project file that makes something run later without the user typing a command
 *    (`.husky/`, `.envrc`, `.vscode/{tasks,launch,settings}.json`, `.cargo/config*`, `.yarnrc*`, `.npmrc`,
 *    `.pnpmfile.cjs`, `.pre-commit-config.yaml`, `.mise.toml`, `.github/workflows/`, `.frapto/`, bare `x.git/hooks`).
 *    The permission engine treats a write like `git_internal`: always confirm, never auto-allow, never remember.
 *    `package.json`, `Makefile` and the like are NOT flagged (flagging them would make auto-edit useless): a
 *    command the user approves may run what the model wrote there.
 *  - `shell_startup`: a file below the user's HOME that runs at login or at the next git call (`.bashrc`,
 *    `.zshrc`, `.profile`, `.gitconfig`, `~/.local/bin`, systemd user units, autostart, fish config, LaunchAgents).
 */
export type PathFlag =
  | 'outside_workspace'
  | 'git_internal'
  | 'dotenv'
  | 'symlink_escape'
  | 'exec_config'
  | 'shell_startup';

/** What the workspace says about one path (Task 7). */
export type PathVerdict =
  | { ok: true; input: string; abs: string; real: string; inside: boolean; flags: PathFlag[] }
  | { ok: false; reason: 'protected' | 'invalid'; message: string };

/** The part of an `lstat` result that identifies a file (number or bigint stats both fit). */
export interface FileIdentity {
  dev: number | bigint;
  ino: number | bigint;
  nlink: number | bigint;
}

/**
 * What the loop and the tools need of the workspace; Task 7's `Workspace` class implements it.
 *
 * Tree walkers (list_dir, glob, grep) do NOT call `resolve` per file: they `await prepare()` once, then skip a
 * directory when `isProtectedPath(dir)` is true and a file when `isProtectedFile(file, lstat)` is true, and open
 * files only through `openRegularRead`. All three members are required, so an implementation that forgets one is a
 * compile error and not a silent fail-open.
 */
export interface WorkspaceLike {
  readonly root: string;
  resolve(input: string, access: 'read' | 'write'): Promise<PathVerdict>;
  /** Refresh where the protected locations really are and the hard-link table. Await once at the start of a walk. */
  prepare(): Promise<void>;
  /** Synchronous, no I/O: is this REAL path in a protected location? Do not descend into it / do not read it. */
  isProtectedPath(real: string): boolean;
  /**
   * Synchronous, no I/O: path rules plus hard-link identity (from the table `prepare()` built). Pass the `lstat`
   * the walker already has. A file with several links that cannot be ruled out is reported as protected.
   */
  isProtectedFile(real: string, st: FileIdentity): boolean;
}

/**
 * Called by the loop once per turn, after `turn_started` and before anything of the turn enters the history, so
 * that the journal behind `/undo` knows which turn the writes belong to. A failure ends the turn with an
 * `error` (`hook_failed`) and changes nothing: no write may happen that `/undo` could not revert.
 * Task 13's `Checkpointer` implements this next to `CheckpointHook`.
 */
export interface TurnCheckpoint {
  beginTurn(turn: number): void | Promise<void>;
  /**
   * The hook a tool call of turn `turn` must use (`ToolContext.checkpoint` of that call). A write is journaled under
   * THIS turn even when it happens late, after the next `beginTurn` (a tool that was abandoned after an abort).
   * When absent, the loop hands the tools `AgentDeps.context.checkpoint` unchanged. A throw makes the call fail
   * without running the tool.
   */
  hookFor?(turn: number, toolCallId: string): CheckpointHook;
  /**
   * The turn is over, whatever ended it (done, error, abort, a checkpoint that could not begin). Called once per
   * `beginTurn` attempt, before `turn_completed` is emitted, and must not throw (a throw is ignored). Until then
   * `/undo` must not act on the turn: it is still running.
   */
  endTurn?(turn: number): void;
}

/** Task 13 implements this (the journal behind `/undo`). */
export interface CheckpointHook {
  beforeWrite(realPath: string): Promise<void>;
  afterWrite(realPath: string): Promise<void>;
  noteDirCreated(realPath: string): void;
  noteShell(): void;
}

/** Task 10: which variables a child process may inherit besides the built-in allow list. */
export interface ChildEnvPolicy {
  passthrough: string[];
}

/** One line of the session log (Task 12 writes it; the loop only produces the records). */
export type SessionRecord =
  | {
      type: 'header';
      v: 1;
      id: string;
      cwd: string;
      createdAt: string;
      route: string;
      approval: string;
      cliVersion: string;
    }
  | { type: 'message'; turn: number; ts: string; message: ChatMessage }
  | {
      type: 'approval';
      turn: number;
      toolCallId: string;
      /** 'unavailable': nobody could be asked (`-p`, an internal limit): not a person's rejection */
      decision: 'approve' | 'reject' | 'approve_always' | 'denied' | 'unavailable';
      mode: string;
    }
  | {
      type: 'usage';
      turn: number;
      promptTokens: number;
      completionTokens: number;
      estimated: boolean;
    }
  | {
      /**
       * The history was shortened. `summary` (method 'summary') is the state the new first message was written from
       * and `boundary` the random value its fence was written with (a replay writes the same bytes again).
       * `coversThroughSeq`, `keepSeqs` and `elideSeqs` count `message` records of this log from 1 (a summary message
       * has no number): the messages up to and including `coversThroughSeq` are replaced, except those in
       * `keepSeqs` (the pinned request of the turn); `elideSeqs` are the tool results whose bodies were cut. They
       * are absent when the loop did not know where its messages came from (a history it was handed): a replay
       * then cannot place the compaction and must say so. `usage` is what the summariser call cost (zero for
       * elision); it has no separate `usage` record.
       */
      type: 'compaction';
      turn: number;
      ts: string;
      method: 'summary' | 'elision';
      summary?: SummaryState;
      boundary?: string;
      coversThroughSeq?: number;
      keepSeqs?: number[];
      elideSeqs?: number[];
      /**
       * How many `message` records the log held when this record was written (the highest number a seq can have
       * here). A replay that counts a different number is reading a log that lost, repeated or reordered lines, and
       * does not trust the seqs above.
       */
      messageCount?: number;
      usage: { promptTokens: number; completionTokens: number; estimated: boolean };
    }
  | { type: 'undo'; turn: number; ts: string }
  | { type: 'event'; turn: number; kind: 'shell_ran' | 'interrupted'; ts: string };

export interface SessionSink {
  append(rec: SessionRecord): void;
}

// ---------------------------------------------------------------- tools

export type ToolKind = 'read' | 'write' | 'exec' | 'network';

export interface ActionSummary {
  summary: string;
  paths: string[];
  command?: string;
  diff?: string;
  /** What the tool looked at when it described the action (a content hash); handed back to `run`. */
  fingerprint?: string;
  /**
   * True when `diff` / `summary` do NOT show everything the action will do (a diff cut at its line bound, lines
   * cut at 200 characters, a path whose content was deliberately not read before approval). The permission gate
   * must ask a person (it may not auto-approve such an action), and the approval screen must say so.
   */
  previewIncomplete?: boolean;
}

export interface ToolOutput {
  content: string;
  isError?: boolean;
}

export interface ToolContext {
  workspace: WorkspaceLike;
  /** Aborted when the turn is aborted or its wall-clock budget is spent. A tool must stop promptly. */
  signal: AbortSignal;
  cwd: string;
  checkpoint: CheckpointHook;
  limits: Limits;
  env: ChildEnvPolicy;
  /** `ActionSummary.fingerprint` of the call being run. */
  fingerprint?: string;
  /** The turn this call belongs to (the number `AgentState.turn` had when it started). */
  turn: number;
  /** The id of the tool call (unique for the session, see the event contract). */
  toolCallId: string;
  /** Who the shell commands of this session belong to (`killShellGroupsOf`). Set once, by the composition root. */
  shellOwner?: object;
  /**
   * What `generate_image` / `generate_video` need: the relay's media client, the limits and the ledger of money. Set by
   * the composition root only when `[media] enabled`; the permission engine never reads it.
   */
  media?: MediaPort;
  /** The mark of this host (`shell/marker.ts`): put in the environment of every shell command. Not a secret. */
  childMark?: string;
  /**
   * The shell sandbox of this session (`[sandbox]` of cli.toml), decided ONCE at start-up by the composition root.
   * `status` is what is said about it (to the person approving and to the model); `resolved` is what a command is
   * run through: set only when the plan is to sandbox. `mode` `required` with no `resolved`: no command runs.
   * `auto` / `off` with no `resolved`: the command runs as before and says so. Not set: as `off`, silently.
   * The permission engine never reads it.
   */
  sandbox?: {
    status: SandboxStatus;
    mode: 'off' | 'auto' | 'required';
    resolved?: ResolvedSandbox;
  };
}

/** `Tool.parse` throws this for arguments it refuses. The message must be short and safe to show the model. */
export class ToolArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolArgError';
  }
}

export interface Tool<A = unknown> {
  name: string;
  description: string;
  /** JSON Schema of the arguments object. */
  parameters: Record<string, unknown>;
  kind: ToolKind;
  /** How far the result can be trusted. Taking in an `external` result taints the session. */
  trust: 'local' | 'external';
  /**
   * `true`: the permission engine always asks a person, whatever the mode (`full-auto` included), the rules
   * (an allow rule, a trusted project) and any earlier approval; "always allow" is never offered. Only a deny is
   * stronger. Any value but the boolean `true` counts as false. For tools whose effect the rules cannot judge
   * (MCP tools, generated media).
   */
  alwaysAsk?: boolean;
  /** Throws ToolArgError for arguments it does not accept. */
  parse(args: unknown): A;
  /** No side effects. The input of the approval screen and of the permission decision. */
  describe(args: A, ctx: ToolContext): Promise<ActionSummary>;
  run(args: A, ctx: ToolContext): Promise<ToolOutput>;
}

// ---------------------------------------------------------------- permissions

export type Decision =
  | { kind: 'allow' }
  | { kind: 'ask'; reason: string; canRemember: boolean }
  | { kind: 'deny'; reason: string };

export interface PlannedCall {
  call: ToolCall;
  tool: Tool;
  args: unknown;
  summary: ActionSummary;
  /** One verdict per `summary.paths` entry, resolved by the loop through `WorkspaceLike.resolve`. */
  verdicts: PathVerdict[];
}

export interface PermissionGate {
  decide(p: PlannedCall, state: Readonly<AgentState>): Decision;
  remember(p: PlannedCall): void;
}

export type ApprovalDecision = 'approve' | 'reject' | 'approve_always';

/**
 * An approver throws this when it could not ASK (an internal limit, an id it could not make, a queue that is full), as
 * opposed to a person who said no. The call is not run either way, but the model is not told "the user rejected it":
 * nobody was asked. The message is for the log of the approver only; the model never sees it.
 */
export class ApprovalUnavailableError extends Error {
  constructor(message = 'the approval could not be asked') {
    super(message);
    this.name = 'ApprovalUnavailableError';
  }
}

/**
 * An approver throws this when nobody is there to be asked (`-p`, `exec`: no terminal, no client). Nothing was decided
 * by a person and nothing is wrong with the tool, so the model is told exactly that, in fixed words (not "the user
 * rejected it", which would be false, and not a fault of the tool or of an MCP server behind it).
 */
export class ApprovalNonInteractiveError extends ApprovalUnavailableError {
  constructor(message = 'nobody can be asked: the session is non-interactive') {
    super(message);
    this.name = 'ApprovalNonInteractiveError';
  }
}

export interface Approver {
  request(
    req: {
      id: string;
      tool: string;
      /** Escaped for display, redacted and capped: show as is (see the event contract at the top). */
      summary: ActionSummary;
      reason: string;
      canRemember: boolean;
      /** Hidden or control characters that were escaped in `summary` and `reason`; > 0 deserves a banner. */
      hazards: number;
      /** Non-ASCII characters left as they are (homoglyph warning). */
      nonAscii: number;
    },
    signal: AbortSignal,
  ): Promise<ApprovalDecision>;
}

// ---------------------------------------------------------------- events and state

/**
 * Why a turn ended.
 *  - complete: the model answered without asking for more tools.
 *  - max_tool_calls: the per-turn tool call limit was reached; the calls over the limit were answered "skipped".
 *  - budget: the session token budget or the turn's wall-clock budget is spent (`detail` says which).
 *  - aborted: the caller aborted.
 *  - error: the model call failed (after its one retry), or the loop itself broke. An `error` event came first.
 */
export type StopReason = 'complete' | 'max_tool_calls' | 'budget' | 'aborted' | 'error';

/**
 * The cause behind `turn_completed.detail`, as a code (see the event contract).
 *  - output_limit: the model reached its output limit; the answer is cut off (stopReason complete)
 *  - content_filter: the provider withheld the answer (stopReason complete)
 *  - tool_call_limit: the per-turn tool call limit was reached (max_tool_calls)
 *  - token_budget: the session token budget is used up (budget)
 *  - wall_clock: the turn's wall-clock limit was reached (budget)
 *  - log_broken: the session log could not be written (error)
 *  - checkpoint_failed: the undo checkpoint of the turn could not be made (error)
 *  - context_full: the conversation no longer fits the model's context and compaction could not help (budget).
 *    The turn ends with stopReason 'budget' and NO `error` event: a terminal consumer would hide the stop.
 */
export const DETAIL_CODES = [
  'output_limit',
  'content_filter',
  'tool_call_limit',
  'token_budget',
  'wall_clock',
  'log_broken',
  'checkpoint_failed',
  'context_full',
] as const;
export type DetailCode = (typeof DETAIL_CODES)[number];

export type AgentEvent =
  | { type: 'turn_started'; turn: number }
  | { type: 'relay_meta'; meta: RelayMeta }
  | { type: 'message_delta'; text: string }
  | {
      type: 'assistant_message';
      text: string;
      /** The model call was cut short (abort or error); the text is what had arrived. */
      partial?: true;
    }
  | { type: 'tool_proposed'; id: string; tool: string; summary: ActionSummary }
  | {
      type: 'approval_requested';
      id: string;
      tool: string;
      summary: ActionSummary;
      reason: string;
      /** "Always allow" may be offered (the gate can remember this kind of call). */
      canRemember: boolean;
      hazards: number;
      nonAscii: number;
    }
  | {
      type: 'approval_resolved';
      id: string;
      decision: 'approve' | 'reject' | 'approve_always' | 'denied';
    }
  | { type: 'tool_completed'; id: string; tool: string; isError: boolean; preview: string }
  | { type: 'retrying'; reason: string }
  | {
      /** A compaction begins (see the event contract). `beforeTokens` is an estimate of the next request. */
      type: 'compaction_started';
      reason: CompactionReason;
      beforeTokens: number;
    }
  | {
      type: 'compaction_completed';
      reason: CompactionReason;
      /** 'summary': old messages were replaced by a summary; 'elision': old tool result bodies were cut. */
      method: 'summary' | 'elision';
      beforeTokens: number;
      afterTokens: number;
      /** Messages that are gone (summary) or whose body was cut (elision). */
      replacedMessages: number;
      /** The generation of the summary in use after this (0: none). */
      generation: number;
      /** What the summariser call cost (zero for elision); it is already part of `turn_completed.usage`. */
      usage: Usage;
    }
  | {
      type: 'compaction_failed';
      reason: CompactionReason;
      code: CompactionFailCode;
      /** A fixed sentence for people (English): never text of the summariser or of an error. */
      message: string;
      fallback: 'continued' | 'elided' | 'stopped';
      /**
       * What the summariser call cost, when a call was made and paid for although its result was not used (an invalid
       * summary, a record the log could not take). Absent when no call reached the model. Like
       * `compaction_completed.usage` it is already part of `turn_completed.usage`.
       */
      usage?: Usage;
    }
  | {
      type: 'turn_completed';
      turn: number;
      stopReason: StopReason;
      /** Tokens used by this turn's model calls. `estimated` is set when any figure was estimated. */
      usage: Usage;
      /** Tool calls counted against the per-turn limit: run or refused, not those skipped because of the limit. */
      toolCalls: number;
      /** Of those, how many were not run because of a policy deny, a rejection, bad arguments or an unknown tool. */
      deniedCount: number;
      /** A short, safe explanation for the stop (limit reached, answer cut off, ...). For people: never parse it. */
      detail?: string;
      /** Why `detail` is there, as a code. Present exactly when `detail` is. */
      detailCode?: DetailCode;
      /** Compactions that succeeded in this turn (summary or elision). Absent when there were none. */
      compactions?: number;
      /** How many times the consumer's `emit` threw during this turn. Absent when it never did. */
      consumerErrors?: number;
    }
  | {
      type: 'error';
      message: string;
      /** Machine-readable cause, so a consumer can localise. */
      code: LoopErrorCode;
      /** True when the relay may already have received (and billed) the request. */
      outcomeUnknown?: boolean;
      /**
       * The HTTP status of a `relay_http` error (the relay refused the request). Absent for every other error.
       * A consumer that must tell a 401 from a 429 uses this, never the wording of `message`.
       */
      httpStatus?: number;
    };

/**
 * Why an `error` event was emitted.
 *  - stream_*: the answer stream of the model broke (`stream_incomplete`: it ended in an error or without `done`;
 *    `stream_total_timeout`: it went on for longer than the total time allowed, even though bytes kept coming)
 *  - relay_http / relay_network: the relay refused the request / could not be reached
 *  - session_log: the session log could not be written; the turn stops and the session takes no further turns
 *  - hook_failed: `AgentDeps.checkpoint.beginTurn` failed; the turn did not start
 *  - internal: a bug or an unexpected exception in a dependency
 */
export const LOOP_ERROR_CODES = [
  'stream_dropped',
  'stream_idle',
  'stream_first_byte',
  'stream_invalid',
  'stream_too_large',
  'stream_incomplete',
  'stream_total_timeout',
  'relay_http',
  'relay_network',
  'session_log',
  'hook_failed',
  'internal',
] as const;
export type LoopErrorCode = (typeof LOOP_ERROR_CODES)[number];

/** Why a compaction was started: the size trigger, the user's /compact, or a refusal of the model as too big. */
export type CompactionReason = 'auto' | 'manual' | 'overflow';

/**
 * Why a compaction did not happen: what `compactHistory` reports, plus the cases of the loop around it.
 *  - disabled: compaction is switched off or not set up
 *  - budget: the session token budget is too small for the summariser call
 *  - log_failed: the session log could not take the record, so nothing was changed
 *  - context_full: after everything, the history still does not fit
 */
export type CompactionFailCode =
  | 'nothing_to_compact'
  | 'summarizer_failed'
  | 'summarizer_timeout'
  | 'summary_invalid'
  | 'summary_ineffective'
  | 'aborted'
  | 'disabled'
  | 'budget'
  | 'log_failed'
  | 'context_full';

/** The bookkeeping of compaction that lives next to the history (all of it is optional and rebuilt on resume). */
export interface CompactionBook {
  /** The estimate of the next request when a compaction last failed: no automatic retry before it has grown. */
  failedAtTokens?: number;
  /** The estimate after the last compaction. */
  lastAtTokens?: number;
  /** Automatic compactions attempted in the turn in progress (reset at the start of every turn). */
  auto: number;
}

/**
 * Where each history message came from, parallel to `AgentState.history`: `seqs[i]` is the number of its `message`
 * record in the session log (counted from 1; 0 for a summary message, which has no record) and `turns[i]` the turn
 * it belongs to. It is kept by the loop when it built the whole history itself (a session that started empty); a
 * session that was loaded sets it from the log (Task 6) or leaves it out, and then the compaction record names no
 * messages.
 */
export interface HistoryTrace {
  nextSeq: number;
  seqs: number[];
  turns: number[];
}

export interface AgentState {
  /** The conversation without the system prompt. Always a valid message list between two calls of `runTurn`. */
  history: ChatMessage[];
  /** Number of the last turn started. */
  turn: number;
  totalTokens: number;
  /** An `external` tool result is in the history: automatic permission is downgraded to ask. */
  tainted: boolean;
  /** The summary the history starts with, when it has been compacted. */
  summary?: SummaryState;
  compaction?: CompactionBook;
  trace?: HistoryTrace;
}

export interface AgentDeps {
  backend: ChatBackend;
  model: string;
  tools: ToolRegistry;
  gate: PermissionGate;
  approver: Approver;
  limits: Limits;
  /** Applied to everything that enters the history or an event. Must be the session's redactor. */
  redact: Redactor;
  systemPrompt: string;
  context: Omit<ToolContext, 'signal' | 'fingerprint' | 'turn' | 'toolCallId'>;
  sink?: SessionSink;
  /** The current approval mode, for the session's approval records. */
  approvalMode?: () => string;
  /** For timestamps in session records (tests). */
  now?: () => Date;
  /** Task 13's journal: told which turn begins, before anything of the turn is stored. */
  checkpoint?: TurnCheckpoint;
  /** Told when the consumer's `emit` throws (the turn goes on). Must not throw itself; if it does, that is ignored. */
  onConsumerError?: (error: unknown, event: AgentEvent) => void;
  /** Context compaction. Absent: the history is never compacted (a request that is too big is an error). */
  compaction?: { settings: ContextSettings };
}

// ---------------------------------------------------------------- what went wrong with a model call

/** How a model call failed, as far as the loop can tell. Built by `classifyBackendError`. */
export type BackendFailure =
  | { kind: 'http'; status: number; type: string; attempts?: { target: string; class: string }[] }
  | {
      kind: 'interrupted';
      reason: 'dropped' | 'idle' | 'first_byte' | 'invalid_data' | 'too_large' | 'total_timeout';
      partialText: string;
    }
  | { kind: 'network'; code?: string; outcomeUnknown: boolean };

type InterruptedReason = Extract<BackendFailure, { kind: 'interrupted' }>['reason'];
const INTERRUPTED_REASONS: readonly InterruptedReason[] = [
  'dropped',
  'idle',
  'first_byte',
  'invalid_data',
  'too_large',
  'total_timeout',
];

/** The most attempts read from a relay error; the same cap as relay-client's `isContextOverflow` (1000). */
const MAX_ATTEMPTS_KEPT = 1000;

/** The value of an own DATA property: no getter runs, nothing is looked up on the prototype chain. */
function ownValue(o: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(o, key);
  return d !== undefined && 'value' in d ? d.value : undefined;
}

/** The text of an error object (an own data property), or '' when there is none. */
export function backendErrorMessage(e: unknown): string {
  try {
    if (typeof e !== 'object' || e === null) return '';
    const m = ownValue(e, 'message');
    return typeof m === 'string' ? m : '';
  } catch {
    return '';
  }
}

function readAttempts(v: unknown): { target: string; class: string }[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_ATTEMPTS_KEPT) return undefined;
  const out: { target: string; class: string }[] = [];
  for (const a of v as unknown[]) {
    if (typeof a !== 'object' || a === null) return undefined;
    const target = ownValue(a, 'target');
    const cls = ownValue(a, 'class');
    if (typeof target !== 'string' || typeof cls !== 'string') return undefined;
    out.push({ target, class: cls });
  }
  return out;
}

/**
 * Recognises the errors of `@frapto/relay-client` by their SHAPE: a `name` and the fields of the type, all read as
 * own data properties. Never `instanceof` (it is false for an error made by a second copy of the package, which a
 * bundle or a linked workspace can produce) and never anything but an exception: the model's text and a tool's
 * output do not reach this function. An object whose name matches but whose fields do not is not classified.
 * Optional fields that are malformed are left out; they do not change what the error is.
 */
export function classifyBackendError(e: unknown): BackendFailure | undefined {
  try {
    if (typeof e !== 'object' || e === null) return undefined;
    const name = ownValue(e, 'name');
    if (name === 'RelayHttpError') {
      const status = ownValue(e, 'status');
      const type = ownValue(e, 'type');
      if (typeof status !== 'number' || !Number.isInteger(status) || typeof type !== 'string')
        return undefined;
      const attempts = readAttempts(ownValue(e, 'attempts'));
      return { kind: 'http', status, type, ...(attempts !== undefined ? { attempts } : {}) };
    }
    if (name === 'StreamInterrupted') {
      const reason = ownValue(e, 'reason');
      const partialText = ownValue(e, 'partialText');
      if (typeof reason !== 'string' || typeof partialText !== 'string') return undefined;
      const known = INTERRUPTED_REASONS.find((r) => r === reason);
      return known === undefined ? undefined : { kind: 'interrupted', reason: known, partialText };
    }
    if (name === 'RelayNetworkError') {
      const outcomeUnknown = ownValue(e, 'outcomeUnknown');
      if (typeof outcomeUnknown !== 'boolean') return undefined;
      const code = ownValue(e, 'code');
      return { kind: 'network', ...(typeof code === 'string' ? { code } : {}), outcomeUnknown };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- shell sandbox (shell/sandbox.ts)

export type SandboxKind = 'bubblewrap' | 'seatbelt';
export type SandboxReason =
  'unsupported_os' | 'tool_missing' | 'self_test_failed' | 'profile_refused';
/**
 * What the sandbox can honestly be said to do. `active` only after the self-test (a canary write outside the
 * workspace that must fail, one inside that must work) passed on this machine; `network` there says the
 * self-test also saw the network cut (Linux; on macOS the network cut is not checked and this is false).
 * `unixSockets` is always false: path-based unix sockets outside the hidden directories (/run, /tmp, the docker
 * and containerd directories, the configured hide list) stay reachable even with the network cut.
 */
export type SandboxStatus =
  | { state: 'off' }
  | { state: 'active'; kind: SandboxKind; network: boolean; unixSockets: false }
  | { state: 'unavailable'; reason: SandboxReason };
