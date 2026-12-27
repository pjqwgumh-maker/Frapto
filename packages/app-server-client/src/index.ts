// SPDX-License-Identifier: Apache-2.0
// The TypeScript client of `frapto app-server`. This main entry is browser-safe: it imports no `node:` module
// (the boundary tests enforce it). What needs Node (spawning the server) lives behind `@frapto/app-server-client/node`.
// Frapto Desktop implements `Transport` over its sidecar (Rust side; UNVERIFIED) and uses the rest as it is.
export type { Transport, TransportCloseInfo } from './transport';
export { createMemoryTransportPair, type MemoryTransportOptions } from './memory';
export {
  AppServerClient,
  AppServerClientError,
  COMPACT_REQUEST_TIMEOUT_MS,
  UNDO_REQUEST_TIMEOUT_MS,
  type ApprovalDecision,
  type ApprovalMode,
  type ApprovalRequest,
  type CallOptions,
  type ClientErrorCode,
  type ClientOptions,
  type ClientStats,
  type CompactParams,
  type McpServerState,
  type SandboxState,
  type CompactionEvent,
  type ProtocolError,
  type ResumedSession,
  type ResumeSessionParams,
  type ServerCapabilities,
  type ServerInfo,
  type ServerLimits,
  type Session,
  type SessionEvent,
  type SessionEventMap,
  type SessionInfo,
  type StartSessionParams,
  type TranscriptItem,
  type Turn,
  type TurnCompleted,
  type UndoParams,
} from './client';
