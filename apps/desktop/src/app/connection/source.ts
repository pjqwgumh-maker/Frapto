// SPDX-License-Identifier: Apache-2.0
import type { ConnectionInfo } from '@frapto/api-client';

// What a connection source is, and the parts every source shares. Kept apart from manualSource.ts so that
// the web-mode form can be compiled out of a production bundle (see defaultSource.ts and check-dist.mjs):
// nothing here may mention the form.

/**
 * The only reasons a source gives for a failure. The first four are the codes of the Rust commands
 * (`not_found`, `auth`, `start_failed`, `timeout`); `invalid` (Rust answered, but not with a usable
 * connection) and `unavailable` (anything else) are made on this side. No text of the original failure is
 * kept: an invoke error can carry a path, an address or a token.
 */
export const SOURCE_ERROR_CODES = [
  'not_found',
  'auth',
  'start_failed',
  'timeout',
  'invalid',
  'unavailable',
] as const;
export type SourceErrorCode = (typeof SOURCE_ERROR_CODES)[number];

export class SourceError extends Error {
  readonly code: SourceErrorCode;
  constructor(code: SourceErrorCode) {
    super(`relay connection: ${code}`);
    this.name = 'SourceError';
    this.code = code;
  }
}

/**
 * Where the connection details come from. `read()` asks afresh every time (a rotated token, a relay
 * restarted on another port). `start()` exists only where the app may launch the bundled relay.
 * `none`: a plain browser without web mode, where nothing can be found.
 */
export interface ConnectionSource {
  kind: 'tauri' | 'manual' | 'none';
  read(): Promise<ConnectionInfo>;
  start?(): Promise<ConnectionInfo>;
}

export type LoopbackResult =
  | { ok: true; baseUrl: string }
  | { ok: false; reason: 'invalid' | 'scheme' | 'ipv6' | 'host' | 'credentials' | 'query' };

const LOOPBACK = new Set(['127.0.0.1', 'localhost']);

/**
 * Only an http address of this machine is accepted: 127.0.0.1 or localhost. Those are the only origins the
 * page's content security policy lets it call (csp.ts), so `https://` and `[::1]` are refused with their own
 * reason rather than accepted and then blocked by the WebView. Reasons are fixed codes, never the entered
 * text: the field may hold something sensitive.
 */
export function parseLoopbackUrl(input: string): LoopbackResult {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (u.protocol !== 'http:') return { ok: false, reason: 'scheme' };
  if (u.username !== '' || u.password !== '') return { ok: false, reason: 'credentials' };
  if (u.hostname === '[::1]') return { ok: false, reason: 'ipv6' };
  if (!LOOPBACK.has(u.hostname)) return { ok: false, reason: 'host' };
  if (u.search !== '' || u.hash !== '') return { ok: false, reason: 'query' };
  return { ok: true, baseUrl: u.origin };
}

export type ManualResult = { ok: true } | { ok: false; reason: string };

/** Web mode (development and E2E) only: the person types the address and token. */
export interface ManualSource extends ConnectionSource {
  kind: 'manual';
  /** A fixed string that check-dist looks for: a production bundle must not contain it. */
  readonly mark: string;
  set(url: string, token: string): ManualResult;
  /** The last accepted address (never the token), so a gate can offer it again. */
  lastUrl(): string | undefined;
}

export function isManualSource(s: ConnectionSource): s is ManualSource {
  return s.kind === 'manual' && 'set' in s;
}
