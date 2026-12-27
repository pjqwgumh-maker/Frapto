// SPDX-License-Identifier: Apache-2.0
//
// The media client: images and video jobs through the relay's public API
//   POST /v1/images/generations        POST /frapto/v1/videos:estimate     POST /frapto/v1/videos
//   GET  /frapto/v1/jobs/{id}          POST /frapto/v1/jobs/{id}:cancel    GET  /frapto/v1/files/{id}
// (relay/internal/server/{images,videos,jobs,files}.go).
//
// Rules this file keeps:
//  - The token goes only into the `Authorization` header. It is never in a URL, a body, an error or a log; text
//    that came from the network is scrubbed (`safeText`) before it is put in an error or returned.
//  - Ids (`jobId`, `fileId`) must match FILE_ID before a request is made. Ids that come out of an answer are
//    taken from a relative `/frapto/v1/files/<id>` path only; an absolute URL, a query, a fragment or any other
//    shape is refused and never fetched. `response_format` is always `url`; `b64_json` is never accepted.
//  - A file is read only from `<baseUrl>/frapto/v1/files/<id>`. Redirects are refused. The size cap counts the
//    bytes that arrive (Content-Length is not trusted) and the body is streamed to a file, never held in memory.
//  - Every call has a total time limit that also covers reading the body, and the caller's AbortSignal.
//  - Nothing is retried here. A paid POST (image, video submit) whose answer is lost (timeout, a dropped
//    connection, 502/504, an answer that cannot be understood) is an UNKNOWN outcome (`outcomeUnknown`): the
//    caller must not send it again on its own.
import { constants as fsc } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import type { Secret } from '@frapto/api-client';
import { carriesToken, httpError, MAX_TIMER_MS, networkError, safeText } from './chat';
import { proxyFreeFetch } from './directFetch';
import { RelayHttpError, RelayNetworkError } from './errors';

/** A job id or a file id: what the relay hands out (`job_<ULID>`, a media id), and nothing that can be a path. */
export const FILE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const FILE_PATH = /^\/frapto\/v1\/files\/([A-Za-z0-9_-]{1,64})$/;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_IMAGES = 16;
const HEAD_BYTES = 64;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 600_000;
const MAX_TEXT = 500;
const STATES = new Set(['queued', 'running', 'succeeded', 'failed', 'canceled']);

export interface MediaClientOptions {
  baseUrl: string;
  token: Secret;
  fetch?: typeof fetch;
  /** Total time for one JSON call, answer body included. Default 120_000. */
  timeoutMs?: number;
  /** Total time for one file download. Default 600_000. */
  downloadTimeoutMs?: number;
}

export interface VideoRequest {
  prompt: string;
  model?: string;
  route?: string;
  durationSec?: number;
  aspectRatio?: string;
  resolution?: string;
}

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

export interface MediaClient {
  generateImage(
    r: { model: string; prompt: string; size?: string; quality?: string; maxCostUsd: number },
    signal: AbortSignal,
  ): Promise<{ fileIds: string[]; usedModel?: string; revised?: { size?: string } }>;
  estimateVideo(
    r: VideoRequest,
    signal: AbortSignal,
  ): Promise<{ estCostUsd: number | undefined; known: boolean; target?: string }>;
  submitVideo(
    r: VideoRequest & { maxCostUsd: number },
    signal: AbortSignal,
  ): Promise<{ jobId: string }>;
  getJob(
    jobId: string,
    signal: AbortSignal,
  ): Promise<{ status: JobStatus; fileId?: string; error?: string }>;
  cancelJob(jobId: string, signal: AbortSignal): Promise<void>;
  /** `destPath` is a file the caller created exclusively (O_EXCL) and empty; it is written, never created, here. */
  downloadFile(
    fileId: string,
    o: { maxBytes: number; destPath: string; signal: AbortSignal },
  ): Promise<{ bytes: number; head: Uint8Array }>;
}

// ---------------------------------------------------------------- helpers

const abortError = (): DOMException => new DOMException('The operation was aborted.', 'AbortError');

function checkId(id: unknown, what: string): string {
  if (typeof id !== 'string' || !FILE_ID.test(id)) throw new TypeError(`${what} is not valid`);
  return id;
}

