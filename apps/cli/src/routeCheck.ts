// SPDX-License-Identifier: Apache-2.0
//
// A best-effort look at whether the relay knows the route that `[context] summarizer_route` names. The relay lists
// route names and provider/model ids on GET /v1/models (aliases are not listed, so a name that is missing may still
// work): the answer is only ever a warning, never a reason not to start, and any failure is "cannot tell".
import { proxyFreeFetch, type RelayConnection } from '@frapto/relay-client';

const TIMEOUT_MS = 3000;
/** More than this is not a model list. */
const MAX_BYTES = 512 * 1024;

async function readCapped(res: Response): Promise<string | undefined> {
  const body = res.body;
  if (body === null) return undefined;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * `<base>/v1/models`, with the path of the base kept (a relay behind a reverse proxy is served under a path prefix, and
 * chat and discovery ask `${baseUrl}/v1/...`). A query or fragment is not forwarded.
 */
function modelsUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}/v1/models`;
}

/** true: listed; false: the relay answered with a list that does not have it; undefined: could not tell. */
export async function relayListsRoute(
  connection: Pick<RelayConnection, 'baseUrl' | 'token'>,
  route: string,
  fetchFn: typeof fetch = proxyFreeFetch,
): Promise<boolean | undefined> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchFn(modelsUrl(connection.baseUrl), {
      // never followed: where the relay sends us is not where the token was meant to go
      redirect: 'error',
      headers: { authorization: `Bearer ${connection.token.reveal()}`, accept: 'application/json' },
      signal: ctl.signal,
    });
    if (res.status !== 200) return undefined;
    const text = await readCapped(res);
    if (text === undefined) return undefined;
    const doc: unknown = JSON.parse(text);
    const data = (doc as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) return undefined;
    const ids = new Set<string>();
    for (const m of data) {
      const id = (m as { id?: unknown } | null)?.id;
      if (typeof id === 'string') ids.add(id);
    }
    // what the relay itself accepts without listing: its default route name and the "!fallback" suffix
    const noFallback = route.endsWith('!fallback') ? route.slice(0, -'!fallback'.length) : route;
    if (noFallback === 'frapto/auto') return true;
    const bare = noFallback.startsWith('route:') ? noFallback.slice('route:'.length) : noFallback;
    return ids.has(noFallback) || ids.has(bare) || ids.has(`route:${bare}`);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
