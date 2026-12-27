// SPDX-License-Identifier: Apache-2.0
//
// McpClient: a minimal MCP client over stdio (protocol 2025-06-18, 2025-03-26 accepted). It does the handshake,
// lists tools (following the cursor to a page cap and keeping within the tool-count and byte caps), calls them,
// and cancels. It claims NO capabilities, so a server has nothing to ask of it: whatever a server asks (sampling,
// roots, elicitation, anything but `ping`) is answered "method not found".
//
// What a server returns is data and goes on to the checks of definition.ts (tools) and output.ts (results); this
// file only makes sure the shape is the one the next stage expects, and never puts server text into an error.

import type { Clock } from '../clock.js';
import { systemClock } from '../clock.js';
import { cleanServerText } from './definition.js';
import {
  MAX_DEFINITIONS_BYTES,
  MAX_LIST_PAGES,
  MAX_TOOL_NAME_CHARS,
  MAX_TOOLS_PER_SERVER,
  MCP_MAX_CURSOR_CHARS,
  MCP_MAX_SERVER_INFO_CHARS,
} from './limits.js';
import { McpError, McpPeer, type PeerStats } from './peer.js';

export { McpError } from './peer.js';

export interface McpTransport {
  /** Writes one line. `true`: written. A promise: the server's input was full, it settles when the line is taken (a rejection: the input is gone). */
  write(line: string): boolean | Promise<void>;
  onLine(cb: (line: string) => void): void;
  /** A line over the limit was dropped (the server stays up). */
  onOversize(cb: () => void): void;
  /**
   * Optional, for a transport that sees raw bytes: called for every chunk read, BEFORE its lines are delivered,
   * with its size and the number of line ends in it. It counts what `onLine` never shows (blank lines, lines
   * that were rejected: not UTF-8, a NUL, too deep), so a flood of those is as visible as a flood of valid ones.
   */
  onInbound?(cb: (n: { bytes: number; lines: number }) => void): void;
  /** The connection ended: the process exited, its output failed, or a line never ended. */
  onClose(cb: (why: 'eof' | 'error' | 'unterminated_line') => void): void;
  /** Ends the server. Resolves when it is gone; never rejects. */
  close(): Promise<void>;
}

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MCP_ACCEPTED_VERSIONS = ['2025-06-18', '2025-03-26'] as const;

export interface McpClientOptions {
  transport: McpTransport;
  clientName: string;
  clientVersion: string;
  startupTimeoutMs: number;
  callTimeoutMs: number;
  /** Not used here (a result up to a line is parsed whole); kept for the output stage, which cuts to it. */
  maxResultBytes: number;
  /** Time, for tests. Defaults to the system clock. */
  clock?: Clock;
}

export interface McpServerInfo {
  serverName: string;
  serverVersion: string;
  protocolVersion: string;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: Json, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
const CLOSED = (): McpError => new McpError('closed', 'the connection to the server is closed');

export class McpClient {
  readonly maxResultBytes: number;
  readonly #o: McpClientOptions;
  readonly #peer: McpPeer;
  readonly #listeners: ((method: string) => void)[] = [];
  #state: 'new' | 'initializing' | 'ready' | 'closed' = 'new';
  #closing: Promise<void> | undefined;
  #caps = { tools: false, toolsListChanged: false };

