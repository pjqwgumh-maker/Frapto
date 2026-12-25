// SPDX-License-Identifier: Apache-2.0
// Behaviour the fakes must share with the real relay (see the Task 3 review):
// relay-shaped errors, usage only on request, request ids, stalls, fragments.
import { afterEach, describe, expect, it } from 'vitest';
import { startFakeRelay, type FakeRelay } from './fakeRelay';
import { startFakeUpstream, type FakeUpstream } from './fakeUpstream';
import { relayError, type ScriptedReply } from './scripted';
import { jsonOf, readSse, textOf } from './sseTestUtil';

let relay: FakeRelay | undefined;
let up: FakeUpstream | undefined;
afterEach(async () => {
  await relay?.stop();
  await up?.stop();
  relay = up = undefined;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const post = (base: string, body: unknown, token?: string, signal?: AbortSignal) =>
  fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
const viaRelay = (r: FakeRelay, body: unknown, signal?: AbortSignal) =>
  post(`${r.baseUrl}/v1`, body, r.token, signal);
const stream = { model: 'main', stream: true, messages: [{ role: 'user', content: 'hi' }] };
const withUsage = { ...stream, stream_options: { include_usage: true } };
const ID = /^req_[0-9A-Z]{26}$/;

async function until(f: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(10);
  }
}

describe('relayError (the only errors the real relay produces from a routing failure)', () => {
  it('builds the bodies of relay/internal/server/chat.go writeRouteError', () => {
    expect(relayError.allTargetsFailed([{ target: 'up/m', class: 'rate_limited' }])).toEqual({
      kind: 'http_error',
      status: 503,
      body: {
        error: {
          type: 'all_targets_failed',
          message: 'all targets failed',
          attempts: [{ target: 'up/m', class: 'rate_limited' }],
        },
      },
    });
    expect(relayError.allTargetsFailed([])).toMatchObject({
      status: 503,
      body: {
        error: { attempts: [], message: expect.stringContaining('no target could be tried') },
      },
    });
    expect(relayError.badRequest('too long')).toEqual({
      kind: 'http_error',
      status: 400,
      body: { error: { type: 'bad_request', message: 'too long' } },
    });
    expect(relayError.badRequest()).toMatchObject({
      body: { error: { message: 'upstream rejected the request' } },
    });
    expect(relayError.modelNotFound()).toEqual({
      kind: 'http_error',
      status: 404,
      body: { error: { type: 'model_not_found', message: 'unknown model or route' } },
    });
    expect(relayError.upstreamError()).toEqual({
      kind: 'http_error',
      status: 502,
      body: { error: { type: 'upstream_error', message: 'upstream request failed' } },
    });
  });

  it('is what the fake relay answers, with a request id, and the fake relay refuses statuses the relay never sends', async () => {
    relay = await startFakeRelay();
    relay.script([relayError.allTargetsFailed([{ target: 'up/m', class: 'server' }])]);
    const res = await viaRelay(relay, stream);
    expect(res.status).toBe(503);
    expect(res.headers.get('x-frapto-request-id')).toMatch(ID);
    expect(res.headers.get('x-frapto-route')).toBeNull(); // routing headers only on success
    expect((await jsonOf<{ error: { attempts: unknown[] } }>(res)).error.attempts).toHaveLength(1);

    for (const status of [429, 500, 504, 200, 401]) {
      expect(() => relay!.script([{ kind: 'http_error', status, body: {} }])).toThrow(/relayError/);
    }
    // 400 / 404 / 413 / 502 / 503 are allowed raw.
    expect(() => relay!.script([{ kind: 'http_error', status: 413, body: {} }])).not.toThrow();
  });

  it("is not restricted on the fake upstream, where a provider's 429 and 500 are right", async () => {
    up = await startFakeUpstream();
    up.script([{ kind: 'http_error', status: 429, body: { error: { message: 'slow' } } }]);
    expect((await post(up.baseUrl, stream)).status).toBe(429);
  });
});

describe('request ids and relay checks', () => {
  it('sends X-Frapto-Request-Id like the relay: on success and handler errors, not on 401', async () => {
    relay = await startFakeRelay();
    relay.script([{ kind: 'text', text: 'ok' }]);
    const ok = await viaRelay(relay, stream);
    await ok.text();
    expect(ok.headers.get('x-frapto-request-id')).toMatch(ID);
    const unauthorized = await post(`${relay.baseUrl}/v1`, stream, 'frl_' + 'x'.repeat(43));
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get('x-frapto-request-id')).toBeNull();
    await unauthorized.text();
    const noScript = await startFakeRelay();
    const e = await viaRelay(noScript, stream);
    expect(e.status).toBe(500);
    expect(e.headers.get('x-frapto-request-id')).toMatch(ID);
    await e.text();
    await noScript.stop();
  });

  it('checks the token before the body (an unauthenticated caller gets 401, not 413)', async () => {
    relay = await startFakeRelay();
    const res = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      body: Buffer.alloc(33 * 1024 * 1024, 120),
    });
    expect(res.status).toBe(401);
    await res.text();
  });

  it('answers 404 model_not_found for a model outside `models` and accepts everything by default', async () => {
    relay = await startFakeRelay({ models: ['main', 'up/m'] });
    relay.script([{ kind: 'text', text: 'hi' }]);
    const bad = await viaRelay(relay, { ...stream, model: 'gpt-4o' });
    expect(bad.status).toBe(404);
    expect(bad.headers.get('x-frapto-request-id')).toMatch(ID);
    expect(await bad.json()).toEqual(relayError.modelNotFound().body);
    // The relay's own spellings of "the default route" are always known.
    for (const model of ['', 'frapto/auto', 'main', 'up/m']) {
      expect(textOf(await readSse(await viaRelay(relay, { ...stream, model })))).toBe('hi');
    }
    await relay.stop();
    relay = await startFakeRelay();
    relay.script([{ kind: 'text', text: 'hi' }]);
    expect((await viaRelay(relay, { ...stream, model: 'anything' })).status).toBe(200);
  });

  it('can script a fallback: X-Frapto-Fallback-Reason and attempts', async () => {
    relay = await startFakeRelay();
    relay.script([{ kind: 'text', text: 'x', fallback: { provider: 'a', class: 'rate_limited' } }]);
    const res = await viaRelay(relay, stream);
    await res.text();
    expect(res.headers.get('x-frapto-fallback-reason')).toBe('a:rate_limited');
    expect(res.headers.get('x-frapto-attempts')).toBe('2');
  });
});

