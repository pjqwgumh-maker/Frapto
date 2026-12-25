// SPDX-License-Identifier: Apache-2.0
import type { ConnectionSource } from './connection';
import { AdminApiError, type Problem } from './errors';
import type { components } from './generated/schema';
import { createHttp, type Http } from './http';

export type Schemas = components['schemas'];

const A = '/admin/v1';
const enc = encodeURIComponent;

/** A key as an AI assistant may see it: never the masked value and never the reference. */
export type AssistantSafeKey = Omit<Schemas['Key'], 'masked' | 'ref'>;

/** Copies a key without `masked` and `ref`; the fields are really absent at runtime. */
export function toAssistantSafeKey(k: Schemas['Key']): AssistantSafeKey {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { masked: _masked, ref: _ref, ...safe } = k;
  return safe;
}

export interface ChatResult {
  body: unknown;
  requestId: string;
  target?: string;
  fallbackReason?: string;
  status: number;
}

/** Every read accepts an AbortSignal (TanStack Query passes one) so a stale request can be cancelled. */
export interface CallOptions {
  signal?: AbortSignal;
}

export interface AdminClient {
  health(o?: CallOptions): Promise<Schemas['HealthShallow']>;
  healthDeep(o?: CallOptions): Promise<Schemas['HealthDeep']>;

  getConfig(opts?: { view?: 'assistant' | 'effective' } & CallOptions): Promise<{
    /** null when the file on disk cannot be decoded. */
    config: Schemas['Config'] | null;
    etag: string;
    activeEtag: string;
    valid: boolean;
    problems: Problem[];
    warnings: Problem[];
  }>;
  /**
   * The file's exact bytes. `hasLiterals` is true when the relay flagged the file with
   * `X-Frapto-Warning` (credential literals in it); the header's text is not kept.
   */
  getConfigToml(o?: CallOptions): Promise<{ text: string; etag: string; hasLiterals: boolean }>;
  putConfig(
    etag: string,
    config: Schemas['Config'],
  ): Promise<{ etag: string; changed: boolean; warnings: Problem[] }>;
  putConfigToml(
    etag: string,
    text: string,
  ): Promise<{ etag: string; changed: boolean; warnings: Problem[] }>;
  validateConfig(
    p: Schemas['Proposal'],
    opts?: { view?: 'assistant' } & CallOptions,
  ): Promise<Schemas['ValidateResponse']>;
  diffConfig(
    p: Schemas['Proposal'],
    opts?: { view?: 'assistant' } & CallOptions,
  ): Promise<Schemas['DiffResponse']>;

  listProviders(o?: CallOptions): Promise<Schemas['ProviderList']>;
  getProvider(id: string, o?: CallOptions): Promise<Schemas['ProviderResponse']>;
  createProvider(req: Schemas['ProviderRequest']): Promise<Schemas['ProviderResponse']>;
  putProvider(
    id: string,
    req: Schemas['ProviderRequest'],
    etag?: string,
  ): Promise<Schemas['ProviderResponse']>;
  deleteProvider(id: string, etag?: string): Promise<void>;
  testProvider(id: string, o?: CallOptions): Promise<Schemas['ProbeResult']>;

  listKeys(o?: CallOptions): Promise<Schemas['KeyList']>;
  /** `value` goes into the request body only; it is in no result and no error. */
  createKey(input: { name: string; value: string; replace?: boolean }): Promise<Schemas['Key']>;
  deleteKey(id: string): Promise<void>;
  testKey(id: string, o?: CallOptions): Promise<Schemas['ProbeResult']>;
  enableKey(id: string): Promise<Schemas['Key']>;
  disableKey(id: string): Promise<Schemas['Key']>;

