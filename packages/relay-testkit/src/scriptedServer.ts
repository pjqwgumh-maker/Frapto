// SPDX-License-Identifier: Apache-2.0
//
// The HTTP server both fakes are built on (node:http only): it records every
// request, hands out scripted replies one per chat call (the last repeats),
// and renders them as OpenAI chat completions.

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import {
  completionBody,
  partialChunks,
  sseEvent,
  streamChunks,
  streamErrorChunk,
  type RecordedRequest,
  type ScriptedReply,
} from './scripted';

const MAX_BODY = 32 * 1024 * 1024; // the relay's own request limit

export interface ScriptedServerOptions {
  /** Headers added to every answer to a chat call (not to errors). */
  resultHeaders?: () => Record<string, string>;
  /** A response that replaces the chat answer (e.g. 401), or undefined to go on. */
  guardChat?: (req: RecordedRequest) => { status: number; body: unknown } | undefined;
  /** Extra routes; return true when the request was answered. */
  route?: (req: RecordedRequest, res: ServerResponse) => boolean;
  /** `frapto` object of a non-streaming answer (the relay adds one; an upstream does not). */
  frapto?: () => unknown;
  /** A `partial_error` ends with the relay's error chunk (a relay); otherwise the stream just breaks (an upstream). */
  streamErrorChunk?: boolean;
}

export interface ScriptedServer {
  port: number;
  requests: RecordedRequest[];
  script(replies: ScriptedReply[]): void;
  stop(): Promise<void>;
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(`${text}\n`);
}

function readBody(req: IncomingMessage): Promise<string | 'too_large'> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on('data', (b: Buffer) => {
      size += b.length;
      if (size <= MAX_BODY) parts.push(b);
    });
    req.on('end', () =>
      resolve(size > MAX_BODY ? 'too_large' : Buffer.concat(parts).toString('utf8')),
    );
    req.on('error', reject);
  });
}

function write(res: ServerResponse, s: string): Promise<void> {
  return new Promise((resolve) => {
    res.write(s, () => resolve());
  });
}

export async function startScriptedServer(o: ScriptedServerOptions = {}): Promise<ScriptedServer> {
  const requests: RecordedRequest[] = [];
  let replies: ScriptedReply[] = [];
  let next = 0;
  let seq = 0;
  const sockets = new Set<Socket>();

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      // A broken test client must not take the server down.
      res.destroy();
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req);
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    let body: unknown = raw;
    if (raw !== 'too_large') {
      try {
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const rec: RecordedRequest = { method: req.method ?? 'GET', path, headers, body };
    requests.push(rec);

    if (raw === 'too_large') {
      json(res, 413, {
        error: { type: 'request_too_large', message: 'request body exceeds 32 MiB' },
      });
      return;
    }
    if (o.route?.(rec, res)) return;
    if (rec.method === 'POST' && path === '/v1/chat/completions') {
      const g = o.guardChat?.(rec);
      if (g) {
        json(res, g.status, g.body);
        return;
      }
      await chat(rec, res);
      return;
    }
    json(res, 404, { error: { type: 'not_found', message: 'not found' } });
  }

  function take(): ScriptedReply | undefined {
    if (replies.length === 0) return undefined;
    const r = replies[Math.min(next, replies.length - 1)];
    next++;
    return r;
  }

  async function chat(rec: RecordedRequest, res: ServerResponse): Promise<void> {
    const reply = take();
    if (!reply) {
      json(res, 500, {
        error: { type: 'testkit_no_script', message: 'no reply was scripted for this call' },
      });
      return;
    }
    const b = (typeof rec.body === 'object' && rec.body !== null ? rec.body : {}) as Record<
      string,
      unknown
    >;
    const stream = b['stream'] === true;
    const ctx = {
      id: `chatcmpl-${++seq}-${randomBytes(4).toString('hex')}`,
      model: typeof b['model'] === 'string' ? b['model'] : 'fake-model',
      created: Math.floor(Date.now() / 1000),
    };

    if (reply.kind === 'hang') return; // no answer; stop() or the client ends it
    if (reply.kind === 'http_error') {
      json(res, reply.status, reply.body);
      return;
    }
    if (!stream) {
      if (reply.kind === 'drop') {
        res.destroy();
        return;
      }
      if (reply.kind === 'partial_error') {
        json(res, 502, { error: { type: 'upstream_error', message: reply.message } });
        return;
      }
      const body = completionBody(reply, ctx);
      const f = o.frapto?.();
      if (f !== undefined) body['frapto'] = f;
      res.writeHead(200, { 'content-type': 'application/json', ...o.resultHeaders?.() });
      res.end(`${JSON.stringify(body)}\n`);
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      ...o.resultHeaders?.(),
    });
    res.flushHeaders();
    if (reply.kind === 'drop' || reply.kind === 'partial_error') {
      for (const c of partialChunks(reply.afterChunks, ctx)) await write(res, sseEvent(c));
      if (reply.kind === 'partial_error' && o.streamErrorChunk) {
        // Only the relay itself writes this chunk; an upstream just breaks the stream.
        await write(res, sseEvent(streamErrorChunk(reply.message)));
        res.end();
      } else {
        await new Promise((r) => setImmediate(r)); // let the headers out first
        res.destroy(); // no terminating chunk, no [DONE]
      }
      return;
    }
    for (const c of streamChunks(reply, ctx)) await write(res, sseEvent(c));
    await write(res, sseEvent('[DONE]'));
    res.end();
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  let stopped: Promise<void> | undefined;
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    script(r) {
      replies = [...r];
      next = 0;
    },
    stop() {
      stopped ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
      });
      return stopped;
    },
  };
}