  constructor(o: McpClientOptions) {
    if (!Number.isSafeInteger(o.maxResultBytes) || o.maxResultBytes < 1)
      throw new RangeError('maxResultBytes must be a positive integer');
    this.maxResultBytes = o.maxResultBytes;
    this.#o = o;
    this.#peer = new McpPeer({
      write: (l) => o.transport.write(l),
      clock: o.clock ?? systemClock,
      onNotification: (m) => {
        for (const cb of this.#listeners.slice()) {
          try {
            cb(m);
          } catch {
            // one listener's bug does not stop the others
          }
        }
      },
    });
    o.transport.onLine((l) => this.#peer.handleLine(l));
    // A line too big to read cannot be matched to a request, so every call that waits fails; the server is left
    // running (it may well answer the next call) and its answers to the failed calls are dropped by id.
    o.transport.onOversize(() =>
      this.#peer.failPending(new McpError('too_large', 'the server sent a line that is too long'), {
        cancel: true,
      }),
    );
    o.transport.onClose(() => {
      this.#state = 'closed';
      this.#peer.close(CLOSED());
      this.#stop(); // a line that never ends or a failed output leaves a process to stop
    });
  }

  get closed(): boolean {
    return this.#state === 'closed';
  }
  /** What the server said it can do (booleans only). Meaningful once `initialize` has returned. */
  get capabilities(): Readonly<{ tools: boolean; toolsListChanged: boolean }> {
    return { ...this.#caps };
  }
  get stats(): Readonly<PeerStats> {
    return this.#peer.stats;
  }

  /** Called with `notifications/tools/list_changed` when the server sends it (no content is passed). */
  readonly onNotification = (cb: (method: string) => void): void => {
    this.#listeners.push(cb);
  };

  async initialize(signal?: AbortSignal): Promise<McpServerInfo> {
    if (this.#state === 'closed') throw CLOSED();
    if (this.#state !== 'new')
      throw new McpError('protocol', 'the connection is already initialised');
    this.#state = 'initializing';
    try {
      const r = await this.#peer.request(
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: this.#o.clientName, version: this.#o.clientVersion },
        },
        { timeoutMs: this.#o.startupTimeoutMs, signal, cancellable: false },
      );
      const version = own(r, 'protocolVersion');
      if (
        typeof version !== 'string' ||
        !(MCP_ACCEPTED_VERSIONS as readonly string[]).includes(version)
      )
        throw new McpError('protocol', 'the server speaks a protocol version this client does not');
      const info = own(r, 'serverInfo');
      const caps = own(r, 'capabilities');
      const tools = isRecord(caps) ? own(caps, 'tools') : undefined;
      this.#caps = {
        tools: isRecord(tools),
        toolsListChanged: isRecord(tools) && own(tools, 'listChanged') === true,
      };
      const text = (k: string): string => {
        const v = isRecord(info) ? own(info, k) : undefined;
        return typeof v === 'string' ? cleanServerText(v, MCP_MAX_SERVER_INFO_CHARS) : '';
      };
      this.#state = 'ready';
      this.#peer.notify('notifications/initialized');
      return { serverName: text('name'), serverVersion: text('version'), protocolVersion: version };
    } catch (e) {
      // A failed handshake leaves nothing usable: end the server rather than leave it running
      if (this.#state === 'initializing') {
        this.#state = 'closed';
        this.#peer.close(CLOSED());
      }
      this.#stop();
      throw e;
    }
  }

  /**
   * `allow`: only tools of these names are kept, and only they count toward the caps (the person narrowed the list
   * on purpose: an allowed tool late in a long listing must still be found).
   */
  async listTools(
    signal?: AbortSignal,
    o: { allow?: ReadonlySet<string> | undefined } = {},
  ): Promise<{ raw: unknown[]; truncated: boolean }> {
    this.#requireReady();
    if (!this.#caps.tools)
      throw new McpError('protocol', 'the server did not declare the tools capability');
    const raw: unknown[] = [];
    let bytes = 2; // the brackets of the array
    let truncated = false;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const r = await this.#peer.request('tools/list', cursor === undefined ? {} : { cursor }, {
        timeoutMs: this.#o.callTimeoutMs,
        signal,
      });
      const tools = own(r, 'tools');
      if (!Array.isArray(tools))
        throw new McpError('protocol', 'the server listed its tools in a shape that is not a list');
      for (const t of tools) {
        if (o.allow !== undefined) {
          const n = isRecord(t) ? own(t, 'name') : undefined;
          if (typeof n !== 'string' || !o.allow.has(n)) continue;
        }
        const size = Buffer.byteLength(JSON.stringify(t) ?? 'null') + (raw.length > 0 ? 1 : 0);
        if (raw.length >= MAX_TOOLS_PER_SERVER) return { raw, truncated: true };
        if (bytes + size > MAX_DEFINITIONS_BYTES) {
          truncated = true; // this one does not fit: it is left out, and the ones after it still may
          continue;
        }
        bytes += size;
        raw.push(t);
      }
      const next = own(r, 'nextCursor');
      if (next === undefined || next === null) return { raw, truncated };
      if (typeof next !== 'string' || next === '' || next.length > MCP_MAX_CURSOR_CHARS)
        return { raw, truncated: true };
      cursor = next;
    }
    truncated = true; // the page cap came first: there was another cursor
    return { raw, truncated };
  }

  async callTool(
    name: string,
    args: unknown,
    o: { signal: AbortSignal; timeoutMs?: number },
  ): Promise<{ content: unknown[]; structuredContent?: unknown; isError: boolean }> {
    this.#requireReady();
    if (typeof name !== 'string' || name === '' || name.length > MAX_TOOL_NAME_CHARS)
      throw new McpError('protocol', 'the tool name is not usable');
    if (args !== undefined && !isRecord(args))
      throw new McpError('protocol', 'the arguments of a call must be an object');
    const r = await this.#peer.request(
      'tools/call',
      { name, arguments: args ?? {} },
      {
        timeoutMs: o.timeoutMs ?? this.#o.callTimeoutMs,
        signal: o.signal,
      },
    );
    const content = own(r, 'content');
    if (content !== undefined && !Array.isArray(content))
      throw new McpError('protocol', 'the server answered a call with content that is not a list');
    const out: { content: unknown[]; structuredContent?: unknown; isError: boolean } = {
      content: content ?? [],
      isError: own(r, 'isError') === true,
    };
    const structured = own(r, 'structuredContent');
    if (isRecord(structured)) out.structuredContent = structured;
    return out;
  }

  /** Asks the server whether it is alive. */
  async ping(signal?: AbortSignal): Promise<void> {
    this.#requireReady();
    await this.#peer.request('ping', {}, { timeoutMs: this.#o.callTimeoutMs, signal });
  }

  /** Ends the connection: every waiting call fails with `closed` and the server is stopped. Idempotent. */
  close(): Promise<void> {
    if (this.#closing === undefined) {
      this.#state = 'closed';
      this.#peer.close(CLOSED());
      this.#closing = this.#o.transport.close().then(undefined, () => {});
    }
    return this.#closing;
  }

  #stop(): void {
    void this.close();
  }

  #requireReady(): void {
    if (this.#state === 'closed') throw CLOSED();
    if (this.#state !== 'ready')
      throw new McpError('protocol', 'the connection is not initialised');
  }
}
