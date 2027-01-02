// SPDX-License-Identifier: Apache-2.0
// createRunTurnDeps is the one place where the real token mask, the real backend and the WebView's fetch are
// wired together (review I3). The other tests build their own deps; these go through the real wiring, with a
// fake `fetch` standing in for the relay.
import { Secret } from '@frapto/api-client';
import { describe, expect, it, vi } from 'vitest';
import { createRunTurnDeps, MAX_ANSWER_BYTES, runTurn } from './runTurn';
import { REQ, fold } from './testkit';
import { utf8Length, type TurnAction } from './turn';

// Not shaped like a known key (no frl_ or sk- prefix), so only the redactor built from the token itself can mask it.
const RELAY_TOKEN = 'tok-relay-ZQ93xkLm41-plainvalue';
const enc = new TextEncoder();

const chunk = (delta: object, finish?: string): string =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;

function sse(parts: string[]): Response {
  let i = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (i >= parts.length) return c.close();
        c.enqueue(enc.encode(parts[i++]));
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

interface Seen {
  url: string;
  init: RequestInit;
}

function fakeFetch(respond: (n: number) => Response | Promise<Response>): {
  fetch: typeof fetch;
  seen: Seen[];
} {
  const seen: Seen[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init: init ?? {} });
    return respond(seen.length);
  }) as typeof fetch;
  return { fetch: f, seen };
}

function depsOver(f: typeof fetch) {
  return createRunTurnDeps({
    baseUrl: 'http://127.0.0.1:43123',
    token: new Secret(RELAY_TOKEN),
    fetch: f,
  });
}

async function turn(f: typeof fetch, signal: AbortSignal = new AbortController().signal) {
  const actions: TurnAction[] = [];
  const deps = depsOver(f);
  // No animation frame in the test: flush at once.
  deps.scheduleFlush = (fn) => {
    fn();
    return () => {};
  };
  await runTurn(REQ, signal, deps, (a) => actions.push(a));
  return { actions, state: fold(actions) };
}

describe('createRunTurnDeps: the real wiring', () => {
  it('masks the relay token in the answer, even when it is split across two chunks', async () => {
    const { fetch: f } = fakeFetch(() =>
      sse([
        chunk({ content: `the key is ${RELAY_TOKEN.slice(0, 12)}` }),
        chunk({ content: `${RELAY_TOKEN.slice(12)} and more` }),
        chunk({}, 'stop'),
        'data: [DONE]\n\n',
      ]),
    );
    const { actions, state } = await turn(f);
    expect(state.status).toBe('complete');
    expect(state.text).not.toContain(RELAY_TOKEN);
    expect(state.text).not.toContain(RELAY_TOKEN.slice(0, 12));
    expect(JSON.stringify(actions)).not.toContain(RELAY_TOKEN);
    expect(state.text).toContain('and more');
  });

  it('masks the token in text a broken stream carries inside its error', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(chunk({ content: `partial ${RELAY_TOKEN} text` })));
        c.error(new Error('socket closed'));
      },
    });
    const { fetch: f } = fakeFetch(
      () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const { actions, state } = await turn(f);
    expect(state.status).toBe('unknown');
    expect(JSON.stringify(actions)).not.toContain(RELAY_TOKEN);
    expect(state.text).not.toContain(RELAY_TOKEN);
  });

  it('sends the token only in the authorization header, never in the url or the body', async () => {
    const { fetch: f, seen } = fakeFetch(() =>
      sse([chunk({ content: 'hi' }), chunk({}, 'stop'), 'data: [DONE]\n\n']),
    );
    await turn(f);
    expect(seen).toHaveLength(1);
    const { url, init } = seen[0]!;
    expect(url).toBe('http://127.0.0.1:43123/v1/chat/completions');
    expect(url).not.toContain(RELAY_TOKEN);
    const headers = init.headers as Record<string, string>;
    expect(headers['authorization']).toBe(`Bearer ${RELAY_TOKEN}`);
    for (const [k, v] of Object.entries(headers)) {
      if (k !== 'authorization') expect(v).not.toContain(RELAY_TOKEN);
    }
    expect(String(init.body)).not.toContain(RELAY_TOKEN);
    expect(init.method).toBe('POST');
    // Review R03: the page's fetch follows redirects unless told not to, and this request carries the token.
    expect(init.redirect).toBe('error');
    expect(init.credentials).toBeUndefined();
  });

  it('cuts the answer at the 256 KiB limit and stops reading the stream', async () => {
    let pulls = 0;
    const big = 'é'.repeat(4096); // 8 KiB per chunk
    const { fetch: f } = fakeFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              pulls++;
              c.enqueue(enc.encode(chunk({ content: big })));
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const { actions, state } = await turn(f);
    expect(state.status).toBe('partial');
    expect(state.truncated).toBe(true);
    expect(utf8Length(state.text)).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
    expect(utf8Length(state.text)).toBe(MAX_ANSWER_BYTES);
    expect(actions.at(-1)).toEqual({ type: 'cap' });
    // Stopped reading: far fewer pulls than an endless stream would have served.
    expect(pulls).toBeLessThan(64);
  });

  it("passes the caller's stop to fetch, and a stop ends the turn as a stop", async () => {
    const ac = new AbortController();
    let fetchSignal: AbortSignal | undefined;
    const { fetch: f } = fakeFetch(() => new Promise<Response>(() => {}));
    const wrapped = ((input: string | URL | Request, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      return f(input, init);
    }) as typeof fetch;
    const done = turn(wrapped, ac.signal);
    // Until fetch has been called the page holds no signal: wait for that event, not for a moment.
    await vi.waitFor(() => expect(fetchSignal).toBeDefined());
    expect(fetchSignal!.aborted).toBe(false);
    ac.abort();
    const { state } = await done;
    expect(fetchSignal!.aborted).toBe(true);
    expect(state.status).toBe('stopped');
  });

  it('a signal that is already aborted never calls fetch', async () => {
    const ac = new AbortController();
    ac.abort();
    const { fetch: f, seen } = fakeFetch(() => sse([]));
    const { state } = await turn(f, ac.signal);
    expect(seen).toHaveLength(0);
    expect(state.status).toBe('stopped');
  });

  it('builds one display stream per turn (they hold state)', () => {
    const deps = depsOver(fakeFetch(() => sse([])).fetch);
    expect(deps.display()).not.toBe(deps.display());
  });
});

