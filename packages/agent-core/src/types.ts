// SPDX-License-Identifier: Apache-2.0
//
// The vocabulary of the agent: tools, permissions, the events a turn emits and the state it works on.
// Nothing in this file touches the screen, the network or the file system.
//
// `Workspace`, `CheckpointHook`, `ChildEnvPolicy`, `PathVerdict` and `SessionSink` are only declared here
// (the loop needs their shape); Tasks 7, 10, 12 and 13 supply the implementations.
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
//     assistant_message?               the whole text of the model call (same text as the deltas)
//     ( tool_proposed                  EVERY tool call the model made gets exactly one of these ...
//       ( approval_requested?          ... only when a person has to decide
//         approval_resolved? )         ... also for a policy `deny` (decision 'denied', no request before it)
//       tool_completed )*              ... and exactly one of these, even when the call was never run
//                                      (unknown tool, bad arguments, denied, rejected, skipped, cancelled)
//   )*                                 a turn is a loop of model calls
//   error?                             only for stopReason 'error'; `code` is machine-readable
//   turn_completed                     ALWAYS the last event, exactly once, whatever happened
//
// Every string in an event is safe to show and to store: tool summaries and error texts have been through the
// redactor, deltas / previews / error messages also through the terminal sanitiser. No event ever carries a
// token or a key (the relay token never enters the loop at all). A consumer that wants to show a command or a
// diff on an approval screen should still pass it through `createDisplay(...).approval()`, which escapes
// hidden characters the redactor does not care about.
//
// Events are plain JSON-able data (no classes, functions or Dates), so the app-server can forward them as
// notifications unchanged. A consumer that throws from `emit` does not break the turn (its error is dropped).
// ---------------------------------------------------------------------------------------------------------

import type {
  ChatBackend,
  ChatMessage,
  RelayMeta,
  ToolCall,
  ToolSpec,
  Usage,
} from '@frapto/relay-client';
import type { Limits } from './limits.js';
import type { Redactor } from './redact.js';
import type { ToolRegistry } from './tools/registry.js';

export type { ChatBackend, ChatMessage, RelayMeta, ToolCall, ToolSpec, Usage };
export type { Limits };

// ---------------------------------------------------------------- declared here, implemented later

export type PathFlag = 'outside_workspace' | 'git_internal' | 'dotenv' | 'symlink_escape';

/** What the workspace says about one path (Task 7). */
export type PathVerdict =
  | { ok: true; input: string; abs: string; real: string; inside: boolean; flags: PathFlag[] }
  | { ok: false; reason: 'protected' | 'invalid'; message: string };

/** Task 7 implements this (`Workspace.open`). */
export interface Workspace {
  readonly root: string;
  resolve(input: string, access: 'read' | 'write'): Promise<PathVerdict>;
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
      decision: 'approve' | 'reject' | 'approve_always' | 'denied';
      mode: string;
    }
  | {
      type: 'usage';
      turn: number;
      promptTokens: number;
      completionTokens: number;
      estimated: boolean;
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
}

export interface ToolOutput {
  content: string;
  isError?: boolean;
}

export interface ToolContext {
  workspace: Workspace;
  /** Aborted when the turn is aborted or its wall-clock budget is spent. A tool must stop promptly. */
  signal: AbortSignal;
  cwd: string;
  checkpoint: CheckpointHook;
  limits: Limits;
  env: ChildEnvPolicy;
  /** `ActionSummary.fingerprint` of the call being run. */
  fingerprint?: string;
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
  /** One verdict per `summary.paths` entry, resolved by the loop through `Workspace.resolve`. */
  verdicts: PathVerdict[];
}

export interface PermissionGate {
  decide(p: PlannedCall, state: Readonly<AgentState>): Decision;
  remember(p: PlannedCall): void;
}

export type ApprovalDecision = 'approve' | 'reject' | 'approve_always';

export interface Approver {
  request(
    req: {
      id: string;
      tool: string;
      summary: ActionSummary;
      reason: string;
      canRemember: boolean;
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

export type AgentEvent =
  | { type: 'turn_started'; turn: number }
  | { type: 'relay_meta'; meta: RelayMeta }
  | { type: 'message_delta'; text: string }
  | { type: 'assistant_message'; text: string }
  | { type: 'tool_proposed'; id: string; tool: string; summary: ActionSummary }
  | {
      type: 'approval_requested';
      id: string;
      tool: string;
      summary: ActionSummary;
      reason: string;
    }
  | {
      type: 'approval_resolved';
      id: string;
      decision: 'approve' | 'reject' | 'approve_always' | 'denied';
    }
  | { type: 'tool_completed'; id: string; tool: string; isError: boolean; preview: string }
  | { type: 'retrying'; reason: string }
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
      /** A short, safe explanation for the stop (limit reached, answer cut off, ...). */
      detail?: string;
    }
  | {
      type: 'error';
      message: string;
      /**
       * Machine-readable cause, so a consumer can localise: `stream_dropped`, `stream_idle`, `stream_first_byte`,
       * `stream_invalid`, `stream_too_large`, `stream_incomplete`, `relay_http`, `relay_network`, `session_log`,
       * `internal`. `outcomeUnknown` is true when the relay may already have received (and billed) the request.
       */
      code: string;
      outcomeUnknown?: boolean;
    };

export interface AgentState {
  /** The conversation without the system prompt. Always a valid message list between two calls of `runTurn`. */
  history: ChatMessage[];
  /** Number of the last turn started. */
  turn: number;
  totalTokens: number;
  /** An `external` tool result is in the history: automatic permission is downgraded to ask. */
  tainted: boolean;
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
  context: Omit<ToolContext, 'signal' | 'fingerprint'>;
  sink?: SessionSink;
  /** The current approval mode, for the session's approval records. */
  approvalMode?: () => string;
  /** For timestamps in session records (tests). */
  now?: () => Date;
}