  listRoutes(o?: CallOptions): Promise<Schemas['RouteList']>;
  getRoute(name: string, o?: CallOptions): Promise<Schemas['RouteResponse']>;
  createRoute(req: Schemas['RouteRequest']): Promise<Schemas['RouteResponse']>;
  /** `etag` is required so that a missing If-Match cannot be written. */
  putRoute(
    name: string,
    req: Schemas['RouteRequest'],
    etag: string,
  ): Promise<Schemas['RouteResponse']>;
  deleteRoute(name: string, etag?: string): Promise<void>;
  simulateRoute(name: string, o?: CallOptions): Promise<Schemas['SimulateResponse']>;

  listModels(o?: CallOptions): Promise<Schemas['ModelList']>;

  listLogs(
    q?: {
      route?: string;
      since?: string;
      errors?: boolean;
      limit?: number;
    } & CallOptions,
  ): Promise<Schemas['LogList']>;
  getLog(id: string, o?: CallOptions): Promise<Schemas['RequestLog']>;

  /**
   * POST /v1/chat/completions. Any HTTP status that is not 401 is returned
   * (not thrown) so the test screen can show a failed attempt and its
   * request id; a network failure still throws NetworkError.
   */
  chat(
    req: { model: string; messages: { role: string; content: string }[] },
    o?: CallOptions,
  ): Promise<ChatResult>;
}

