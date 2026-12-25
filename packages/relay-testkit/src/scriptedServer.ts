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
  type StreamOptions,
} from './scripted';

const MAX_BODY = 32 * 1024 * 1024; // the relay's own request limit

export interface ScriptedServerOptions {
  /** Headers added to every answer of the chat handler, errors included (X-Frapto-Request-Id). */
  answerHeaders?: () => Record<string, string>;
  /** Headers added to a successful chat answer (route, target, attempts). */
  resultHeaders?: (reply: ScriptedReply) => Record<string, string>;
  /** A response that replaces the chat answer (401). Runs before the body is judged. */
  guardChat?: (req: RecordedRequest) => { status: number; body: unknown } | undefined;
  /** Judges the request body (400, 404); runs after the guard and before a reply is taken from the script. */
  validateChat?: (req: RecordedRequest) => { status: number; body: unknown } | undefined;
  /** Throws if a reply could not come from the thing being faked. Runs when a script is set. */
  validateScript?: (replies: ScriptedReply[]) => void;
  /** Extra routes; return true when the request was answered. */
  route?: (req: RecordedRequest, res: ServerResponse) => boolean;
  /** `frapto` object of a non-streaming answer (the relay adds one; an upstream does not). */
  frapto?: (reply: ScriptedReply) => unknown;
  /** A `partial_error` ends with the relay's error chunk (a relay); otherwise the stream just breaks (an upstream). */
  streamErrorChunk?: boolean;
}

export interface ScriptedServer {
  port: number;
  requests: RecordedRequest[];
  script(replies: ScriptedReply[]): void;
  /** Lets every stream held by `stallAfterChunks` carry on. */
  releaseStalled(): void;
  stop(): Promise<void>;
}

export function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(`${text}\n`);
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** "req_" + a 26-character ULID, the relay's request id (relay/internal/server/chat.go newRequestID). */
export function newRequestId(): string {
  let t = Date.now();
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32]! + time;
    t = Math.floor(t / 32);
  }
  let rnd = '';
  for (const b of randomBytes(16)) rnd += CROCKFORD[b % 32];
  return `req_${time}${rnd}`;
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