function checkCost(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new TypeError('maxCostUsd must be a finite number, zero or more');
  }
  return v;
}

/** An answer the client cannot use. For a paid call the work may have been done: the outcome is unknown. */
function badAnswer(status: number, paid: boolean): RelayHttpError {
  return new RelayHttpError(
    status,
    'invalid_response',
    'The relay sent an answer this client cannot use.',
    undefined,
    paid,
  );
}

/**
 * Error types the Go relay raises BEFORE it does any work (nothing is billed): only these 5xx answers to a paid POST
 * are a known outcome. Every other 5xx, and 408/499/52x, may come after the provider was called (images.go
 * `upstream_error` and `media_error`, videos.go `job_store_error`), so the outcome is unknown. 502/504 always are.
 */
const KNOWN_BEFORE_WORK = new Set([
  'media_not_configured',
  'tools_not_configured',
  'shutting_down',
  'all_targets_failed',
  'not_available',
]);

function paidOutcomeUnknown(e: RelayHttpError): boolean {
  if (e.outcomeUnknown) return true;
  const s = e.status;
  if (s === 408 || s === 499 || (s >= 520 && s <= 529)) return true;
  return s >= 500 && !KNOWN_BEFORE_WORK.has(e.type);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The own property `key` of `o`, or undefined (a `__proto__` key in parsed JSON is an own property, never the prototype). */
function field(o: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined;
}

function fileIdOfPath(v: unknown, token: Secret): string | undefined {
  if (typeof v !== 'string') return undefined;
  const id = FILE_PATH.exec(v)?.[1];
  return id !== undefined && carriesToken(id, token) ? undefined : id;
}

function videoBody(r: VideoRequest): Record<string, unknown> {
  if (typeof r.prompt !== 'string') throw new TypeError('prompt must be a string');
  const b: Record<string, unknown> = { prompt: r.prompt };
  if (r.model !== undefined) b['model'] = r.model;
  if (r.route !== undefined) b['route'] = r.route;
  if (r.durationSec !== undefined) b['duration_sec'] = r.durationSec;
  if (r.aspectRatio !== undefined) b['aspect_ratio'] = r.aspectRatio;
  if (r.resolution !== undefined) b['resolution'] = r.resolution;
  return b;
}

interface Call {
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
  signal: AbortSignal;
  /** The call spends money or starts work: a lost answer is an unknown outcome, even on a 2xx that cannot be read. */
  paid: boolean;
}

export function createMediaClient(o: MediaClientOptions): MediaClient {
  const base = o.baseUrl.replace(/\/+$/, '');
  const doFetch = o.fetch ?? proxyFreeFetch;
  const token = o.token;
  const timeoutMs = Math.min(o.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMER_MS);
  const downloadTimeoutMs = Math.min(
    o.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS,
    MAX_TIMER_MS,
  );

  /** Runs `use` on the answer under one total timer that also covers the body. Nothing here retries. */
  async function exchange<T>(
    method: string,
    path: string,
    body: string | undefined,
    accept: string,
    signal: AbortSignal,
    limitMs: number,
    paid: boolean,
    use: (res: Response, ctl: AbortController) => Promise<T>,
  ): Promise<T> {
    if (signal.aborted) throw abortError();
    const ctl = new AbortController();
    let timedOut = false;
    const onAbort = (): void => ctl.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, limitMs);
    try {
      const headers: Record<string, string> = {
        authorization: `Bearer ${token.reveal()}`,
        accept,
        'user-agent': 'frapto-cli',
      };
      if (body !== undefined) headers['content-type'] = 'application/json';
      let res: Response;
      try {
        res = await doFetch(`${base}${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          redirect: 'error',
          signal: ctl.signal,
        });
      } catch (e) {
        throw failure(e);
      }
      try {
        return await use(res, ctl);
      } catch (e) {
        if (e instanceof RelayHttpError || e instanceof RelayNetworkError) throw e;
        throw failure(e);
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }

    function failure(e: unknown): Error {
      if (timedOut) {
        return new RelayNetworkError('The relay did not answer in time.', 'ETIMEDOUT', true);
      }
      if (signal.aborted) return abortError();
      const n = networkError(e);
      return n;
    }
  }

  async function readJson(res: Response, paid: boolean): Promise<Record<string, unknown>> {
    if (!res.ok) {
      const e = await httpError(res, token);
      if (!paid || e.outcomeUnknown || !paidOutcomeUnknown(e)) throw e;
      throw new RelayHttpError(e.status, e.type, e.message, e.attempts, true);
    }
    const reader = res.body?.getReader();
    if (reader === undefined) throw badAnswer(res.status, paid);
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_JSON_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw badAnswer(res.status, paid);
      }
      parts.push(value);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8').decode(Buffer.concat(parts)));
    } catch {
      throw badAnswer(res.status, paid);
    }
    if (!isObj(parsed)) throw badAnswer(res.status, paid);
    return parsed;
  }

  function json(call: Call): Promise<Record<string, unknown>> {
    const body = call.body === undefined ? undefined : JSON.stringify(call.body);
    return exchange(
      call.method,
      call.path,
      body,
      'application/json',
      call.signal,
      timeoutMs,
      call.paid,
      (res) => readJson(res, call.paid),
    );
  }

  const text = (v: unknown, max = MAX_TEXT): string | undefined =>
    typeof v === 'string' ? safeText(v, token, max) : undefined;

  return {
    async generateImage(r, signal) {
      const maxCost = checkCost(r.maxCostUsd);
      if (typeof r.model !== 'string' || typeof r.prompt !== 'string') {
        throw new TypeError('model and prompt must be strings');
      }
      const body: Record<string, unknown> = {
        model: r.model,
        prompt: r.prompt,
        n: 1,
        response_format: 'url',
        max_cost_usd: maxCost,
      };
      if (r.size !== undefined) body['size'] = r.size;
      if (r.quality !== undefined) body['quality'] = r.quality;
      const a = await json({
        method: 'POST',
        path: '/v1/images/generations',
        body,
        signal,
        paid: true,
      });
      const data = field(a, 'data');
      if (!Array.isArray(data) || data.length === 0 || data.length > MAX_IMAGES) {
        throw badAnswer(200, true);
      }
      const fileIds: string[] = [];
      for (const d of data) {
        const id = isObj(d) ? fileIdOfPath(field(d, 'url'), token) : undefined;
        if (id === undefined) throw badAnswer(200, true);
        fileIds.push(id);
      }
      const out: { fileIds: string[]; usedModel?: string; revised?: { size?: string } } = {
        fileIds,
      };
      const fr = field(a, 'frapto');
      if (isObj(fr)) {
        const used = text(field(fr, 'target'), 200);
        if (used) out.usedModel = used;
        const adj = field(fr, 'adjusted');
        if (isObj(adj)) {
          const size = text(field(adj, 'size'), 64);
          if (size) out.revised = { size };
        }
      }
      return out;
    },

    async estimateVideo(r, signal) {
      const a = await json({
        method: 'POST',
        path: '/frapto/v1/videos:estimate',
        body: videoBody(r),
        signal,
        paid: false,
      });
      const est = field(a, 'est_cost_usd');
      const known = field(a, 'known');
      if (
        typeof known !== 'boolean' ||
        typeof est !== 'number' ||
        !Number.isFinite(est) ||
        est < 0
      ) {
        throw badAnswer(200, false);
      }
      const out: { estCostUsd: number | undefined; known: boolean; target?: string } = {
        estCostUsd: known ? est : undefined,
        known,
      };
      const targets = field(a, 'targets');
      if (Array.isArray(targets)) {
        for (const t of targets.slice(0, 32)) {
          if (!isObj(t) || (field(t, 'excluded') ?? '') !== '') continue;
          const name = text(field(t, 'target'), 200);
          if (name) {
            out.target = name;
            break;
          }
        }
      }
      return out;
    },

    async submitVideo(r, signal) {
      const maxCost = checkCost(r.maxCostUsd);
      const a = await json({
        method: 'POST',
        path: '/frapto/v1/videos',
        body: { ...videoBody(r), max_cost_usd: maxCost },
        signal,
        paid: true,
      });
      const id = field(a, 'job_id');
      if (typeof id !== 'string' || !FILE_ID.test(id) || carriesToken(id, token))
        throw badAnswer(202, true);
      return { jobId: id };
    },

    async getJob(jobId, signal) {
      const id = checkId(jobId, 'jobId');
      const a = await json({ method: 'GET', path: `/frapto/v1/jobs/${id}`, signal, paid: false });
      const state = field(a, 'state');
      if (field(a, 'id') !== id || typeof state !== 'string' || !STATES.has(state)) {
        throw badAnswer(200, false);
      }
      const out: { status: JobStatus; fileId?: string; error?: string } = {
        status: state as JobStatus,
      };
      if (state === 'succeeded') {
        const res = field(a, 'result');
        const fid = isObj(res) ? fileIdOfPath(field(res, 'url'), token) : undefined;
        if (fid === undefined) throw badAnswer(200, false);
        out.fileId = fid;
      }
      const err = field(a, 'error');
      if (state === 'failed' && isObj(err)) {
        const cls = text(field(err, 'class'), 64);
        const msg = text(field(err, 'message'));
        const joined = [cls, msg].filter((x) => x !== undefined && x !== '').join(': ');
        if (joined !== '') out.error = joined;
      }
      return out;
    },

    async cancelJob(jobId, signal) {
      const id = checkId(jobId, 'jobId');
      await json({ method: 'POST', path: `/frapto/v1/jobs/${id}:cancel`, signal, paid: false });
    },

    async downloadFile(fileId, d) {
      const id = checkId(fileId, 'fileId');
      if (!Number.isSafeInteger(d.maxBytes) || d.maxBytes < 0) {
        throw new TypeError('maxBytes must be a non-negative integer');
      }
      // The destination is the caller's: a regular, empty file made exclusively. It is opened without
      // O_CREAT and without following a symlink, and removed again on any failure after that.
      const fh = await open(d.destPath, fsc.O_WRONLY | fsc.O_NOFOLLOW);
      try {
        const st = await fh.stat();
        if (!st.isFile() || st.size !== 0)
          throw new TypeError('destPath is not an empty regular file');
      } catch (e) {
        await fh.close().catch(() => undefined); // not ours to remove: it was never checked as empty
        throw e;
      }
      let opened = true;
      try {
        if (d.signal.aborted) throw abortError();
        return await exchange(
          'GET',
          `/frapto/v1/files/${id}`,
          undefined,
          '*/*',
          d.signal,
          downloadTimeoutMs,
          false,
          async (res, ctl) => {
            if (res.status !== 200) throw await httpError(res, token);
            const declared = Number(res.headers.get('content-length'));
            if (Number.isFinite(declared) && declared > d.maxBytes) {
              ctl.abort();
              throw tooLarge();
            }
            const reader = res.body?.getReader();
            if (reader === undefined) throw badAnswer(200, false);
            let bytes = 0;
            const head = new Uint8Array(HEAD_BYTES);
            let headLen = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              bytes += value.byteLength;
              if (bytes > d.maxBytes) {
                ctl.abort();
                throw tooLarge();
              }
              if (headLen < HEAD_BYTES) {
                const n = Math.min(HEAD_BYTES - headLen, value.byteLength);
                head.set(value.subarray(0, n), headLen);
                headLen += n;
              }
              let off = 0;
              while (off < value.byteLength) {
                const { bytesWritten } = await fh.write(value, off, value.byteLength - off);
                off += bytesWritten;
              }
            }
            await fh.close();
            opened = false;
            return { bytes, head: head.slice(0, headLen) };
          },
        );
      } catch (e) {
        if (opened) await fh.close().catch(() => undefined);
        opened = false;
        // Only a file this call opened and found empty is removed (a symlink or a non-empty file never gets here).
        await unlink(d.destPath).catch(() => undefined);
        throw e;
      }
    },
  };
}

function tooLarge(): RelayHttpError {
  return new RelayHttpError(
    200,
    'too_large',
    'The file is larger than the allowed size.',
    undefined,
    false,
  );
}