describe('createRunTurnDeps: a 401 (decision: no refresh on the browser chat path)', () => {
  // The relay token changes at every relay start. relay-client can re-discover the connection and send the
  // POST once more, but the desktop chat path does not give it a `refresh`: a chat POST is never sent
  // twice behind the person's back. A 401 is the explicit `auth` outcome instead, shown as "reconnect" by
  // the screen (the connection layer re-reads the token on its own retry). The relay answers 401 before
  // it does any work, so the outcome is known: the turn failed, it is not "unknown".
  it('is an explicit auth failure, sent once, with no second POST', async () => {
    const { fetch: f, seen } = fakeFetch(
      () =>
        new Response(JSON.stringify({ error: { type: 'unauthorized', message: 'bad token' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const { state } = await turn(f);
    expect(seen).toHaveLength(1);
    expect(state.status).toBe('failed');
    expect(state.errorCode).toBe('auth');
  });

  it('does not let the relay message or the token into state', async () => {
    const { fetch: f } = fakeFetch(
      () =>
        new Response(
          JSON.stringify({ error: { type: 'unauthorized', message: `rejected ${RELAY_TOKEN}` } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
    );
    const { actions, state } = await turn(f);
    expect(JSON.stringify(actions)).not.toContain(RELAY_TOKEN);
    expect(JSON.stringify(state)).not.toContain('rejected');
  });

  it('is the same with an empty body', async () => {
    const { fetch: f, seen } = fakeFetch(() => new Response('', { status: 401 }));
    const { state } = await turn(f);
    expect(seen).toHaveLength(1);
    expect(state.errorCode).toBe('auth');
  });
});

describe('createRunTurnDeps: a refusal from the relay is never sent again', () => {
  // 429, 500 and 503 are answers the relay itself gives (rate limited, internal error, every target failed).
  // The request may have cost money or been partly handled, and a resend is the person's choice, never ours:
  // exactly one POST per status, and the turn ends as failed (the outcome is known), not as unknown.
  it.each([
    [429, 'rate_limited'],
    [500, 'internal_error'],
    [503, 'all_targets_failed'],
    [400, 'bad_request'],
  ])('%i is sent once and ends as failed', async (status, type) => {
    const { fetch: f, seen } = fakeFetch(
      () =>
        new Response(JSON.stringify({ error: { type, message: 'PEER WORDS' } }), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const { state } = await turn(f);
    expect(seen).toHaveLength(1);
    expect(state.status).toBe('failed');
    expect(state.errorCode).not.toBe('auth');
    expect(JSON.stringify(state)).not.toContain('PEER WORDS');
  });
});
