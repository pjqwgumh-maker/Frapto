// SPDX-License-Identifier: Apache-2.0
import { describe, expect, expectTypeOf, it } from 'vitest';
import { createAdminClient, toAssistantSafeKey, type AdminClient } from './client';
import { AdminApiError, NetworkError } from './errors';
import { BASE, fakeFetch, json, stubSource } from './testkit';

const mk = (answers: Parameters<typeof fakeFetch>[0]) => {
  const f = fakeFetch(answers);
  return { ...f, client: createAdminClient(stubSource(), { fetch: f.fetch }) };
};

describe('config', () => {
  it('putConfig sends If-Match and returns the new ETag', async () => {
    const { client, calls } = mk([
      json(200, { etag: 'body-etag', changed: true, warnings: [] }, { ETag: '"new"' }),
    ]);
    const r = await client.putConfig('"old"', { version: 1 });
    expect(calls[0]!.init.method).toBe('PUT');
    expect(calls[0]!.headers['if-match']).toBe('"old"');
    expect(calls[0]!.headers['content-type']).toBe('application/json');
    expect(JSON.parse(calls[0]!.body!)).toEqual({ version: 1 });
    expect(r).toEqual({ etag: '"new"', changed: true, warnings: [] });
  });

  it('412 surfaces isPreconditionFailed', async () => {
    const { client } = mk([
      json(412, { error: { type: 'precondition_failed', message: 'stale' } }, { ETag: '"cur"' }),
    ]);
    const err = (await client
      .putRoute('main', { name: 'main', targets: [] }, '"x"')
      .catch((e: unknown) => e)) as AdminApiError;
    expect(err.isPreconditionFailed).toBe(true);
    expect(err.etag).toBe('"cur"');
  });

  it('putConfigToml sends application/toml bytes unchanged', async () => {
    const text = '# keep me\nversion = 1\n\n[server]\nlisten = "127.0.0.1:0" # inline\n';
    const { client, calls } = mk([
      json(200, { etag: 'e', changed: true, warnings: [] }, { ETag: '"t"' }),
    ]);
    await client.putConfigToml('"old"', text);
    expect(calls[0]!.headers['content-type']).toBe('application/toml');
    expect(calls[0]!.body).toBe(text);
    expect(calls[0]!.headers['if-match']).toBe('"old"');
  });

  it('getConfig reads the ETag header and getConfigToml returns raw text', async () => {
    const a = mk([
      json(
        200,
        {
          etag: 'b',
          active_etag: 'act',
          config: { version: 1 },
          valid: true,
          problems: [],
          warnings: [],
        },
        { ETag: '"h"' },
      ),
    ]);
    expect(await a.client.getConfig({ view: 'assistant' })).toMatchObject({
      etag: '"h"',
      activeEtag: 'act',
      valid: true,
    });
    expect(a.calls[0]!.url).toBe(`${BASE}/admin/v1/config?view=assistant`);
    const b = mk([
      new Response('# c\nversion = 1\n', {
        status: 200,
        headers: { ETag: '"t"', 'Content-Type': 'application/toml' },
      }),
    ]);
    expect(await b.client.getConfigToml()).toEqual({
      text: '# c\nversion = 1\n',
      etag: '"t"',
      hasLiterals: false,
    });
    expect(b.calls[0]!.headers['accept']).toBe('application/toml');
  });

  it('getConfigToml reports X-Frapto-Warning as a flag and never keeps its text', async () => {
    const a = mk([
      new Response('version = 1\n', {
        status: 200,
        headers: {
          ETag: '"t"',
          'Content-Type': 'application/toml',
          'X-Frapto-Warning': 'the file holds credential literals',
        },
      }),
    ]);
    const r = await a.client.getConfigToml();
    expect(r.hasLiterals).toBe(true);
    expect(JSON.stringify(r)).not.toContain('credential literals');
  });

  it('validateConfig and diffConfig pass an abort signal to the request', async () => {
    const ctl = new AbortController();
    const a = mk([json(200, { valid: true, problems: [], warnings: [], base_etag: '"x"' })]);
    ctl.abort();
    await expect(
      a.client.validateConfig({ config: { version: 1 } }, { signal: ctl.signal }),
    ).rejects.toBeDefined();
    const b = mk([json(200, { valid: true, problems: [], warnings: [], base_etag: '"x"' })]);
    await expect(
      b.client.diffConfig({ config: { version: 1 } }, { signal: ctl.signal }),
    ).rejects.toBeDefined();
  });
});

