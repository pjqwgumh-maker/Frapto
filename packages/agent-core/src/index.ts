// SPDX-License-Identifier: Apache-2.0
export * from './limits.js';
export { createDisplay, createDisplayStream } from './display.js';
export type { ApprovalText, Display, DisplayStream, DisplayStreamOptions } from './display.js';
export { createRedactor } from './redact.js';
export type { Redactor, SecretLike } from './redact.js';
export { capText } from './terminal.js';
export {
  estimateTokens,
  NO_REPLY_MARKER,
  pickBoundary,
  runTurn,
  TOOL_RESULT_END_OPEN,
  TOOL_RESULT_OPEN,
  UNTRUSTED_DATA_RULE,
  wrapToolResult,
} from './loop.js';
export { ToolRegistry } from './tools/registry.js';
export { readFileTool } from './tools/readFile.js';
export { listDirTool } from './tools/listDir.js';
export { globTool, compileGlob, globMatch, GlobError } from './tools/glob.js';
export type { GlobMatcher } from './tools/glob.js';
export { grepTool, createGrepTool } from './tools/grep.js';
export { writeFileTool } from './tools/writeFile.js';
export { editFileTool } from './tools/editFile.js';
export { makeDiff } from './tools/diff.js';
export { runCommandTool, RUN_COMMAND_MAX_BYTES } from './tools/runCommand.js';
export { generateImageTool } from './tools/generateImage.js';
export { generateVideoTool } from './tools/generateVideo.js';
export { createSessionSpend, sniffMedia, mediaFileName } from './tools/mediaCommon.js';
export type { MediaPort, SessionSpend } from './tools/mediaCommon.js';
export type { RunCommandArgs } from './tools/runCommand.js';
export { buildChildEnv } from './shell/env.js';
export {
  CHILD_MARK_VAR,
  isChildMark,
  markFromEnv,
  newChildMark,
  sweepOrphans,
} from './shell/marker.js';
export type { SweepOptions, SweepResult } from './shell/marker.js';
export {
  execShell,
  killActiveShellGroups,
  killShellGroupsOf,
  ShellSpawnError,
} from './shell/exec.js';
export type { ExecOptions, ExecResult, SandboxRun } from './shell/exec.js';
export {
  spawnServer,
  killServerGroupsOf,
  killActiveServerGroups,
  activeServerCount,
  ServerSpawnError,
  STDERR_KEEP_BYTES,
} from './shell/serverProcess.js';
export type {
  ServerSandbox,
  ServerSpawnCode,
  ServerSpawnOptions,
  ServerProcess,
  ServerExit,
} from './shell/serverProcess.js';
export {
  FsError,
  NotRegularFileError,
  PathChangedError,
  atomicWrite,
  describeFsError,
  isProbablyBinary,
  openRegularRead,
  sha256,
} from './tools/fsutil.js';
export { Workspace } from './workspace.js';
export type { WorkspaceOptions } from './workspace.js';
export { validateArgs } from './tools/schema.js';
export {
  ApprovalNonInteractiveError,
  ApprovalUnavailableError,
  classifyBackendError,
  DETAIL_CODES,
  LOOP_ERROR_CODES,
  ToolArgError,
} from './types.js';
export type {
  ActionSummary,
  AgentDeps,
  AgentEvent,
  AgentState,
  ApprovalDecision,
  Approver,
  BackendFailure,
  CheckpointHook,
  CompactionBook,
  CompactionFailCode,
  CompactionReason,
  HistoryTrace,
  FileIdentity,
  ChildEnvPolicy,
  Decision,
  DetailCode,
  LoopErrorCode,
  PathFlag,
  PathVerdict,
  PermissionGate,
  PlannedCall,
  SessionRecord,
  SessionSink,
  StopReason,
  Tool,
  ToolContext,
  ToolKind,
  ToolOutput,
  TurnCheckpoint,
  WorkspaceLike,
} from './types.js';
export { parseCommand, splitCommand, normalizeCommand } from './shell/split.js';
export type {
  UnsafeReason,
  ParsedCommand,
  ParsedSegment,
  ParsedWord,
  ParsedRedirect,
} from './shell/split.js';
export { parseRules, emptyRules, MAX_RULES } from './permissions/rules.js';
export type { Rule, RuleSet } from './permissions/rules.js';
export { BUILTIN_DENY, RISKY, SENSITIVE_NAMES } from './permissions/destructive.js';
export { PermissionEngine, APPROVAL_MODES, isApprovalMode } from './permissions/engine.js';
export type { ApprovalMode, AuditEntry, PermissionEngineOptions } from './permissions/engine.js';
export { openTrustStore, loadProjectRules, loadUserRules } from './permissions/trust.js';
export type { TrustStore } from './permissions/trust.js';
export { projectHash } from './session/projectHash.js';
export {
  SessionWriter,
  SessionError,
  SESSION_ID_RE,
  MAX_SESSION_FILE_BYTES,
  listSessions,
  loadSession,
} from './session/store.js';
export type { LoadedSession, SessionErrorCode } from './session/store.js';
export { repairHistory, trimHistory, INTERRUPTED_TEXT } from './session/history.js';
export * from './context/index.js';
export { isTurnInProgress } from './turnstate.js';
export { loadInstructions, instructionsTrustKey, MAX_INSTRUCTION_BYTES } from './instructions.js';
export type {
  InstructionsResult,
  ProjectInstructionFile,
  ProjectInstructionsOffer,
} from './instructions.js';
export { buildSystemPrompt } from './prompt.js';
export { Journal, JournalError, NOOP_CHECKPOINT, DEFAULT_JOURNAL_LIMITS } from './checkpoint.js';
export type {
  Checkpointer,
  ConflictReason,
  JournalErrorCode,
  JournalLimits,
  JournalOptions,
  UndoConflict,
  UndoOptions,
  UndoOutside,
  UndoReport,
  UndoResult,
} from './checkpoint.js';
export {
  DEFAULT_HIDDEN_HOME_PATHS,
  SANDBOX_TOOL_DIRS,
  bwrapArgv,
  detectSandbox,
  detectSandboxPinned,
  findSandboxTool,
  planSandbox,
  protectOverlays,
  refuseProfile,
  resolveSandbox,
  seatbeltArgv,
  seatbeltProfile,
  selfTest,
} from './shell/sandbox.js';
export type {
  DetectOptions,
  ResolveInput,
  ResolvedSandbox,
  SandboxPlan,
  SandboxProfile,
  SandboxSettings,
} from './shell/sandbox.js';
export type { SandboxKind, SandboxReason, SandboxStatus } from './types.js';
export { runProbe } from './shell/exec.js';
export type { ProbeResult } from './shell/exec.js';

// MCP client (Phase 3b-2): the manager of the session's servers, and what a tool needs of it.
export { McpManager } from './mcp/manager.js';
export type {
  McpFailure,
  McpLaunched,
  McpLauncher,
  McpManagerOptions,
  McpServerSpec,
  McpServerStatus,
  McpStartResult,
} from './mcp/manager.js';
export { McpError } from './mcp/peer.js';
export { makeMcpTool } from './mcp/tool.js';
export type { McpToolHost } from './mcp/tool.js';
