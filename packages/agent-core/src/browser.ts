// SPDX-License-Identifier: Apache-2.0
// The browser-safe entry of @frapto/agent-core (`@frapto/agent-core/browser`). Everything reachable from here
// must stay free of `node:*`, `Buffer`, `process`, fs/path and `@frapto/relay-client` (browser.test.ts scans
// the import graph; the desktop app's test bundles it). Add exports only after checking that.
export { CHARS_PER_TOKEN, estimateChars } from './limits.js';
export { createDisplay, createDisplayStream } from './display.js';
export type { Display, DisplayStream, DisplayStreamOptions } from './display.js';
export { createRedactor } from './redact.js';
export type { Redactor, SecretLike } from './redact.js';
export { capText } from './terminal.js';
export {
  TOOL_RESULT_END_OPEN,
  TOOL_RESULT_OPEN,
  pickBoundary,
  UNTRUSTED_DATA_RULE,
  wrapToolResult,
} from './untrusted.js';