const tick = () => new Promise<void>((r) => setImmediate(r));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function startScriptedServer(o: ScriptedServerOptions = {}): Promise<ScriptedServer> {
  const requests: RecordedRequest[] = [];
  let replies: ScriptedReply[] = [];
  let next = 0;
  let seq = 0;
  let stopping = false;
  const sockets = new Set<Socket>();
  const stalls = new Set<() => void>();

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      // A broken test client must not take the server down.
      res.destroy();
    });
  });
  server.on('connection', (s) => {
    s.setNoDelay(true); // so fragments really go out as separate packets
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });

  interface Life {
    /** The server cut the connection on purpose (drop, partial_error): not an abort. */
    cut: boolean;
    aborted: boolean;
    closed: Promise<void>;
  }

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
    const life: Life = {
      cut: false,
      aborted: false,
      closed: new Promise<void>((r) => res.once('close', r)),
    };
    res.once('close', () => {
      if (!res.writableFinished && !life.cut && !stopping) life.aborted = true;
    });
    const rec = { method: req.method ?? 'GET', path, headers, body } as RecordedRequest;
    Object.defineProperty(rec, 'aborted', { get: () => life.aborted, enumerable: false });
    Object.defineProperty(rec, 'closed', { value: life.closed, enumerable: false });
    requests.push(rec);

    if (o.route?.(rec, res)) return;
    if (rec.method === 'POST' && path === '/v1/chat/completions') {
      // Authentication comes first, as in the relay: a caller without a token never gets its body judged.
      const g = o.guardChat?.(rec);
      if (g) {
        json(res, g.status, g.body);
        return;
      }
      if (raw === 'too_large') {
        json(
          res,
          413,
          { error: { type: 'request_too_large', message: 'request body exceeds 32 MiB' } },
          o.answerHeaders?.(),
        );
        return;
      }
      const v = o.validateChat?.(rec);
      if (v) {
        json(res, v.status, v.body, o.answerHeaders?.());
        return;
      }
      await chat(rec, res, life);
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

  function write(res: ServerResponse, s: string | Buffer): Promise<void> {
    return new Promise((resolve) => {
      if (res.destroyed) return resolve();
      res.write(s, () => resolve());
    });
  }

  /** Writes one event whole, or in `fragment`-byte pieces a tick apart. */
  async function emit(res: ServerResponse, text: string, opt: StreamOptions): Promise<void> {
    if (opt.chunkDelayMs) await sleep(opt.chunkDelayMs);
    const n = opt.fragment;
    if (!n || n < 1) return write(res, text);
    const buf = Buffer.from(text, 'utf8');
    for (let i = 0; i < buf.length && !res.destroyed; i += n) {
      await write(res, buf.subarray(i, i + n));
      await tick();
    }
  }

  /** Holds the connection silently until the client leaves or the test releases it. */
  function stall(life: Life): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        stalls.delete(done);
        resolve();
      };
      stalls.add(done);
      void life.closed.then(done);
    });
  }

  async function sendEvents(
    res: ServerResponse,
    events: string[],
    opt: StreamOptions,
    life: Life,
  ): Promise<void> {
    for (let i = 0; i < events.length; i++) {
      if (opt.stallAfterChunks !== undefined && i === opt.stallAfterChunks) await stall(life);
      if (res.destroyed) return;
      await emit(res, events[i]!, opt);
    }
  }

  async function cut(res: ServerResponse, life: Life): Promise<void> {
    life.cut = true;
    await tick(); // let what was written leave first
    res.destroy(); // no terminating chunk, no [DONE]
  }

  async function chat(rec: RecordedRequest, res: ServerResponse, life: Life): Promise<void> {
    const reply = take();
    const answer = o.answerHeaders?.() ?? {};
    if (!reply) {
      json(
        res,
        500,
        { error: { type: 'testkit_no_script', message: 'no reply was scripted for this call' } },
        answer,
      );
      return;
    }
    const b = (typeof rec.body === 'object' && rec.body !== null ? rec.body : {}) as Record<
      string,
      unknown
    >;
    const stream = b['stream'] === true;
    const so = b['stream_options'];
    const includeUsage =
      typeof so === 'object' &&
      so !== null &&
      (so as Record<string, unknown>)['include_usage'] === true;
    const ctx = {
      id: `chatcmpl-${++seq}-${randomBytes(4).toString('hex')}`,
      model: typeof b['model'] === 'string' ? b['model'] : 'fake-model',
      created: Math.floor(Date.now() / 1000),
    };

    if (reply.kind === 'hang') return; // no answer; stop() or the client ends it
    if (reply.kind === 'http_error') {
      json(res, reply.status, reply.body, answer);
      return;
    }
    if (!stream) {
      if (reply.kind === 'drop') {
        life.cut = true;
        res.destroy();
        return;
      }
      if (reply.kind === 'partial_error') {
        json(res, 502, { error: { type: 'upstream_error', message: reply.message } }, answer);
        return;
      }
      if (reply.kind === 'raw') {
        json(res, 500, { error: { type: 'testkit_raw_needs_stream' } }, answer);
        return;
      }
      const body = completionBody(reply, ctx);
      const f = o.frapto?.(reply);
      if (f !== undefined) body['frapto'] = f;
      res.writeHead(200, {
        'content-type': 'application/json',
        ...answer,
        ...o.resultHeaders?.(reply),
      });
      res.end(`${JSON.stringify(body)}\n`);
      return;
    }

    if ((reply.kind === 'drop' || reply.kind === 'partial_error') && reply.afterChunks < 1) {
      await cut(res, life); // before any response
      return;
    }
    const opt: StreamOptions =
      reply.kind === 'text' || reply.kind === 'tool_calls' || reply.kind === 'raw' ? reply : {};
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      ...answer,
      ...o.resultHeaders?.(reply),
    });
    res.flushHeaders();

    if (reply.kind === 'drop' || reply.kind === 'partial_error') {
      for (const c of partialChunks(reply.afterChunks, ctx)) await write(res, sseEvent(c));
      if (reply.kind === 'partial_error' && o.streamErrorChunk) {
        // Only the relay itself writes this chunk; an upstream just breaks the stream.
        await write(res, sseEvent(streamErrorChunk(reply.message)));
        res.end();
      } else {
        await cut(res, life);
      }
      return;
    }
    if (reply.kind === 'raw') {
      const events = reply.events.map((e) => (typeof e === 'string' ? e : sseEvent(e)));
      if (reply.done) events.push(sseEvent('[DONE]'));
      await sendEvents(res, events, opt, life);
      if (!res.destroyed) res.end();
      return;
    }
    const events = streamChunks(reply, ctx, includeUsage).map((c) => sseEvent(c));
    events.push(sseEvent('[DONE]'));
    // A stall always comes before [DONE], even when asked for later.
    const stallAt =
      opt.stallAfterChunks === undefined
        ? undefined
        : Math.min(opt.stallAfterChunks, events.length - 1);
    await sendEvents(
      res,
      events,
      stallAt === undefined ? opt : { ...opt, stallAfterChunks: stallAt },
      life,
    );
    if (!res.destroyed) res.end();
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
      o.validateScript?.(r);
      replies = [...r];
      next = 0;
    },
    releaseStalled() {
      for (const f of [...stalls]) f();
    },
    stop() {
      stopped ??= new Promise<void>((resolve) => {
        stopping = true;
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
        for (const f of [...stalls]) f();
      });
      return stopped;
    },
  };
}
