// SPDX-License-Identifier: Apache-2.0
import type { ConnectionInfo, ConnectionSource } from './connection';
import { AdminApiError, NetworkError, type Problem } from './errors';

export interface HttpOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface RequestInit2 {
  query?: Record<string, string | number | boolean | undefined>;
  /** JSON-serialised unless `rawBody` is given. */
  body?: unknown;
  /** Sent byte for byte (e.g. TOML). */
  rawBody?: string;
  headers?: Record<string, string>;
  accept?: string;
  contentType?: string;
  /** How to read a 2xx body. Default 'json'. */
  as?: 'json' | 'text' | 'none';
  /** Return non-2xx answers (except 401) instead of throwing. */
  anyStatus?: boolean;
  /** Strings that must never appear in a thrown error (key values). */
  redact?: string[];
}

export interface HttpResponse<T> {
  status: number;
  headers: Headers;
  data: T;
}

export interface Http {
  request<T = unknown>(method: string, path: string, init?: RequestInit2): Promise<HttpResponse<T>>;
}

const DEFAULT_TIMEOUT_MS = 15000;

function scrub(text: string, redact: string[] | undefined): string {
  let out = text;
  for (const r of redact ?? []) if (r !== '') out = out.split(r).join('[redacted]');
  return out;
}

function joinUrl(baseUrl: string, path: string, query: RequestInit2['query']): string {
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) qs.set(k, String(v));
  const s = qs.toString();
  return base + path + (s === '' ? '' : `?${s}`);
}

function toProblems(v: unknown, redact: string[] | undefined): Problem[] {
  if (!Array.isArray(v)) return [];
  const out: Problem[] = [];
  for (const p of v) {
    if (p === null || typeof p !== 'object') continue;
    const o = p as { path?: unknown; message?: unknown };
    if (typeof o.message !== 'string') continue;
    const item: Problem = { message: scrub(o.message, redact) };
    if (typeof o.path === 'string') item.path = scrub(o.path, redact);
    out.push(item);
  }
  return out;
}

async function toApiError(res: Response, redact: string[] | undefined): Promise<AdminApiError> {
  let type = 'unknown';
  let message = `request failed with status ${res.status}`;
  let problems: Problem[] = [];
  let references: Record<string, string[]> | undefined;
  try {
    const parsed: unknown = JSON.parse(await res.text());
    const err = (parsed as { error?: Record<string, unknown> } | null)?.error;
    if (err && typeof err === 'object') {
      if (typeof err['type'] === 'string') type = err['type'];
      if (typeof err['message'] === 'string') message = scrub(err['message'], redact);
      problems = toProblems(err['problems'], redact);
      const refs: Record<string, string[]> = {};
      const nested = err['references'];
      const sources: Record<string, unknown>[] = [];
      if (nested && typeof nested === 'object') sources.push(nested as Record<string, unknown>);
      sources.push(err);
      for (const src of sources) {
        for (const k of ['routes', 'aliases', 'providers', 'defaults']) {
          const v = src[k];
          if (Array.isArray(v) && v.every((x) => typeof x === 'string')) refs[k] = v as string[];
        }
      }
      if (Object.keys(refs).length > 0) references = refs;
    }
  } catch {
    // Non-JSON error body: keep the generic message; never echo the body.
  }
  const etag = res.headers.get('ETag') ?? undefined;
  return new AdminApiError({
    status: res.status,
    type,
    message,
    problems,
    ...(references ? { references } : {}),
    ...(etag !== undefined ? { etag } : {}),
  });
}

export function createHttp(src: ConnectionSource, opts: HttpOptions = {}): Http {
  const doFetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function once(
    info: ConnectionInfo,
    method: string,
    path: string,
    init: RequestInit2,
  ): Promise<Response> {
    const url = joinUrl(info.baseUrl, path, init.query);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${info.token.reveal()}`,
      ...(init.accept ? { Accept: init.accept } : { Accept: 'application/json' }),
      ...init.headers,
    };
    let body: string | undefined;
    if (init.rawBody !== undefined) {
      body = init.rawBody;
      headers['Content-Type'] = init.contentType ?? 'application/octet-stream';
    } else if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers['Content-Type'] = init.contentType ?? 'application/json';
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new NetworkError(`${method} ${path} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    try {
      const reqInit: RequestInit = { method, headers, signal: controller.signal };
      if (body !== undefined) reqInit.body = body;
      return await Promise.race([doFetch(url, reqInit), timeout]);
    } catch (e) {
      if (e instanceof NetworkError) throw e;
      // Deliberately drop the original message: it may carry the URL.
      const name = e instanceof Error ? e.name : 'Error';
      throw new NetworkError(`${method} ${path} failed (network error)`, { name });
    } finally {
      clearTimeout(timer);
    }
  }

  async function request<T>(
    method: string,
    path: string,
    init: RequestInit2 = {},
  ): Promise<HttpResponse<T>> {
    let res = await once(await src.get(), method, path, init);
    if (res.status === 401) {
      // The token may have been rotated: re-read it and retry exactly once.
      void res.body?.cancel().catch(() => undefined);
      res = await once(await src.refresh(), method, path, init);
    }
    if (!res.ok && !(init.anyStatus === true && res.status !== 401)) {
      throw await toApiError(res, init.redact);
    }
    const as = init.as ?? 'json';
    let data: unknown;
    if (as === 'none' || res.status === 204) {
      void res.body?.cancel().catch(() => undefined);
      data = undefined;
    } else if (as === 'text') {
      data = await res.text();
    } else {
      const text = await res.text();
      try {
        data = text === '' ? undefined : JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { status: res.status, headers: res.headers, data: data as T };
  }

  return { request };
}
