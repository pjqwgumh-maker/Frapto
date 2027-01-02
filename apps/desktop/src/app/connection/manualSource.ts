// SPDX-License-Identifier: Apache-2.0
import { Secret, type ConnectionInfo } from '@frapto/api-client';
import { parseLoopbackUrl, SourceError, type ManualSource } from './source';

/**
 * A fixed string inside the web-mode form. `vite build` without `VITE_WEB_MODE=1` compiles this whole file
 * out (defaultSource.ts), and `check-dist.mjs` fails the bundle if the string is still there.
 */
export const MANUAL_SOURCE_MARK = 'frapto:web-mode-manual-connection';

/**
 * Web mode (development and E2E): the person types the address and token. They live in this closure and
 * nowhere else: not storage, not the URL. `read()` cannot learn a new token by itself, so it returns the
 * same one and a 401 after it ends in `auth_failed`. It never starts anything.
 */
export function manualSource(): ManualSource {
  let info: ConnectionInfo | undefined;
  return {
    kind: 'manual',
    mark: MANUAL_SOURCE_MARK,
    read: () => (info ? Promise.resolve(info) : Promise.reject(new SourceError('not_found'))),
    lastUrl: () => info?.baseUrl,
    set(url, token) {
      const parsed = parseLoopbackUrl(url);
      if (!parsed.ok) return parsed;
      if (token.trim() === '') return { ok: false, reason: 'token' };
      info = {
        baseUrl: parsed.baseUrl,
        token: new Secret(token.trim()),
        mode: 'attached',
        owned: false,
      };
      return { ok: true };
    },
  };
}