describe('partial_error / drop on the first chunk', () => {
  it('rejects partial_error with afterChunks < 1 on the fake relay (the relay answers 503 JSON before the first chunk)', async () => {
    relay = await startFakeRelay();
    for (const afterChunks of [0, -1, 1.5]) {
      expect(() => relay!.script([{ kind: 'partial_error', afterChunks, message: 'm' }])).toThrow(
        /afterChunks/,
      );
    }
    expect(() =>
      relay!.script([{ kind: 'partial_error', afterChunks: 1, message: 'm' }]),
    ).not.toThrow();
  });

  it('drop with afterChunks 0 closes the connection before any response (a killed relay)', async () => {
    relay = await startFakeRelay();
    relay.script([{ kind: 'drop', afterChunks: 0 }]);
    await expect(viaRelay(relay, stream)).rejects.toThrow();
  });

  it('on the fake upstream, afterChunks 0 closes before any response too', async () => {
    up = await startFakeUpstream();
    up.script([
      { kind: 'drop', afterChunks: 0 },
      { kind: 'partial_error', afterChunks: 0, message: 'x' },
    ]);
    await expect(post(up.baseUrl, stream)).rejects.toThrow();
    await expect(post(up.baseUrl, stream)).rejects.toThrow();
  });
});

describe('usage chunk', () => {
  const reply: ScriptedReply = { kind: 'text', text: 'abc', usage: { prompt: 4, completion: 2 } };

  it('is sent only when the request asks for stream_options.include_usage, by both fakes', async () => {
    relay = await startFakeRelay();
    up = await startFakeUpstream();
    relay.script([reply]);
    up.script([reply]);
    for (const [base, token] of [
      [`${relay.baseUrl}/v1`, relay.token],
      [up.baseUrl, undefined],
    ] as const) {
      const without = await readSse(await post(base, stream, token));
      expect(without.events.some((e) => e.usage)).toBe(false);
      const off = await readSse(
        await post(base, { ...stream, stream_options: { include_usage: false } }, token),
      );
      expect(off.events.some((e) => e.usage)).toBe(false);
      const wanted = await readSse(await post(base, withUsage, token));
      const u = wanted.events.at(-1)!;
      expect(u.choices).toEqual([]);
      expect(u.usage).toEqual({ prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
      expect(wanted.sawDone).toBe(true);
    }
  });

  it('always accompanies a non-streaming answer', async () => {
    relay = await startFakeRelay();
    relay.script([reply]);
    const j = await jsonOf<{ usage: unknown }>(await viaRelay(relay, { ...stream, stream: false }));
    expect(j.usage).toEqual({ prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
  });
});

describe('stalling, aborts and pacing', () => {
  it('stallAfterChunks holds the stream open until the client leaves, and the request records it', async () => {
    relay = await startFakeRelay();
    relay.script([{ kind: 'text', text: 'abcdef', chunks: 6, stallAfterChunks: 3 }]);
    const ac = new AbortController();
    const res = await viaRelay(relay, stream, ac.signal);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let got = '';
    while ((got.match(/\n\n/g) ?? []).length < 3) got += dec.decode((await reader.read()).value);
    // Nothing more arrives while it stalls.
    const more = await Promise.race([reader.read(), sleep(150).then(() => 'quiet')]);
    expect(more).toBe('quiet');
    const rec = relay.requests.at(-1)!;
    expect(rec.aborted).toBe(false);
    ac.abort();
    await rec.closed;
    expect(rec.aborted).toBe(true);
    expect(got).not.toContain('[DONE]');
  });

  it('releaseStalled lets a stalled stream finish normally, and a finished request is not "aborted"', async () => {
    relay = await startFakeRelay();
    relay.script([{ kind: 'text', text: 'abcdef', chunks: 6, stallAfterChunks: 2 }]);
    const p = readSse(await viaRelay(relay, stream));
    await sleep(100);
    relay.releaseStalled();
    const sse = await p;
    expect(textOf(sse)).toBe('abcdef');
    expect(sse.sawDone).toBe(true);
    const rec = relay.requests.at(-1)!;
    await rec.closed;
    expect(rec.aborted).toBe(false);
  });

  it('a client abort during hang is observable too, and server stop() is not an abort', async () => {
    relay = await startFakeRelay();
    relay.script([{ kind: 'hang' }]);
    const ac = new AbortController();
    const p = viaRelay(relay, stream, ac.signal).catch(() => 'closed');
    await until(() => relay!.requests.length === 1);
    ac.abort();
    await p;
    const first = relay.requests[0]!;
    await first.closed;
    expect(first.aborted).toBe(true);
    const second = viaRelay(relay, stream).catch(() => 'closed');
    await until(() => relay!.requests.length === 2);
    await relay.stop();
    await second;
    expect(relay.requests[1]!.aborted).toBe(false);
  });

  it('recorded requests stay plain data: aborted / closed are not enumerable', async () => {
    relay = await startFakeRelay();
    relay.script([{ kind: 'text', text: 'a' }]);
    await (await viaRelay(relay, stream)).text();
    expect(Object.keys(relay.requests[0]!).sort()).toEqual(['body', 'headers', 'method', 'path']);
    expect(JSON.stringify(relay.requests[0])).not.toContain('closed');
  });

  it('chunkDelayMs paces the events', async () => {
    relay = await startFakeRelay();
    relay.script([{ kind: 'text', text: 'abcd', chunks: 4, chunkDelayMs: 40 }]);
    const t0 = Date.now();
    await readSse(await viaRelay(relay, stream));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(120);
  });

  it('fragment splits events across network writes, even inside a multibyte character', async () => {
    relay = await startFakeRelay();
    const text = 'héllo 😀 wörld';
    relay.script([
      { kind: 'tool_calls', text, calls: [{ name: 'f', args: { a: 'é😀' } }], fragment: 1 },
    ]);
    const sse = await readSse(await viaRelay(relay, stream));
    expect(sse.error).toBeUndefined();
    expect(textOf(sse)).toBe(text);
    expect(sse.sawDone).toBe(true);
    expect(sse.splitReads).toBeGreaterThan(5);
    expect(sse.reads).toBeGreaterThan(sse.events.length);
    // The same reply unfragmented arrives as whole events.
    relay.script([{ kind: 'text', text: 'abc' }]);
    const whole = await readSse(await viaRelay(relay, stream));
    expect(whole.splitReads).toBeLessThanOrEqual(1);
  });
});

describe("raw (an upstream's quirks)", () => {
  it('sends strings verbatim and objects as data events, with no [DONE] unless asked', async () => {
    up = await startFakeUpstream();
    const big = `data: ${'x'.repeat(2 * 1024 * 1024)}\n\n`;
    up.script([
      {
        kind: 'raw',
        events: [
          ': ping\n\n',
          { choices: [{ index: 0, delta: { content: 'a' }, finish_reason: null }] },
          'data: {not json\n\n',
          big,
          'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"function":{"name":"f","arguments":"{}"}}]}}]}\n\n',
        ],
      },
      { kind: 'raw', events: [{ a: 1 }], done: true },
    ]);
    const first = await (await post(up.baseUrl, stream)).text();
    expect(first.startsWith(': ping\n\ndata: {"choices"')).toBe(true);
    expect(first).toContain('data: {not json\n\n');
    expect(first).toContain(big);
    expect(first.endsWith('"arguments":"{}"}}]}}]}\n\n')).toBe(true); // a call without index, as some providers send
    expect(first).not.toContain('[DONE]');
    const second = await (await post(up.baseUrl, stream)).text();
    expect(second).toBe('data: {"a":1}\n\ndata: [DONE]\n\n');
  });
});