export function createAdminClient(
  src: ConnectionSource,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): AdminClient {
  const http: Http = createHttp(src, {
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
  const ifMatch = (etag: string | undefined): Record<string, string> => {
    if (etag === undefined) return {};
    // An empty tag would be a 428 at runtime: refuse it before sending.
    if (etag.trim() === '') {
      throw new AdminApiError({
        status: 428,
        type: 'precondition_required',
        message: 'an ETag is required for this write; read the current value first',
      });
    }
    return { 'If-Match': etag };
  };
  const etagOf = (h: Headers, fallback?: string): string => {
    const e = h.get('ETag') ?? fallback;
    if (e === undefined || e === '') {
      throw new AdminApiError({
        status: 502,
        type: 'missing_etag',
        message: 'the relay answered without an ETag',
      });
    }
    return e;
  };

  async function put(
    path: string,
    etag: string,
    init: { body: unknown } | { rawBody: string; contentType: string },
  ) {
    const r = await http.request<Schemas['PutConfigResponse']>('PUT', path, {
      ...init,
      headers: ifMatch(etag),
    });
    return {
      etag: etagOf(r.headers, r.data.etag),
      changed: r.data.changed,
      warnings: r.data.warnings ?? [],
    };
  }

  const sig = (o?: CallOptions): { signal?: AbortSignal } =>
    o?.signal ? { signal: o.signal } : {};
  const get = async <T>(
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
    o?: CallOptions,
  ) => (await http.request<T>('GET', path, { ...(query ? { query } : {}), ...sig(o) })).data;
  const post = async <T>(path: string, body?: unknown, o?: CallOptions) =>
    (await http.request<T>('POST', path, { ...(body === undefined ? {} : { body }), ...sig(o) }))
      .data;

  return {
    health: (o) => get(`${A}/health`, undefined, o),
    healthDeep: (o) => get(`${A}/health`, { deep: true }, o),

    async getConfig(o) {
      const r = await http.request<Schemas['ConfigResponse']>('GET', `${A}/config`, {
        ...(o?.view ? { query: { view: o.view } } : {}),
        ...sig(o),
      });
      return {
        config: r.data.config,
        etag: etagOf(r.headers, r.data.etag),
        activeEtag: r.data.active_etag,
        valid: r.data.valid,
        problems: r.data.problems ?? [],
        warnings: r.data.warnings ?? [],
      };
    },
    async getConfigToml(o) {
      const r = await http.request<string>('GET', `${A}/config`, {
        accept: 'application/toml',
        as: 'text',
        ...sig(o),
      });
      return {
        text: r.data,
        etag: etagOf(r.headers),
        hasLiterals: r.headers.has('X-Frapto-Warning'),
      };
    },
    putConfig: (etag, config) => put(`${A}/config`, etag, { body: config }),
    putConfigToml: (etag, text) =>
      put(`${A}/config`, etag, { rawBody: text, contentType: 'application/toml' }),
    validateConfig: async (p, o) =>
      (
        await http.request<Schemas['ValidateResponse']>('POST', `${A}/config:validate`, {
          body: p,
          ...(o?.view ? { query: { view: o.view } } : {}),
          ...sig(o),
        })
      ).data,
    diffConfig: async (p, o) =>
      (
        await http.request<Schemas['DiffResponse']>('POST', `${A}/config:diff`, {
          body: p,
          ...(o?.view ? { query: { view: o.view } } : {}),
          ...sig(o),
        })
      ).data,

    listProviders: (o) => get(`${A}/providers`, undefined, o),
    getProvider: (id, o) => get(`${A}/providers/${enc(id)}`, undefined, o),
    createProvider: (req) => post(`${A}/providers`, req),
    putProvider: async (id, req, etag) =>
      (
        await http.request<Schemas['ProviderResponse']>('PUT', `${A}/providers/${enc(id)}`, {
          body: req,
          headers: ifMatch(etag),
        })
      ).data,
    async deleteProvider(id, etag) {
      await http.request('DELETE', `${A}/providers/${enc(id)}`, {
        as: 'none',
        headers: ifMatch(etag),
      });
    },
    testProvider: (id, o) => post(`${A}/providers/${enc(id)}:test`, undefined, o),

    listKeys: (o) => get(`${A}/keys`, undefined, o),
    async createKey(input) {
      const r = await http.request<Schemas['Key']>('POST', `${A}/keys`, {
        body: { name: input.name, value: input.value, replace: input.replace ?? false },
        redact: [input.value],
      });
      return r.data;
    },
    async deleteKey(id) {
      await http.request('DELETE', `${A}/keys/${enc(id)}`, { as: 'none' });
    },
    testKey: (id, o) => post(`${A}/keys/${enc(id)}:test`, undefined, o),
    enableKey: (id) => post(`${A}/keys/${enc(id)}:enable`),
    disableKey: (id) => post(`${A}/keys/${enc(id)}:disable`),

    listRoutes: (o) => get(`${A}/routes`, undefined, o),
    getRoute: (name, o) => get(`${A}/routes/${enc(name)}`, undefined, o),
    createRoute: (req) => post(`${A}/routes`, req),
    putRoute: async (name, req, etag) =>
      (
        await http.request<Schemas['RouteResponse']>('PUT', `${A}/routes/${enc(name)}`, {
          body: req,
          headers: ifMatch(etag),
        })
      ).data,
    async deleteRoute(name, etag) {
      await http.request('DELETE', `${A}/routes/${enc(name)}`, {
        as: 'none',
        headers: ifMatch(etag),
      });
    },
    simulateRoute: (name, o) => post(`${A}/routes/${enc(name)}:simulate`, {}, o),

    listModels: (o) => get(`${A}/models`, undefined, o),

    listLogs: (q) =>
      get(
        `${A}/logs`,
        q ? { route: q.route, since: q.since, errors: q.errors, limit: q.limit } : undefined,
        q,
      ),
    getLog: (id, o) => get(`${A}/logs/${enc(id)}`, undefined, o),

    async chat(req, o) {
      const r = await http.request<unknown>('POST', '/v1/chat/completions', {
        body: req,
        anyStatus: true,
        ...sig(o),
      });
      const out: ChatResult = {
        body: r.data,
        requestId: r.headers.get('X-Frapto-Request-Id') ?? '',
        status: r.status,
      };
      const target = r.headers.get('X-Frapto-Target');
      if (target !== null) out.target = target;
      const reason = r.headers.get('X-Frapto-Fallback-Reason');
      if (reason !== null) out.fallbackReason = reason;
      return out;
    },
  };
}
