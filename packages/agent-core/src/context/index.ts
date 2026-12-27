// SPDX-License-Identifier: Apache-2.0
export { assembleCompacted, compactHistory } from './compact.js';
export type { CompactFailure, CompactOptions, CompactOutcome, CompactResult } from './compact.js';
export { elideToolResults, elisionStub } from './elide.js';
export type { ElisionResult } from './elide.js';
export { ContextMeter, estimateHistoryTokens, estimateMessageTokens } from './meter.js';
export {
  isSummaryMessage,
  makeSummaryMessage,
  parseSummaryMessage,
  parseToolResult,
  renderSummaryMessage,
  SUMMARY_END_OPEN,
  SUMMARY_OPEN,
  UNTRUSTED_SUMMARY_RULE,
} from './message.js';
export type { ParsedToolResult, SummaryState } from './message.js';
export { isSafeCut, isValidHistory, openCallsBefore, planCut } from './select.js';
export type { CutPlan } from './select.js';
export { defaultContextSettings, DEFAULT_WINDOW_TOKENS } from './settings.js';
export type { ContextSettings } from './settings.js';
export { shapeTranscript } from './shape.js';
export { buildSummarizerRequest, SUMMARIZER_SYSTEM_PROMPT, validateSummary } from './summarizer.js';
export type { SummaryRejection } from './summarizer.js';
export {
  compactAfterOverflow,
  compactBeforeCall,
  forgetContextObservation,
  meterOf,
  reservedTokens,
  runCompaction,
  withValidSettings,
} from './runtime.js';
export type { CompactionHost, ManualOptions, ManualResult, Verdict } from './runtime.js';
