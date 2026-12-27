// SPDX-License-Identifier: Apache-2.0
//
// Test support for the media tools: a scripted MediaClient (in memory, counts every call), real image and video
// header bytes, and a loopback HTTP server for the tests that need the real media client. Not part of the
// package's public surface. (The fake Relay of relay-testkit has no media endpoints.)

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFile } from 'node:fs/promises';
import { RelayHttpError, type MediaClient } from '@frapto/relay-client';
import type { Clock, TimerHandle } from '../clock.js';
import { fakeClock } from '../clock.testkit.js';
import { createDisplay } from '../display.js';
import { createRedactor } from '../redact.js';
import { createSessionSpend, type MediaPort } from './mediaCommon.js';

export const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(300, 7),
]);
export const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypisom'),
  Buffer.alloc(300, 9),
]);
export const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);

export type Calls = {
  generateImage: unknown[];
  estimateVideo: unknown[];
  submitVideo: unknown[];
  getJob: unknown[];
  cancelJob: unknown[];
  downloadFile: unknown[];
};

export interface Stub {
  client: MediaClient;
  calls: Calls;
}

/** What `downloadFile` writes into the file it is given (a test changes it before the call). */
export const bytesOf = { next: PNG as Buffer };

export function stubClient(
  over: Partial<MediaClient> = {},
  body: () => Buffer = () => bytesOf.next,
): Stub {
  const calls: Calls = {
    generateImage: [],
    estimateVideo: [],
    submitVideo: [],
    getJob: [],
    cancelJob: [],
    downloadFile: [],
  };
  const impl: MediaClient = {
    generateImage: () => Promise.resolve({ fileIds: ['img_1'] }),
    estimateVideo: () => Promise.resolve({ estCostUsd: 0.5, known: true }),
    submitVideo: () => Promise.resolve({ jobId: 'job_1' }),
    getJob: () => Promise.resolve({ status: 'succeeded' as const, fileId: 'vid_1' }),
    cancelJob: () => Promise.resolve(),
    async downloadFile(_id, o) {
      const b = body();
      if (b.length > o.maxBytes)
        throw new RelayHttpError(
          502,
          'too_large',
          'the file is over the size limit',
          undefined,
          false,
        );
      await writeFile(o.destPath, b);
      return { bytes: b.length, head: new Uint8Array(b.subarray(0, 64)) };
    },
    ...over,
  };
  // every call is counted, whatever the test put in place of the default answer
  const client: MediaClient = {
    generateImage: (r, s) => (
      calls.generateImage.push({ ...r, signal: s }),
      impl.generateImage(r, s)
    ),
    estimateVideo: (r, s) => (
      calls.estimateVideo.push({ ...r, signal: s }),
      impl.estimateVideo(r, s)
    ),
    submitVideo: (r, s) => (calls.submitVideo.push({ ...r, signal: s }), impl.submitVideo(r, s)),
    getJob: (id, s) => (calls.getJob.push({ id, signal: s }), impl.getJob(id, s)),
    cancelJob: (id, s) => (calls.cancelJob.push({ id, signal: s }), impl.cancelJob(id, s)),
    downloadFile: (id, o) => (calls.downloadFile.push({ id, ...o }), impl.downloadFile(id, o)),
  };
  return { client, calls };
}

export function makePort(
  client: MediaClient,
  over: Partial<MediaPort> = {},
): MediaPort & { clock: TestClock } {
  const clock = testClock();
  let n = 0;
  return {
    client,
    imageModel: 'image',
    videoRoute: 'video',
    outputDir: 'generated',
    imageMaxCostUsd: 1,
    videoMaxCostUsd: 5,
    videoMaxWaitMs: 60_000,
    sessionMaxCostUsd: 10,
    spend: createSessionSpend(10),
    display: createDisplay(createRedactor([])),
    estimateTimeoutMs: 200,
    pollMs: 1000,
    now: () => new Date(Date.UTC(2026, 11, 27, 10, 15, 0)),
    rand: () => (n++).toString(16).padStart(8, '0'),
    ...over,
    clock,
  };
}

// ---------------------------------------------------------------- a clock that says when it is waited on

export interface TestClock extends Clock {
  advance(ms: number): Promise<void>;
  /** When the earliest timer that is still waiting is due (fake time), or undefined when nothing waits. */
  nextDue(): number | undefined;
}

/** The package's fake clock plus a view of the timers that wait: a test can move time exactly to the next one. */
export function testClock(): TestClock {
  const inner = fakeClock();
  const live = new Map<number, number>();
  let id = 0;
  const clock: TestClock = {
    now: () => inner.now(),
    setTimeout(fn, ms): TimerHandle {
      const k = id++;
      live.set(k, inner.now() + Math.max(0, ms));
      const h = inner.setTimeout(() => {
        live.delete(k);
        fn();
      }, ms);
      return {
        cancel: () => {
          live.delete(k);
          h.cancel();
        },
      };
    },
    sleep(ms, signal) {
      const abort = (): Error =>
        Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      if (signal?.aborted === true) return Promise.reject(abort());
      return new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          h.cancel();
          reject(abort());
        };
        const h = clock.setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    advance: (ms) => inner.advance(ms),
    nextDue: () => (live.size === 0 ? undefined : Math.min(...live.values())),
  };
  return clock;
}

// ---------------------------------------------------------------- a loopback relay with the media endpoints

export interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}
export type Handler = (req: Seen, res: ServerResponse) => void;

export async function startMediaServer(handler: Handler): Promise<{
  baseUrl: string;
  seen: Seen[];
  stop: () => Promise<void>;
}> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString('utf8')));
    req.on('end', () => {
      const s: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      seen.push(s);
      handler(s, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    stop: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
