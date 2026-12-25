// SPDX-License-Identifier: Apache-2.0
//
// A `fetch` for plain-http targets on this machine that never goes through a proxy.
//
// Why: with NODE_USE_ENV_PROXY=1 and HTTP_PROXY set, Node's global fetch routes even
// http://127.0.0.1 through the proxy unless NO_PROXY covers loopback, which would hand the relay
// token to the proxy. A request made with its own `http.Agent` is not rewritten, so this talks to
// the relay with node:http directly and wraps the answer in a standard `Response`.
//
// It implements only what the chat client uses: method, string body, headers, an AbortSignal, and
// `redirect: "error"` (a redirect is ALWAYS refused, whatever `redirect` says). Failures look like
// fetch's: a TypeError "fetch failed" whose `cause` is the system error (`cause.code`), or the
// signal's reason when aborted. Keep this file free of imports from this package: the proxy test
// loads it on its own in a child process.

import { Agent, request, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';

export interface DirectFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal | null;
  redirect?: string;
}

const NO_BODY = new Set([204, 205, 304]);

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

export function directFetch(input: string, init: DirectFetchInit = {}): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) return reject(abortReason(signal));
    let url: URL;
    try {
      url = new URL(input);
    } catch (e) {
      return reject(new TypeError('Invalid URL', { cause: e }));
    }
    if (url.protocol !== 'http:') {
      return reject(new TypeError('directFetch only handles http: URLs'));
    }

    const agent = new Agent({ keepAlive: false });
    const headers: Record<string, string> = { ...init.headers };
    if (init.body !== undefined) headers['content-length'] = String(Buffer.byteLength(init.body));
    let res: IncomingMessage | undefined;
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      agent.destroy();
    };
    const onAbort = () => {
      const reason = abortReason(signal!);
      if (!settled) {
        settled = true;
        reject(reason);
      }
      // Destroying the response makes the body stream error with the reason; before it, the request.
      if (res) res.destroy(reason instanceof Error ? reason : undefined);
      req.destroy();
      cleanup();
    };

    const req = request(url, { method: init.method ?? 'GET', headers, agent });
    req.on('response', (r) => {
      res = r;
      const status = r.statusCode ?? 0;
      if (status >= 300 && status < 400 && r.headers['location'] !== undefined) {
        r.destroy();
        settled = true;
        cleanup();
        return reject(new TypeError('fetch failed', { cause: new Error('redirect refused') }));
      }
      const h = new Headers();
      for (let i = 0; i + 1 < r.rawHeaders.length; i += 2) {
        try {
          h.append(r.rawHeaders[i]!, r.rawHeaders[i + 1]!);
        } catch {
          // a header name or value fetch would not accept: leave it out
        }
      }
      r.once('close', cleanup);
      let body: BodyInit | null = null;
      if (NO_BODY.has(status)) r.resume();
      else body = Readable.toWeb(r) as unknown as ReadableStream<Uint8Array>;
      settled = true;
      try {
        resolve(new Response(body, { status, statusText: r.statusMessage ?? '', headers: h }));
      } catch (e) {
        r.destroy();
        reject(new TypeError('fetch failed', { cause: e }));
      }
    });
    req.on('error', (e) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(signal?.aborted ? abortReason(signal) : new TypeError('fetch failed', { cause: e }));
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    req.end(init.body);
  });
}

/**
 * The default `fetch` of this package: http: URLs (the loopback relay) go through `directFetch`, never a
 * proxy; anything else uses the global fetch (looked up at call time). Discovery's health probe and the chat
 * client both use it, so neither the probe nor the token can be routed via HTTP_PROXY.
 */
export const proxyFreeFetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith('http:')) return directFetch(url, init as DirectFetchInit | undefined);
  return globalThis.fetch(input, init);
}) as typeof fetch;
