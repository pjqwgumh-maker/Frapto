// SPDX-License-Identifier: Apache-2.0
//
// What the screen needs from the running agent, as an interface: the App never touches compose, the loop or the file
// system directly. `createHost` (host-runtime.ts) implements it over a real Runtime; tests implement it with a script.
import type {
  AgentEvent,
  ApprovalDecision,
  ApprovalMode,
  Approver,
  Display,
  ManualResult,
  McpServerStatus,
  SandboxStatus,
} from '@frapto/agent-core';
import type { Translator } from '../messages/index.ts';
import type { UndoOutcome } from '../undo.ts';
import type { TrustOffer } from './trust-offers.ts';

export type ApprovalRequest = Parameters<Approver['request']>[0];

/** What answers the loop's approval requests. Absent: every request is rejected. */
export type ApprovalHandler = (
  req: ApprovalRequest,
  signal: AbortSignal,
) => Promise<ApprovalDecision>;

export interface SessionListing {
  id: string;
  createdAt: string;
  preview: string;
}

export interface HostStatus {
  sessionId?: string;
  undo: boolean;
  relay?: string;
  project: { trusted: boolean; ignoredAllowCount: number };
  userRules: number;
  tainted: boolean;
  /** The shell sandbox the session was composed with (decided once at start). */
  sandbox: { status: SandboxStatus; mode: 'off' | 'auto' | 'required' };
  /** The MCP servers as the manager sees them now (empty: none is configured). Names and states only. */
  mcp: readonly McpServerStatus[];
  /** What /status says about the context: a rough size, the window it is held to, and what compaction has done. */
  context: {
    /** What the next request would weigh (the loop's own estimate), in tokens. */
    estimatedTokens: number;
    windowTokens: number;
    /** False: `window_tokens` is not in cli.toml, so the window is the built-in guess. */
    windowSet: boolean;
    /** How many summaries the conversation has been through (0: none). */
    generation: number;
    autoCompact: boolean;
  };
}

export interface UndoPrompts {
  confirm: (req: { path: string; flags: readonly string[] }) => Promise<boolean>;
  restoreOutside: (req: { path: string; flags: readonly string[] }) => Promise<boolean>;
}

export interface TuiHost {
  readonly version: string;
  /** The project directory, for the welcome line. */
  readonly cwd: string;
  readonly t: Translator;
  readonly display: Display;
  readonly initial: {
    mode: ApprovalMode;
    route: string;
    warnings: readonly string[];
    sessionId?: string;
    resumed?: { messages: number };
  };
  /** One turn. Resolves when it has ended (the events say how). Never rejects. */
  run(prompt: string, signal: AbortSignal, emit: (e: AgentEvent) => void): Promise<void>;
  /**
   * `/compact`: one summary of the idle conversation. Not a turn. The events (`compaction_*`) go to `emit`; the
   * result says what happened (`busy` when a turn is running: nothing is done). `signal` aborts it, leaving the
   * history as it was. Never rejects for an ordinary failure.
   */
  compact(
    focus: string | undefined,
    signal: AbortSignal,
    emit: (e: AgentEvent) => void,
  ): Promise<ManualResult>;
  undo(prompts: UndoPrompts): Promise<UndoOutcome>;
  setMode(mode: ApprovalMode): void;
  setRoute(route: string): void;
  /** A fresh session (history, taint and journal are new). Resolves with the lines to show. */
  newSession(): Promise<{ sessionId?: string; warnings: string[] }>;
  listSessions(): Promise<SessionListing[]>;
  resume(id: string): Promise<{ sessionId?: string; warnings: string[]; messages: number }>;
  status(): HostStatus;
  /**
   * Told when the MCP servers change state (`{}`: look at `status().mcp` again) and when something is to be said about
   * them after the start (`{ warning }`: a late start problem, a tool blocked after a reconnect). Returns the way to
   * stop. Optional: a host without MCP never calls it.
   */
  onMcp?(cb: (e: { warning?: string }) => void): () => void;
  /** What the project asked to be trusted with (project permission rules, instructions); empty when nothing waits. */
  trustOffers(): TrustOffer[];
  /**
   * Records trust for the offers that wait and opens the session again with them in effect (the same session when
   * it has one). Resolves with the lines to show; rejects when it could not.
   */
  trust(): Promise<{ sessionId?: string; warnings: string[]; granted: number }>;
  /** The App registers who answers approvals (and removes itself on unmount). */
  attachApprover(handler: ApprovalHandler | undefined): void;
  /** Closes the session files and stops running commands. Idempotent. */
  dispose(): void;
}
