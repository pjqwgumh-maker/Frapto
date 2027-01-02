// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Secret } from '@frapto/api-client';
import { describe, expect, it } from 'vitest';
import {
  carriesToken,
  createRelayBackend,
  RelayHttpError,
  RelayNetworkError,
  safeText,
  StreamInterrupted,
  type ChatEvent,
  type ChatRequest,
} from './browser';

const here = dirname(fileURLToPath(import.meta.url));

/** Every file reachable from `entry` by relative imports / re-exports (static, dynamic, `import type`). */
function reachable(entry: string): Map<string, string> {
  const seen = new Map<string, string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    const src = readFileSync(file, 'utf8');
    seen.set(file, src);
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*'(\.[^']*)'/g)) {
      queue.push(resolve(dirname(file), m[1]!.replace(/\.js$/, '') + '.ts'));
    }
  }
  return seen;
}

const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('@frapto/relay-client/browser: what it is built from', () => {
  const files = reachable(resolve(here, 'browser.ts'));

  it('browser entry graph imports no node: module and no discovery/directFetch/media', () => {
    expect(files.size).toBeGreaterThanOrEqual(5); // browser, chatCore, errors, sse, bytes, connection
    const names = [...files.keys()].map((f) => f.slice(here.length + 1));
    for (const banned of [
      'directFetch.ts',
      'discovery.ts',
      'media.ts',
      'chat.ts',
      'dirs.ts',
      'index.ts',
    ]) {
      expect(names, banned).not.toContain(banned);
    }
    for (const [file, src] of files) {
      expect(src, file).not.toMatch(/['"]node:/);
      expect(src, file).not.toMatch(/\brequire\(/);
      // The only package it may name is the api-client, and only for the Secret *type*.
      for (const m of src.matchAll(/^\s*(import|export)\s[^;]*?from\s*'([^.'][^']*)'/gm)) {
        expect(m[2], file).toBe('@frapto/api-client');
        expect(m[0], file).toMatch(/^\s*import type\b/);
      }
      expect(src, file).not.toMatch(/import\s*\(/); // no dynamic import that could pull node code in later
    }
  });

  it('browser entry source does not reference Buffer or process', () => {
    for (const [file, src] of files) {
      const code = stripComments(src);
      expect(code, file).not.toMatch(/\bBuffer\b/);
      expect(code, file).not.toMatch(/\bprocess\b/);
    }
  });
});

describe('@frapto/relay-client/browser: createRelayBackend', () => {
  const enc = new TextEncoder();
  const chunkObj = (delta: unknown, finish: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const REQ: ChatRequest = {
    model: 'frapto/auto',
    messages: [{ role: 'user', content: 'こんにちは' }],
  };
  const conn = {
    baseUrl: 'http://127.0.0.1:9',
    token: new Secret('frl_unit_token'),
    source: 'env' as const,
    warnings: [],
  };

  function fetchOf(
    body: string,
    record?: { init?: RequestInit | undefined; url?: string },
  ): typeof fetch {
    const bytes = enc.encode(body);
    return (async (input: string | URL | Request, init?: RequestInit) => {
      if (record) {
        record.url = String(input);
        record.init = init;
      }
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (sent) return c.close();
            sent = true;
            c.enqueue(bytes); // the whole scripted body, then EOF
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof fetch;
  }

  async function run(f: typeof fetch): Promise<{ events: ChatEvent[]; error?: unknown }> {
    const events: ChatEvent[] = [];
    try {
      for await (const e of createRelayBackend(conn, { fetch: f }).stream(
        REQ,
        new AbortController().signal,
      ))
        events.push(e);
    } catch (error) {
      return { events, error };
    }
    return { events };
  }

  it('browser createRelayBackend requires an injected fetch', () => {
    // @ts-expect-error fetch is a required option of the browser entry
    expect(() => createRelayBackend(conn, {})).toThrow(TypeError);
    // @ts-expect-error the options argument itself is required
    expect(() => createRelayBackend(conn)).toThrow(TypeError);
    // @ts-expect-error a non-function is refused as well
    expect(() => createRelayBackend(conn, { fetch: 'nope' })).toThrow(TypeError);
    expect(() => createRelayBackend(conn, { fetch: fetchOf('') })).not.toThrow();
  });

  it('browser backend streams text events from a scripted SSE body', async () => {
    const rec: { init?: RequestInit | undefined; url?: string } = {};
    const out = await run(
      fetchOf(
        chunkObj({ role: 'assistant', content: '' }) +
          chunkObj({ content: 'こん' }) +
          chunkObj({ content: 'にちは' }) +
          chunkObj({}, 'stop') +
          'data: [DONE]\n\n',
        rec,
      ),
    );
    expect(out.error).toBeUndefined();
    expect(
      out.events
        .filter((e) => e.type === 'text')
        .map((e) => (e as { delta: string }).delta)
        .join(''),
    ).toBe('こんにちは');
    const done = out.events.find((e) => e.type === 'done');
    expect(done).toMatchObject({
      type: 'done',
      finishReason: 'stop',
      partial: false,
      toolCalls: [],
    });
    // It used the injected fetch, against the relay's chat endpoint, with the token only in the header.
    expect(rec.url).toBe('http://127.0.0.1:9/v1/chat/completions');
    expect(rec.url).not.toContain('frl_unit_token');
    const headers = rec.init?.headers as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer frl_unit_token');
    expect(String(rec.init?.body)).not.toContain('frl_unit_token');
    // The injected fetch is the page's own and follows redirects unless told not to (review R03).
    expect(rec.init?.redirect).toBe('error');
    expect(JSON.parse(String(rec.init?.body))).toMatchObject({
      model: 'frapto/auto',
      stream: true,
    });
  });

  it('browser backend maps a mid-stream cut to StreamInterrupted with partialText', async () => {
    // Text arrives, then the body ends without a finish_reason and without [DONE].
    const out = await run(fetchOf(chunkObj({ content: '途中' }) + chunkObj({ content: 'まで' })));
    expect(out.error).toBeInstanceOf(StreamInterrupted);
    const e = out.error as StreamInterrupted;
    expect(e.reason).toBe('dropped');
    expect(e.partialText).toBe('途中まで');
    expect(e.outcomeUnknown).toBe(true);
    expect(out.events.some((x) => x.type === 'done')).toBe(false);
  });

  it('maps an HTTP refusal to RelayHttpError without the token and a dead fetch to RelayNetworkError', async () => {
    const refuse = (async () =>
      new Response(
        JSON.stringify({ error: { type: 'gateway_timeout', message: 'leak frl_unit_token here' } }),
        {
          status: 504,
          headers: { 'content-type': 'application/json' },
        },
      )) as unknown as typeof fetch;
    const a = await run(refuse);
    expect(a.error).toBeInstanceOf(RelayHttpError);
    expect((a.error as RelayHttpError).status).toBe(504);
    expect(String((a.error as Error).message)).not.toContain('frl_unit_token');

    const dead = (async () => {
      throw new TypeError('fetch failed http://127.0.0.1:9/ frl_unit_token');
    }) as unknown as typeof fetch;
    const b = await run(dead);
    expect(b.error).toBeInstanceOf(RelayNetworkError);
    expect(String((b.error as Error).message)).not.toContain('frl_unit_token');
  });

  it('re-exports the token-scrubbing helpers', () => {
    const s = new Secret('frl_unit_token');
    expect(carriesToken('x frl_unit_token y', s)).toBe(true);
    expect(safeText('x frl_unit_token y', s, 100)).not.toContain('frl_unit_token');
  });
});
