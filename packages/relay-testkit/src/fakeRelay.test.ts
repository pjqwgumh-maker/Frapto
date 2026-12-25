// SPDX-License-Identifier: Apache-2.0
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startFakeRelay, type FakeRelay } from './fakeRelay';
import { makeTempDir, removeTempDir } from './tempdirs';
import { jsonOf, readSse, textOf, toolArgs, toolFragments } from './sseTestUtil';

let relay: FakeRelay | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await relay?.stop();
  relay = undefined;
  for (const d of dirs.splice(0)) removeTempDir(d);
});

async function start(token?: string): Promise<FakeRelay> {
  relay = await startFakeRelay(token === undefined ? {} : { token });
  return relay;
}

function chat(r: FakeRelay, body: unknown, token: string | null = r.token, signal?: AbortSignal) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) headers['authorization'] = `Bearer ${token}`;
  return fetch(`${r.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

const userHi = { model: 'main', stream: true, messages: [{ role: 'user', content: 'hi' }] };

describe('fakeRelay', () => {
  it('streams a scripted tool call as OpenAI chunks ending in [DONE]', async () => {
    const r = await start();
    r.script([
      {
        kind: 'tool_calls',
        calls: [
          { name: 'read_file', args: { path: 'a/b.txt', limit: 10 }, id: 'call_abc' },
          { name: 'grep', args: { pattern: 'x' } },
        ],
        usage: { prompt: 11, completion: 7 },
      },
    ]);
    const res = await chat(r, { ...userHi, stream_options: { include_usage: true } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const sse = await readSse(res);
    expect(sse.error).toBeUndefined();
    expect(sse.sawDone).toBe(true);
    // Exact framing of relay/internal/server/sse.go: "data: <json>\n\n" ... "data: [DONE]\n\n".
    expect(sse.raw.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(sse.raw.startsWith('data: {')).toBe(true);

    for (const e of sse.events) expect(e.object).toBe('chat.completion.chunk');
    const toolDeltas = toolFragments(sse);

    // The first fragment of each call carries id / type / name; later ones only index + arguments.
    const heads = toolDeltas.filter((t) => t.id !== undefined);
    expect(heads.map((h) => [h.index, h.id, h.type, h.function.name])).toEqual([
      [0, 'call_abc', 'function', 'read_file'],
      [1, expect.stringMatching(/^call_/), 'function', 'grep'],
    ]);
    for (const t of toolDeltas.filter((x) => x.id === undefined)) {
      expect(t.type).toBeUndefined();
      expect(t.function.name).toBeUndefined();
    }
    expect(JSON.parse(toolArgs(sse, 0))).toEqual({ path: 'a/b.txt', limit: 10 });
    expect(JSON.parse(toolArgs(sse, 1))).toEqual({ pattern: 'x' });
    // Arguments are split over several chunks (a client must reassemble them).
    expect(toolDeltas.filter((t) => t.index === 0 && t.function.arguments).length).toBeGreaterThan(
      1,
    );

    const finishes = sse.events.flatMap((e) => e.choices.map((c) => c.finish_reason));
    expect(finishes.filter((f) => f !== null)).toEqual(['tool_calls']);
    const usage = sse.events.find((e) => e.usage);
    expect(usage?.usage).toEqual({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 });
    expect(usage?.choices).toEqual([]);
  });

  it('streams text split over the requested number of chunks, keeping code points whole', async () => {
    const r = await start();
    r.script([{ kind: 'text', text: 'héllo 😀 wörld', chunks: 4 }]);
    const sse = await readSse(await chat(r, userHi));
    const contents = sse.events
      .flatMap((e) => e.choices.map((c) => c.delta.content))
      .filter((c): c is string => typeof c === 'string' && c !== '');
    expect(contents).toHaveLength(4);
    expect(contents.join('')).toBe('héllo 😀 wörld');
    // No chunk ends in the middle of a surrogate pair.
    for (const c of contents) expect(c).toBe(Buffer.from(c, 'utf8').toString('utf8'));
    expect(sse.raw).not.toContain('\ufffd');
  });

  it('sends the X-Frapto-* headers under the names the real relay uses', async () => {
    const r = await start();
    r.script([{ kind: 'text', text: 'ok' }]);
    const res = await chat(r, userHi);
    await res.text();
    expect(res.headers.get('x-frapto-route')).toBeTruthy();
    expect(res.headers.get('x-frapto-target')).toMatch(/^[^/]+\/.+/);
    expect(res.headers.get('x-frapto-attempts')).toBe('1');
    expect(res.headers.get('x-frapto-request-id')).toBeTruthy();
    // Only on a fallback; a clean call must not carry it.
    expect(res.headers.get('x-frapto-fallback-reason')).toBeNull();
  });

  it('rejects a wrong or missing token with 401 and never echoes it', async () => {
    const r = await start();
    r.script([{ kind: 'text', text: 'first' }]);
    const wrong = 'frl_' + 'WRONGWRONGWRONGWRONGWRONGWRONGWRONGWRONGWRO';
    for (const tok of [wrong, null, '']) {
      const res = await chat(r, userHi, tok);
      expect(res.status).toBe(401);
      expect(res.headers.get('content-type')).toBe('application/json');
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({
        error: { type: 'unauthorized', message: 'missing or invalid token' },
      });
      for (const secret of [wrong, r.token]) {
        if (secret) {
          expect(text).not.toContain(secret);
          expect(JSON.stringify([...res.headers])).not.toContain(secret);
        }
      }
    }
    // A basic-auth style header is not a Bearer token either.
    const basic = await fetch(`${r.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Basic ${r.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(userHi),
    });
    expect(basic.status).toBe(401);
    await basic.text();
    // Rejected calls consume nothing from the script.
    const ok = await readSse(await chat(r, userHi));
    expect(textOf(ok)).toBe('first');
  });

  it('takes the token in the query string or a body field as no token at all', async () => {
    const r = await start();
    const res = await fetch(`${r.baseUrl}/v1/chat/completions?token=${r.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...userHi, token: r.token }),
    });
    expect(res.status).toBe(401);
    await res.text();
  });

  it('answers /admin/v1/health without a token and 404 for unknown paths', async () => {
    const r = await start();
    const res = await fetch(`${r.baseUrl}/admin/v1/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', version: expect.any(String) });
    const nf = await fetch(`${r.baseUrl}/nope`, {
      headers: { authorization: `Bearer ${r.token}` },
    });
    expect(nf.status).toBe(404);
    expect((await jsonOf<{ error: { type: string } }>(nf)).error.type).toBe('not_found');
  });

  it('records messages and tools of each request', async () => {
    const r = await start();
    r.script([{ kind: 'text', text: 'a' }]);
    const tools = [{ type: 'function', function: { name: 'read_file', parameters: {} } }];
    const body1 = { ...userHi, tools, messages: [{ role: 'user', content: 'one' }] };
    const body2 = {
      ...userHi,
      messages: [
        { role: 'user', content: 'one' },
        { role: 'assistant', content: 'a' },
        { role: 'user', content: 'two' },
      ],
    };
    await (await chat(r, body1)).text();
    await (await chat(r, body2)).text();
    const chats = r.requests.filter((q) => q.path === '/v1/chat/completions');
    expect(chats).toHaveLength(2);
    expect(chats[0]!.method).toBe('POST');
    expect(chats[0]!.body).toEqual(body1);
    expect((chats[0]!.body as { tools: unknown }).tools).toEqual(tools);
    expect((chats[1]!.body as { messages: unknown[] }).messages).toHaveLength(3);
    expect(chats[1]!.headers['authorization']).toBe(`Bearer ${r.token}`);
    expect(chats[1]!.headers['content-type']).toBe('application/json');
  });

  it("answers a body that is not a JSON object with the relay's 400, and still records it", async () => {
    const r = await start();
    r.script([{ kind: 'text', text: 'a' }]);
    for (const body of ['not json', '', '[1,2]', '"str"']) {
      const res = await fetch(`${r.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${r.token}` },
        body,
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('x-frapto-request-id')).toMatch(/^req_[0-9A-Z]{26}$/);
      expect(await res.json()).toEqual({
        error: { type: 'invalid_request', message: 'request body is not valid JSON' },
      });
    }
    expect(r.requests.slice(-4).map((q) => q.body)).toEqual(['not json', undefined, [1, 2], 'str']);
    // None of them used up the script.
    expect(textOf(await readSse(await chat(r, userHi)))).toBe('a');
  });

  it('consumes one scripted reply per call and repeats the last', async () => {
    const r = await start();
    r.script([
      { kind: 'text', text: 'one' },
      { kind: 'text', text: 'two' },
    ]);
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      const sse = await readSse(await chat(r, userHi));
      seen.push(textOf(sse));
    }
    expect(seen).toEqual(['one', 'two', 'two', 'two']);
    // Scripting again starts from the first reply.
    r.script([{ kind: 'text', text: 'again' }]);
    const sse = await readSse(await chat(r, userHi));
    expect(textOf(sse)).toBe('again');
  });

  it('fails loudly (not with a made-up answer) when no reply is scripted', async () => {
    const r = await start();
    const res = await chat(r, userHi);
    expect(res.status).toBe(500);
    expect((await jsonOf<{ error: { type: string } }>(res)).error.type).toBe('testkit_no_script');
  });

  it('partial_error emits the relay\'s finish_reason:"error" chunk with frapto.partial', async () => {
    const r = await start();
    r.script([{ kind: 'partial_error', afterChunks: 3, message: 'upstream stream interrupted' }]);
    const sse = await readSse(await chat(r, userHi));
    expect(sse.error).toBeUndefined();
    // The relay writes no [DONE] after a stream error (relay/internal/server/chat.go).
    expect(sse.sawDone).toBe(false);
    expect(sse.events).toHaveLength(4); // 3 data chunks + the error chunk
    expect(sse.events.at(-1)).toEqual({
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'error' }],
      error: { type: 'upstream_stream_error', message: 'upstream stream interrupted' },
      frapto: { partial: true },
    });
    // The text sent before the failure is real content a client may have shown.
    expect(JSON.stringify(sse.events.slice(0, 3))).toContain('part');
  });

  it('drop cuts the connection after the chunks without a terminator or [DONE]', async () => {
    const r = await start();
    r.script([{ kind: 'drop', afterChunks: 2 }]);
    const sse = await readSse(await chat(r, userHi));
    expect(sse.sawDone).toBe(false);
    expect(sse.error).toBeDefined();
    expect(sse.events).toHaveLength(2);
  });

  it('http_error answers the given status and JSON body', async () => {
    const r = await start();
    r.script([
      {
        kind: 'http_error',
        status: 503,
        body: { error: { type: 'all_targets_failed', message: 'all targets failed' } },
      },
    ]);
    const res = await chat(r, userHi);
    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.json()).toEqual({
      error: { type: 'all_targets_failed', message: 'all targets failed' },
    });
  });

  it('hang does not answer until the client gives up, and stop() does not wait for it', async () => {
    const r = await start();
    r.script([{ kind: 'hang' }]);
    const ac = new AbortController();
    const p = chat(r, userHi, r.token, ac.signal).then(
      () => 'answered',
      (e: Error) => e.name,
    );
    // Wait until the request has arrived, then make sure nothing came back.
    for (let i = 0; i < 100 && r.requests.length === 0; i++)
      await new Promise((x) => setTimeout(x, 10));
    expect(r.requests).toHaveLength(1);
    const raced = await Promise.race([
      p,
      new Promise((x) => setTimeout(() => x('still waiting'), 150)),
    ]);
    expect(raced).toBe('still waiting');
    ac.abort();
    expect(await p).toBe('AbortError');

    // A second hanging request is still open when the server is stopped.
    const p2 = chat(r, userHi).then(
      () => 'answered',
      () => 'closed',
    );
    for (let i = 0; i < 100 && r.requests.length < 2; i++)
      await new Promise((x) => setTimeout(x, 10));
    const t0 = Date.now();
    await r.stop();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await p2).toBe('closed');
  });

  it('setToken rotates what the server accepts', async () => {
    const r = await start();
    r.script([{ kind: 'text', text: 'x' }]);
    const old = r.token;
    r.setToken('frl_' + 'n'.repeat(43));
    expect(r.token).toBe('frl_' + 'n'.repeat(43));
    const stale = await chat(r, userHi, old);
    expect(stale.status).toBe(401);
    await stale.text();
    const fresh = await chat(r, userHi, r.token);
    expect(fresh.status).toBe(200);
    await fresh.text();
  });

  it('uses a Relay-shaped token (frl_ + 43 base62 characters) unless given one', async () => {
    const a = await start();
    expect(a.token).toMatch(/^frl_[0-9A-Za-z]{43}$/);
    const t = a.token;
    await a.stop();
    const b = await start();
    expect(b.token).not.toBe(t);
    await b.stop();
    const c = await start('custom-token-value');
    expect(c.token).toBe('custom-token-value');
  });

  it('answers a non-streaming request with a chat.completion carrying the frapto object', async () => {
    const r = await start();
    r.script([
      { kind: 'text', text: 'whole answer', usage: { prompt: 3, completion: 2 } },
      { kind: 'tool_calls', calls: [{ name: 'glob', args: { pattern: '*.ts' }, id: 'call_9' }] },
    ]);
    type Whole = {
      object: string;
      choices: { message: unknown; finish_reason: string }[];
      usage?: unknown;
      frapto?: unknown;
    };
    const text = await jsonOf<Whole>(await chat(r, { ...userHi, stream: false }));
    expect(text.object).toBe('chat.completion');
    expect(text.choices[0]!.message).toEqual({ role: 'assistant', content: 'whole answer' });
    expect(text.choices[0]!.finish_reason).toBe('stop');
    expect(text.usage).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
    expect(text.frapto).toEqual({
      route: expect.any(String),
      target: expect.any(String),
      attempts: 1,
    });
    const tool = await jsonOf<Whole>(await chat(r, { ...userHi, stream: false }));
    expect(tool.choices[0]!.finish_reason).toBe('tool_calls');
    expect((tool.choices[0]!.message as { tool_calls: unknown }).tool_calls).toEqual([
      {
        id: 'call_9',
        type: 'function',
        function: { name: 'glob', arguments: '{"pattern":"*.ts"}' },
      },
    ]);
  });

  it('sends a string `args` verbatim so a test can produce malformed tool-call JSON', async () => {
    const r = await start();
    r.script([{ kind: 'tool_calls', calls: [{ name: 'read_file', args: '{"path": "a.t' }] }]);
    const sse = await readSse(await chat(r, userHi));
    expect(toolArgs(sse, 0)).toBe('{"path": "a.t');
  });

  it('writeDiscovery writes relay.json the way the relay does', async () => {
    const r = await start();
    const home = makeTempDir('frapto-testkit-fakehome-');
    dirs.push(home);
    const path = r.writeDiscovery(home);
    expect(path).toBe(join(home, 'run', 'relay.json'));
    const info = JSON.parse(readFileSync(path, 'utf8'));
    expect(info).toMatchObject({
      version: 1,
      pid: process.pid,
      base_url: r.baseUrl,
      token: r.token,
      mode: 'daemon',
    });
    expect(typeof info.relay_version).toBe('string');
    expect(Number.isNaN(Date.parse(info.started_at))).toBe(false);
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(home, 'run')).mode & 0o777).toBe(0o700);
    }
    // No temp file is left next to it.
    expect(readdirSync(join(home, 'run'))).toEqual(['relay.json']);

    // Options replace single fields; the token follows setToken.
    r.setToken('frl_' + 'z'.repeat(43));
    const again = JSON.parse(
      readFileSync(
        r.writeDiscovery(home, { pid: 1, version: 2, baseUrl: 'http://127.0.0.1:9' }),
        'utf8',
      ),
    );
    expect(again).toMatchObject({
      pid: 1,
      version: 2,
      base_url: 'http://127.0.0.1:9',
      token: 'frl_' + 'z'.repeat(43),
    });
  });

  it('stop() closes the port', async () => {
    const r = await start();
    const url = r.baseUrl;
    await r.stop();
    await expect(fetch(`${url}/admin/v1/health`)).rejects.toThrow();
    await r.stop(); // twice is fine
  });
});
