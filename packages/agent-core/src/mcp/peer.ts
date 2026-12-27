// SPDX-License-Identifier: Apache-2.0
//
// McpPeer: the JSON-RPC 2.0 half of an MCP connection, one request at a time per id. It writes requests and
// notifications, matches answers to requests, ends a request on time or on abort (and tells the server with
// `notifications/cancelled`), and answers what the server asks of us (`ping` only; everything else is refused).
//
// The server is untrusted. So:
//  - a line is parsed and judged by its shape; nothing it says is trusted until a field is checked, and fields
//    are read as OWN properties only;
//  - an answer is taken only for an id that is waiting (ids are numbers from 1, never reused, so a late answer
//    to a request that timed out cannot be taken for a later one); a double or unknown answer is dropped;
//  - an answer that has both `result` and `error`, or neither, is dropped and the request keeps waiting;
//  - the server's error text is NEVER copied into an error: an McpError carries a fixed sentence and the numeric
//    code. An own key `__proto__` is deleted from what is parsed, in any spelling;
//  - nothing grows without bound: requests in flight, answers waiting to be written, counters are all capped;
//  - every request ends: with an answer, a timeout, an abort or the close of the connection.

import type { Clock, TimerHandle } from '../clock.js';
import {
  MAX_CALL_TIMEOUT_MS,
  MCP_MAX_LINE_BYTES,
  MCP_MAX_PENDING_REQUESTS,
  MCP_MAX_UNSENT_REPLIES,
} from './limits.js';

export type McpErrorCode =
  'timeout' | 'closed' | 'protocol' | 'server_error' | 'too_large' | 'aborted';

/** An error of the MCP client. `message` is a fixed sentence: it never holds text the server wrote. */
export class McpError extends Error {
  readonly code: McpErrorCode;
  readonly rpcCode?: number;
  constructor(code: McpErrorCode, message: string, rpcCode?: number) {
    super(message);
    this.name = 'McpError';
    this.code = code;
    if (rpcCode !== undefined) this.rpcCode = rpcCode;
  }
}

type Json = Record<string, unknown>;

export interface McpPeerOptions {
  /** Writes one line (no newline). `false` or a promise means the server's input is full; a rejection means it is gone. */
  write: (line: string) => boolean | Promise<void>;
  clock: Clock;
  /** Called with the method of a `notifications/tools/list_changed` (and nothing else the server sends). */
  onNotification?: (method: string) => void;
  maxPending?: number;
  maxUnsentReplies?: number;
}

export interface RequestOptions {
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /** Send `notifications/cancelled` when the request is given up. false for `initialize` (the spec forbids it). Default true. */
  cancellable?: boolean;
}

export interface PeerStats {
  /** Answers that matched no waiting request (unknown, late, double) or were not whole answers. */
  droppedResponses: number;
  /** Lines that were not JSON-RPC messages at all. */
  malformed: number;
  /** Notifications of the server that nobody listens to. */
  ignoredNotifications: number;
  /** Requests of the server that were refused (-32601). */
  refusedRequests: number;
  /** Answers to the server's requests that were not written because too many were waiting. */
  unsentRepliesDropped: number;
}

