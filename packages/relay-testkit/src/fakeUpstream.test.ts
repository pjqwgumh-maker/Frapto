// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest';
import { startFakeUpstream, type FakeUpstream } from './fakeUpstream';
import { jsonOf, readSse, textOf, toolArgs, toolFragments } from './sseTestUtil';

let up: FakeUpstream | undefined;
afterEach(async () => {
  await up?.stop();
  up = undefined;
});

async function start(): Promise<FakeUpstream> {
  up = await startFakeUpstream();
  return up;
}

const post = (u: FakeUpstream, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${u.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('fakeUpstream', () => {
  it('has a base URL ending in /v1 on the loopback interface', async () => {
    const u = await start();
    expect(u.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  });

  it('streams a scripted text answer and a tool call as OpenAI chunks', async () => {
    const u = await start();
    u.script([
      { kind: 'text', text: 'hello there', chunks: 3 },
      { kind: 'tool_calls', calls: [{ name: 'write_file', args: { path: 'x', content: 'y' } }] },
    ]);
    const a = await readSse(await post(u, { model: 'm', stream: true, messages: [] }));
    expect(a.sawDone).toBe(true);
    expect(textOf(a)).toBe('hello there');
    const b = await readSse(await post(u, { model: 'm', stream: true, messages: [] }));
    expect(toolFragments(b)[0]!.function.name).toBe('write_file');
    expect(JSON.parse(toolArgs(b, 0))).toEqual({
      path: 'x',
      content: 'y',
    });
  });

  it('records what the relay sent, including its Authorization header', async () => {
    const u = await start();
    u.script([{ kind: 'text', text: 'a' }]);
    const body = { model: 'm', stream: true, messages: [{ role: 'user', content: 'q' }] };
    await (await post(u, body, { authorization: 'Bearer upstream-key' })).text();
    expect(u.requests).toHaveLength(1);
    expect(u.requests[0]).toMatchObject({
      method: 'POST',
      path: '/v1/chat/completions',
      body,
    });
    expect(u.requests[0]!.headers['authorization']).toBe('Bearer upstream-key');
  });

  it('needs no key (a relay provider with keys = [] sends none)', async () => {
    const u = await start();
    u.script([{ kind: 'text', text: 'a' }]);
    const res = await post(u, { model: 'm', messages: [] });
    expect(res.status).toBe(200);
    await res.text();
  });

  it('lists one model so a relay model sync gets a valid answer', async () => {
    const u = await start();
    const res = await fetch(`${u.baseUrl}/models`);
    expect(res.status).toBe(200);
    const j = await jsonOf<{ object: string; data: unknown[] }>(res);
    expect(j.object).toBe('list');
    expect(j.data.length).toBeGreaterThan(0);
  });

  it('answers http_error, drop and partial_error', async () => {
    const u = await start();
    u.script([
      {
        kind: 'http_error',
        status: 429,
        body: { error: { message: 'slow down', type: 'rate_limit' } },
      },
      { kind: 'drop', afterChunks: 2 },
      { kind: 'partial_error', afterChunks: 2, message: 'boom' },
    ]);
    const e = await post(u, { stream: true });
    expect(e.status).toBe(429);
    expect(await e.json()).toEqual({ error: { message: 'slow down', type: 'rate_limit' } });
    const d = await readSse(await post(u, { stream: true }));
    expect(d.sawDone).toBe(false);
    expect(d.error).toBeDefined();
    // An upstream cannot write the relay's chunk; it breaks the stream and the relay reports it.
    const p = await readSse(await post(u, { stream: true }));
    expect(p.sawDone).toBe(false);
    expect(p.error).toBeDefined();
  });

  it('hang never answers and stop() still returns', async () => {
    const u = await start();
    u.script([{ kind: 'hang' }]);
    const p = post(u, { stream: true }).then(
      () => 'answered',
      () => 'closed',
    );
    for (let i = 0; i < 100 && u.requests.length === 0; i++)
      await new Promise((x) => setTimeout(x, 10));
    await u.stop();
    expect(await p).toBe('closed');
  });
});
