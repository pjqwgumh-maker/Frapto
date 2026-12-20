// SPDX-License-Identifier: Apache-2.0
import type { ConnectionSource } from './connection';
import { AdminApiError, type Problem } from './errors';
import type { components } from './generated/schema';
import { createHttp, type Http } from './http';

export type Schemas = components['schemas'];

const A = '/admin/v1';
const enc = encodeURIComponent;

/** A key as an AI assistant may see it: never the masked value. */
export type AssistantSafeKey = Omit<Schemas['Key'], 'masked'>;

/** Copies a key without `masked`; the field is really absent at runtime. */
export function toAssistantSafeKey(k: Schemas['Key']): AssistantSafeKey {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { masked: _masked, ...safe } = k;
  return safe;
}

export interface ChatResult {
  body: unknown;
  requestId: string;
  target?: string;
  fallbackReason?: string;
  status: number;
}

export interface AdminClient {
  health(): Promise<Schemas['HealthShallow']>;
  healthDeep(): Promise<Schemas['HealthDeep']>;

  getConfig(opts?: { view?: 'assistant' | 'effective' }): Promise<{
    /** null when the file on disk cannot be decoded. */
    config: Schemas['Config'] | null;
    etag: string;
    activeEtag: string;
    valid: boolean;
    problems: Problem[];
    warnings: Problem[];
  }>;
  getConfigToml(): Promise<{ text: string; etag: string }>;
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
    opts?: { view?: 'assistant' },
  ): Promise<Schemas['ValidateResponse']>;
  diffConfig(
    p: Schemas['Proposal'],
    opts?: { view?: 'assistant' },
  ): Promise<Schemas['DiffResponse']>;

  listProviders(): Promise<Schemas['ProviderList']>;
  getProvider(id: string): Promise<Schemas['ProviderResponse']>;
  createProvider(req: Schemas['ProviderRequest']): Promise<Schemas['ProviderResponse']>;
  putProvider(
    id: string,
    req: Schemas['ProviderRequest'],
    etag?: string,
  ): Promise<Schemas['ProviderResponse']>;
  deleteProvider(id: string, etag?: string): Promise<void>;
  testProvider(id: string): Promise<Schemas['ProbeResult']>;

  listKeys(): Promise<Schemas['KeyList']>;
  /** `value` goes into the request body only; it is in no result and no error. */
  createKey(input: { name: string; value: string; replace?: boolean }): Promise<Schemas['Key']>;
  deleteKey(id: string): Promise<void>;
  testKey(id: string): Promise<Schemas['ProbeResult']>;
  enableKey(id: string): Promise<Schemas['Key']>;
  disableKey(id: string): Promise<Schemas['Key']>;

  listRoutes(): Promise<Schemas['RouteList']>;
  getRoute(name: string): Promise<Schemas['RouteResponse']>;
  createRoute(req: Schemas['RouteRequest']): Promise<Schemas['RouteResponse']>;
  /** `etag` is required so that a missing If-Match cannot be written. */
  putRoute(
    name: string,
    req: Schemas['RouteRequest'],
    etag: string,
  ): Promise<Schemas['RouteResponse']>;
  deleteRoute(name: string, etag?: string): Promise<void>;
  simulateRoute(name: string): Promise<Schemas['SimulateResponse']>;

  listLogs(q?: {
    route?: string;
    since?: string;
    errors?: boolean;
    limit?: number;
  }): Promise<Schemas['LogList']>;
  getLog(id: string): Promise<Schemas['RequestLog']>;

  /**
   * POST /v1/chat/completions. Any HTTP status that is not 401 is returned
   * (not thrown) so the test screen can show a failed attempt and its
   * request id; a network failure still throws NetworkError.
   */
  chat(req: { model: string; messages: { role: string; content: string }[] }): Promise<ChatResult>;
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

  const get = async <T>(
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
  ) => (await http.request<T>('GET', path, query ? { query } : {})).data;
  const post = async <T>(path: string, body?: unknown) =>
    (await http.request<T>('POST', path, body === undefined ? {} : { body })).data;

  return {
    health: () => get(`${A}/health`),
    healthDeep: () => get(`${A}/health`, { deep: true }),

    async getConfig(o) {
      const r = await http.request<Schemas['ConfigResponse']>('GET', `${A}/config`, {
        ...(o?.view ? { query: { view: o.view } } : {}),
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
    async getConfigToml() {
      const r = await http.request<string>('GET', `${A}/config`, {
        accept: 'application/toml',
        as: 'text',
      });
      return { text: r.data, etag: etagOf(r.headers) };
    },
    putConfig: (etag, config) => put(`${A}/config`, etag, { body: config }),
    putConfigToml: (etag, text) =>
      put(`${A}/config`, etag, { rawBody: text, contentType: 'application/toml' }),
    validateConfig: async (p, o) =>
      (
        await http.request<Schemas['ValidateResponse']>('POST', `${A}/config:validate`, {
          body: p,
          ...(o?.view ? { query: { view: o.view } } : {}),
        })
      ).data,
    diffConfig: async (p, o) =>
      (
        await http.request<Schemas['DiffResponse']>('POST', `${A}/config:diff`, {
          body: p,
          ...(o?.view ? { query: { view: o.view } } : {}),
        })
      ).data,

    listProviders: () => get(`${A}/providers`),
    getProvider: (id) => get(`${A}/providers/${enc(id)}`),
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
    testProvider: (id) => post(`${A}/providers/${enc(id)}:test`),

    listKeys: () => get(`${A}/keys`),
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
    testKey: (id) => post(`${A}/keys/${enc(id)}:test`),
    enableKey: (id) => post(`${A}/keys/${enc(id)}:enable`),
    disableKey: (id) => post(`${A}/keys/${enc(id)}:disable`),

    listRoutes: () => get(`${A}/routes`),
    getRoute: (name) => get(`${A}/routes/${enc(name)}`),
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
    simulateRoute: (name) => post(`${A}/routes/${enc(name)}:simulate`, {}),

    listLogs: (q) =>
      get(
        `${A}/logs`,
        q ? { route: q.route, since: q.since, errors: q.errors, limit: q.limit } : undefined,
      ),
    getLog: (id) => get(`${A}/logs/${enc(id)}`),

    async chat(req) {
      const r = await http.request<unknown>('POST', '/v1/chat/completions', {
        body: req,
        anyStatus: true,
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
