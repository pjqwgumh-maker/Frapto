// SPDX-License-Identifier: Apache-2.0
// The one place the coding screen reaches the app-server client. Only the browser-safe main entry of
// @frapto/app-server-client is imported (ESLint and boundary.test.ts enforce it); the Tauri Transport comes
// in a later task. This stub exists so the client and the protocol are in the bundle graph that
// check-dist and chat-graph-bundle.test.mjs scan, before the UI uses them.
import { AppServerClient } from '@frapto/app-server-client';
import { MAX_SEND_TEXT_BYTES } from '@frapto/app-server-protocol';

export { AppServerClient, MAX_SEND_TEXT_BYTES };
