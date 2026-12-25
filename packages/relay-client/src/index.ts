// SPDX-License-Identifier: Apache-2.0
export { dirFile, resolveDirs, type Dirs } from './dirs';
export { discoverRelay, type RelayConnection } from './discovery';
export {
  RelayUnavailableError,
  type RelayUnavailableDetail,
  type RelayUnavailableReason,
} from './errors';
export {
  createRelayBackend,
  DEFAULT_IDLE_TIMEOUT_MS,
  parseToolArguments,
  type ChatBackend,
  type ChatEvent,
  type ChatLimits,
  type ChatMessage,
  type ChatRequest,
  type ParsedToolArguments,
  type RelayBackendOptions,
  type RelayMeta,
  type ToolCall,
  type ToolSpec,
  type Usage,
} from './chat';
export { parseSse, SseLimitError, type SseLimits } from './sse';
export { RelayHttpError, RelayNetworkError, StreamInterrupted, type RelayAttempt } from './errors';