describe('keys', () => {
  const VALUE = 'sk-live-VALUE-0123456789abcdef';
  it('createKey keeps the value out of the result and the error', async () => {
    const paths: [string, Parameters<typeof mk>[0]][] = [
      [
        'ok',
        [
          json(201, {
            id: 'key_1',
            ref: 'keychain:k',
            name: 'k',
            scheme: 'keychain',
            masked: '…cdef',
            available: true,
            disabled: false,
            orphan: true,
            providers: [],
          }),
        ],
      ],
      [
        '422',
        [
          json(422, {
            error: {
              type: 'invalid_config',
              message: `rejected ${VALUE}`,
              problems: [{ path: 'value', message: `looks like ${VALUE}` }],
            },
          }),
        ],
      ],
      ['409', [json(409, { error: { type: 'already_exists', message: 'exists' } })]],
      ['network', [() => Promise.reject(new TypeError(`failed to send ${VALUE}`))]],
    ];
    for (const [label, answers] of paths) {
      const { client, calls } = mk(answers);
      const outcome = await client.createKey({ name: 'k', value: VALUE }).then(
        (v) => ({ v }),
        (e: unknown) => ({ e }),
      );
      const e = 'e' in outcome ? (outcome.e as Error) : undefined;
      const dump =
        JSON.stringify(outcome) +
        (e
          ? `${e.message}${e.stack}${JSON.stringify(e)}${JSON.stringify((e as NetworkError).cause)}`
          : '');
      expect(dump, label).not.toContain(VALUE);
      expect(calls[0]!.url, label).not.toContain(VALUE);
      // The value is in the request body, and only there.
      expect(JSON.parse(calls[0]!.body!)).toEqual({ name: 'k', value: VALUE, replace: false });
      if (label === 'ok') expect(e).toBeUndefined();
      else expect(e).toBeInstanceOf(Error);
    }
  });
});

describe('paths', () => {
  it('encodes ":test" style operations', async () => {
    const probe = { ok: true, kind: 'list_models', models: 1, latency_ms: 1, keys: [] };
    const { client, calls } = mk([json(200, probe)]);
    await client.testProvider('a b/c');
    expect(calls[0]!.url).toBe(`${BASE}/admin/v1/providers/a%20b%2Fc:test`);
    expect(calls[0]!.init.method).toBe('POST');
    await client.testKey('key_0123');
    await client.enableKey('key_0123');
    await client.disableKey('key_0123');
    await client.simulateRoute('main');
    expect(calls.slice(1).map((c) => c.url.replace(BASE, ''))).toEqual([
      '/admin/v1/keys/key_0123:test',
      '/admin/v1/keys/key_0123:enable',
      '/admin/v1/keys/key_0123:disable',
      '/admin/v1/routes/main:simulate',
    ]);
  });

  it('listLogs builds the query and deletes return void on 204', async () => {
    const { client, calls } = mk([
      json(200, { requests: [] }),
      new Response(null, { status: 204 }),
    ]);
    await client.listLogs({ route: 'main', errors: true, limit: 50 });
    expect(calls[0]!.url).toBe(`${BASE}/admin/v1/logs?route=main&errors=true&limit=50`);
    await expect(client.deleteProvider('p')).resolves.toBeUndefined();
    expect(calls[1]!.init.method).toBe('DELETE');
  });
});

describe('chat', () => {
  it('chat reads X-Frapto headers', async () => {
    const { client, calls } = mk([
      json(
        200,
        { choices: [] },
        {
          'X-Frapto-Request-Id': 'req_1',
          'X-Frapto-Target': 'good/m',
          'X-Frapto-Fallback-Reason': 'bad:rate_limited',
        },
      ),
    ]);
    const r = await client.chat({ model: 'main', messages: [{ role: 'user', content: 'hi' }] });
    expect(r).toEqual({
      body: { choices: [] },
      requestId: 'req_1',
      target: 'good/m',
      fallbackReason: 'bad:rate_limited',
      status: 200,
    });
    expect(calls[0]!.url).toBe(`${BASE}/v1/chat/completions`);
  });

  it('chat passes an abort signal: an aborted call throws NetworkError', async () => {
    const ctl = new AbortController();
    const { client } = mk([json(200, { choices: [] })]);
    ctl.abort();
    await expect(
      client.chat({ model: 'main', messages: [] }, { signal: ctl.signal }),
    ).rejects.toMatchObject({ name: 'NetworkError' });
  });

  it('returns a non-2xx chat answer with its request id', async () => {
    const { client } = mk([
      json(503, { error: { message: 'all down' } }, { 'X-Frapto-Request-Id': 'req_2' }),
    ]);
    const r = await client.chat({ model: 'main', messages: [] });
    expect(r.status).toBe(503);
    expect(r.requestId).toBe('req_2');
  });
});