interface Pending {
  method: string;
  cancellable: boolean;
  resolve: (r: Json) => void;
  reject: (e: McpError) => void;
  timer: TimerHandle;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const LIST_CHANGED = 'notifications/tools/list_changed';
const RAW_SEPARATORS = /[\u0085\u2028\u2029]/g;
const MAX_ECHOED_ID_CHARS = 256;

const own = (o: Json, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
const isRecord = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Parses a line and removes every own `__proto__` key, whatever way it was spelled in the text (a JSON escape can
 * spell any letter, so the text is not searched: the PARSED keys are). One iterative walk (no recursion, so depth
 * cannot overflow the stack); a plain parse is several times faster than one with a reviver on a wide result.
 */
function parseLine(text: string): unknown {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return undefined; // the engine's message quotes the input: it is not kept
  }
  if (typeof root !== 'object' || root === null) return root;
  const stack: object[] = [root];
  while (stack.length > 0) {
    const o = stack.pop() as Record<string, unknown>;
    if (!Array.isArray(o)) delete o['__proto__'];
    for (const v of Object.values(o)) if (typeof v === 'object' && v !== null) stack.push(v);
  }
  return root;
}

/** A wait in milliseconds: never above the longest call, never negative; one that is not a number fires at once. */
const timeoutOf = (ms: number): number =>
  Number.isNaN(ms) ? 0 : Math.min(Math.max(ms, 0), MAX_CALL_TIMEOUT_MS);

function encode(msg: Json): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(msg);
  } catch {
    json = undefined;
  }
  if (typeof json !== 'string')
    throw new McpError('protocol', 'the message cannot be written as JSON');
  if (Buffer.byteLength(json) > MCP_MAX_LINE_BYTES)
    throw new McpError('too_large', 'the message is longer than a line may be');
  // JSON.stringify leaves these raw, and a reader that splits lines on them would break the frame
  return json.replace(RAW_SEPARATORS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export class McpPeer {
  readonly #write: McpPeerOptions['write'];
  readonly #clock: Clock;
  readonly #onNotification: ((method: string) => void) | undefined;
  readonly #maxPending: number;
  readonly #maxUnsent: number;
  readonly #pending = new Map<number, Pending>();
  readonly #stats: PeerStats = {
    droppedResponses: 0,
    malformed: 0,
    ignoredNotifications: 0,
    refusedRequests: 0,
    unsentRepliesDropped: 0,
  };
  #nextId = 1;
  #unsent = 0;
  #closed = false;

  constructor(o: McpPeerOptions) {
    this.#write = o.write;
    this.#clock = o.clock;
    this.#onNotification = o.onNotification;
    this.#maxPending = o.maxPending ?? MCP_MAX_PENDING_REQUESTS;
    this.#maxUnsent = o.maxUnsentReplies ?? MCP_MAX_UNSENT_REPLIES;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }
  get closed(): boolean {
    return this.#closed;
  }
  get stats(): Readonly<PeerStats> {
    return { ...this.#stats };
  }

  request(method: string, params: Json, o: RequestOptions): Promise<Json> {
    if (this.#closed)
      return Promise.reject(new McpError('closed', 'the connection to the server is closed'));
    if (o.signal?.aborted === true)
      return Promise.reject(new McpError('aborted', 'the call was cancelled'));
    if (this.#pending.size >= this.#maxPending)
      return Promise.reject(
        new McpError('too_large', 'too many requests are waiting for this server'),
      );
    const id = this.#nextId;
    let line: string;
    try {
      line = encode({ jsonrpc: '2.0', id, method, params });
    } catch (e) {
      return Promise.reject(
        e instanceof McpError ? e : new McpError('protocol', 'the message cannot be written'),
      );
    }
    this.#nextId++;
    return new Promise<Json>((resolve, reject) => {
      const p: Pending = {
        method,
        cancellable: o.cancellable !== false,
        resolve,
        reject,
        timer: this.#clock.setTimeout(
          () =>
            this.#giveUp(
              id,
              new McpError('timeout', 'the server did not answer in time'),
              'timeout',
            ),
          timeoutOf(o.timeoutMs),
        ),
      };
      if (o.signal !== undefined) {
        p.signal = o.signal;
        p.onAbort = () =>
          this.#giveUp(id, new McpError('aborted', 'the call was cancelled'), 'aborted');
        o.signal.addEventListener('abort', p.onAbort, { once: true });
      }
      this.#pending.set(id, p);
      // The entry exists before the write: a server that answers while we write (a pipe in memory) still gets its answer
      let r: boolean | Promise<void>;
      try {
        r = this.#write(line);
      } catch {
        this.#settle(id)?.reject(new McpError('closed', 'the connection to the server is closed'));
        return;
      }
      if (typeof r !== 'boolean')
        r.then(undefined, () =>
          this.#settle(id)?.reject(
            new McpError('closed', 'the connection to the server is closed'),
          ),
        );
    });
  }

  /** Sends a notification. Never throws; a write that fails is not our concern (the connection's end is). */
  notify(method: string, params?: Json): void {
    if (this.#closed) return;
    try {
      const line = encode(
        params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params },
      );
      const r = this.#write(line);
      if (typeof r !== 'boolean') r.then(undefined, () => {});
    } catch {
      // a notification that cannot be written is lost
    }
  }

  /** Ends every waiting request with `err`. With `cancel`, tells the server too. The peer stays usable. */
  failPending(err: McpError, o: { cancel?: boolean } = {}): void {
    for (const id of [...this.#pending.keys()]) {
      const p = this.#settle(id);
      if (p === undefined) continue;
      p.reject(err);
      if (o.cancel === true && p.cancellable) this.#cancelNote(id, 'response too large');
    }
  }

  /** The end of the connection: every waiting request fails with `err`, and nothing more is accepted or written. */
  close(err: McpError): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const id of [...this.#pending.keys()]) this.#settle(id)?.reject(err);
  }

  /** One line from the server. Never throws. */
  handleLine(text: string): void {
    if (this.#closed) return;
    const msg = parseLine(text);
    if (!isRecord(msg) || own(msg, 'jsonrpc') !== '2.0') {
      this.#stats.malformed++;
      return;
    }
    const method = own(msg, 'method');
    if (method === undefined) this.#response(msg);
    else if (typeof method !== 'string') this.#stats.malformed++;
    else if (own(msg, 'id') !== undefined) this.#serverRequest(method, own(msg, 'id'));
    else this.#notification(method);
  }

  #response(msg: Json): void {
    const id = own(msg, 'id');
    const p = typeof id === 'number' ? this.#pending.get(id) : undefined;
    if (p === undefined) {
      this.#stats.droppedResponses++;
      return;
    }
    const hasResult = Object.hasOwn(msg, 'result');
    const hasError = Object.hasOwn(msg, 'error');
    if (hasResult === hasError) {
      this.#stats.droppedResponses++; // both or neither: not an answer, the request keeps waiting
      return;
    }
    this.#settle(id as number);
    if (hasResult) {
      const result = own(msg, 'result');
      if (isRecord(result)) p.resolve(result);
      else
        p.reject(
          new McpError('protocol', 'the server answered with a result that is not an object'),
        );
      return;
    }
    const error = own(msg, 'error');
    if (!isRecord(error)) {
      p.reject(new McpError('protocol', 'the server answered with an error that is not an object'));
      return;
    }
    const code = own(error, 'code');
    p.reject(
      new McpError(
        'server_error',
        typeof code === 'number' && Number.isSafeInteger(code)
          ? `the server returned an error (code ${code})`
          : 'the server returned an error',
        typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined,
      ),
    );
  }

  #serverRequest(method: string, id: unknown): void {
    const echoable =
      (typeof id === 'string' && id.length <= MAX_ECHOED_ID_CHARS) ||
      (typeof id === 'number' && Number.isSafeInteger(id));
    if (!echoable) {
      this.#stats.malformed++;
      return;
    }
    if (method === 'ping') this.#reply({ jsonrpc: '2.0', id, result: {} });
    else {
      this.#stats.refusedRequests++;
      this.#reply({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    }
  }

  #reply(msg: Json): void {
    if (this.#unsent >= this.#maxUnsent) {
      this.#stats.unsentRepliesDropped++;
      return;
    }
    try {
      const r = this.#write(encode(msg));
      if (typeof r !== 'boolean') {
        this.#unsent++;
        const done = (): void => {
          this.#unsent--;
        };
        r.then(done, done);
      }
    } catch {
      // the server is gone or the reply could not be written: the end of the connection is reported elsewhere
    }
  }

  #notification(method: string): void {
    if (method !== LIST_CHANGED) {
      this.#stats.ignoredNotifications++;
      return;
    }
    try {
      this.#onNotification?.(method);
    } catch {
      // a listener's bug is not the server's
    }
  }

  /** Removes a waiting request (timer, abort listener) and returns it; undefined when it is not waiting. */
  #settle(id: number): Pending | undefined {
    const p = this.#pending.get(id);
    if (p === undefined) return undefined;
    this.#pending.delete(id);
    p.timer.cancel();
    if (p.signal !== undefined && p.onAbort !== undefined)
      p.signal.removeEventListener('abort', p.onAbort);
    return p;
  }

  #giveUp(id: number, err: McpError, reason: string): void {
    const p = this.#settle(id);
    if (p === undefined) return;
    p.reject(err);
    if (p.cancellable) this.#cancelNote(id, reason);
  }

  #cancelNote(id: number, reason: string): void {
    this.notify('notifications/cancelled', { requestId: id, reason });
  }
}
