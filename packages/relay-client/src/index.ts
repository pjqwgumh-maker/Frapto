// SPDX-License-Identifier: Apache-2.0
export { dirFile, resolveDirs, type Dirs } from './dirs';
export { discoverRelay, type RelayConnection } from './discovery';
export { proxyFreeFetch } from './directFetch';
export {
  RelayUnavailableError,
  type RelayUnavailableDetail,
  type RelayUnavailableReason,
} from './errors';
export {
  createRelayBackend,
  DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  INVALID_TOOL_NAME,
  MAX_TIMER_MS,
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
export {
  isContextOverflow,
  RelayHttpError,
  RelayNetworkError,
  StreamInterrupted,
  type RelayAttempt,
} from './errors';
export {
  createMediaClient,
  FILE_ID,
  type JobStatus,
  type MediaClient,
  type MediaClientOptions,
  type VideoRequest,
} from './media';