describe('models', () => {
  it('listModels reads the synced models', async () => {
    const { client, calls } = mk([
      json(200, {
        models: [{ provider: 'groq', model: 'llama-3.3-70b', synced_at: 'x', known: true }],
      }),
    ]);
    const r = await client.listModels();
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.url).toContain('/admin/v1/models');
    expect(r.models[0]!.model).toBe('llama-3.3-70b');
  });
});

describe('types', () => {
  it('putConfig, putConfigToml and putRoute require an etag', () => {
    expectTypeOf<AdminClient['putConfig']>().parameter(0).toEqualTypeOf<string>();
    expectTypeOf<AdminClient['putConfigToml']>().parameter(0).toEqualTypeOf<string>();
    expectTypeOf<AdminClient['putRoute']>().parameter(2).toEqualTypeOf<string>();
    const c = {} as AdminClient;
    // @ts-expect-error etag is required
    void (() => c.putConfig({ version: 1 }));
    // @ts-expect-error etag is required
    void (() => c.putRoute('main', { name: 'main', targets: [] }));
    expect(true).toBe(true);
  });
});

describe('etag safety', () => {
  it('throws when the relay sends no ETag', async () => {
    const a = mk([
      json(200, { active_etag: 'x', config: null, valid: true, problems: [], warnings: [] }),
    ]);
    await expect(a.client.getConfig()).rejects.toMatchObject({ type: 'missing_etag' });
    const b = mk([new Response('version = 1\n', { status: 200 })]);
    await expect(b.client.getConfigToml()).rejects.toMatchObject({ type: 'missing_etag' });
  });

  it('refuses an empty If-Match before sending, and maps a server 428', async () => {
    const a = mk([json(200, {})]);
    await expect(a.client.putConfig('', { version: 1 })).rejects.toMatchObject({ status: 428 });
    await expect(a.client.putRoute('r', { name: 'r', targets: [] }, '  ')).rejects.toMatchObject({
      status: 428,
    });
    expect(a.calls).toHaveLength(0);
    const b = mk([
      json(428, { error: { type: 'precondition_required', message: 'send If-Match' } }),
    ]);
    await expect(b.client.putProvider('p', { type: 'fake' })).rejects.toMatchObject({
      status: 428,
      type: 'precondition_required',
    });
  });
});

describe('assistant-safe key', () => {
  it('drops masked at runtime', () => {
    const k = {
      id: 'key_1',
      ref: 'keychain:k',
      name: 'k',
      scheme: 'keychain' as const,
      masked: '…1234',
      available: true,
      disabled: false,
      orphan: false,
      providers: [],
    };
    const safe = toAssistantSafeKey(k);
    expect('masked' in safe).toBe(false);
    expect('ref' in safe).toBe(false);
    expect(JSON.stringify(safe)).not.toContain('keychain:k');
    expectTypeOf(safe).not.toHaveProperty('ref');
    expect(JSON.stringify(safe)).not.toContain('1234');
    expectTypeOf(safe).not.toHaveProperty('masked');
  });
});

describe('chat 401', () => {
  it('throws instead of returning a 401 chat answer', async () => {
    const { client } = mk([json(401, { error: { type: 'unauthorized', message: 'no' } })]);
    await expect(client.chat({ model: 'm', messages: [] })).rejects.toMatchObject({ status: 401 });
  });
});

describe('AbortSignal on reads', () => {
  it('cancels a read and passes the signal to fetch', async () => {
    const { client } = mk([
      () => new Promise<Response>(() => undefined), // never answers
    ]);
    const ac = new AbortController();
    const p = client.healthDeep({ signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(NetworkError);
  });

  it('listLogs forwards the signal without sending it as a query parameter', async () => {
    const { client, calls } = mk([json(200, { requests: [] })]);
    const ac = new AbortController();
    await client.listLogs({ limit: 5, signal: ac.signal });
    expect(calls[0]?.url).toContain('limit=5');
    expect(calls[0]?.url).not.toContain('signal');
  });
});
