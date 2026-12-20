// SPDX-License-Identifier: Apache-2.0
import { Secret, type ConnectionInfo, type ConnectionSource } from './connection';

export const TOKEN = 'tok-SECRET-1234567890';
export const BASE = 'http://127.0.0.1:4141';

export interface Call {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
  body: string | undefined;
}

export function stubSource(tokens: string[] = [TOKEN]): ConnectionSource & { refreshes: number } {
  let i = 0;
  const info = (): ConnectionInfo => ({
    baseUrl: BASE,
    token: new Secret(tokens[Math.min(i, tokens.length - 1)] as string),
  });
  const src = {
    kind: 'manual' as const,
    refreshes: 0,
    get: () => Promise.resolve(info()),
    refresh: () => {
      src.refreshes++;
      i++;
      return Promise.resolve(info());
    },
  };
  return src;
}

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** A fetch that records calls and answers from a queue (the last answer repeats). */
export function fakeFetch(answers: (Response | (() => Promise<Response>))[]) {
  const calls: Call[] = [];
  let n = 0;
  const f = ((url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({
      url: String(url),
      init: init ?? {},
      headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    const a = answers[Math.min(n++, answers.length - 1)] as Response | (() => Promise<Response>);
    return typeof a === 'function' ? a() : Promise.resolve(a.clone());
  }) as typeof fetch;
  return { fetch: f, calls };
}
