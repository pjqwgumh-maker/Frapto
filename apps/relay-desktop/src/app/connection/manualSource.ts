// SPDX-License-Identifier: Apache-2.0
import { Secret, type ConnectionInfo, type ConnectionSource } from '@frapto/api-client';

export type LoopbackResult =
  | { ok: true; baseUrl: string }
  | { ok: false; reason: 'invalid' | 'scheme' | 'ipv6' | 'host' | 'credentials' | 'query' };

const LOOPBACK = new Set(['127.0.0.1', 'localhost']);

/**
 * Only an http address of this machine is accepted: 127.0.0.1 or localhost. Those are the
 * only origins the page's content security policy lets it call, so `https://` and `[::1]`
 * are refused here with their own reason rather than accepted and then blocked by the webview. Reasons are fixed
 * codes, never the entered text: the field may hold something sensitive.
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

export interface ManualSource extends ConnectionSource {
  kind: 'manual';
  set(url: string, token: string): ManualResult;
  /** The last accepted address (never the token), so a token gate can offer it again. */
  lastUrl(): string | undefined;
}

/**
 * Web mode (development and E2E): the person types the address and token.
 * They live in this closure and nowhere else: not storage, not the URL.
 * `refresh()` cannot learn a new token by itself, so it returns the same one
 * and a 401 after it ends in `auth_failed`.
 */
export function manualSource(): ManualSource {
  let info: ConnectionInfo | undefined;
  const get = (): Promise<ConnectionInfo> =>
    info ? Promise.resolve(info) : Promise.reject(new Error('no connection details'));
  return {
    kind: 'manual',
    get,
    refresh: get,
    lastUrl: () => info?.baseUrl,
    set(url, token) {
      const parsed = parseLoopbackUrl(url);
      if (!parsed.ok) return parsed;
      if (token.trim() === '') return { ok: false, reason: 'token' };
      info = { baseUrl: parsed.baseUrl, token: new Secret(token.trim()) };
      return { ok: true };
    },
  };
}

export function isManualSource(s: ConnectionSource): s is ManualSource {
  return s.kind === 'manual' && 'set' in s;
}
