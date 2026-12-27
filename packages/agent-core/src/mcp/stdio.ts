// SPDX-License-Identifier: Apache-2.0
//
// stdioTransport: an MCP server process (shell/serverProcess.ts) as an McpTransport. It turns the server's stdout
// bytes into lines with the protocol package's LineSplitter (a line over MCP_MAX_LINE_BYTES is reported once and
// dropped up to the next newline: memory stays flat, the connection stays up), counts the bytes of a line that
// has no newline yet (past MCP_MAX_UNTERMINATED_BYTES the connection is cut), and treats the EXIT of the process,
// not the end of its stdout, as its death (a grandchild may keep the pipe open; a server may close stdout and
// run on). A line that cannot be used (invalid UTF-8, a NUL, a BOM, too deep) is skipped and counted.

import { LineSplitter, type LineEvent } from '@frapto/app-server-protocol';
import type { Readable } from 'node:stream';
import { MCP_MAX_JSON_DEPTH, MCP_MAX_LINE_BYTES, MCP_MAX_UNTERMINATED_BYTES } from './limits.js';
import type { McpTransport } from './client.js';

/** What the transport needs of a `ServerProcess` (which has this shape). */
export interface StdioServer {
  readonly stdout: Readable;
  write(bytes: Uint8Array): boolean;
  drain(): Promise<boolean>;
  readonly exited: Promise<unknown>;
  stop(o?: { graceMs?: number; termMs?: number }): Promise<void>;
}

export interface StdioOptions {
  maxLineBytes?: number;
  maxUnterminatedBytes?: number;
  /** Passed to `stop` by `close()`. */
  stop?: { graceMs?: number; termMs?: number };
}

export interface StdioTransport extends McpTransport {
  /** Lines that were skipped (not UTF-8, not a line of JSON text a parser should see). */
  readonly rejectedLines: number;
}

const LF = 0x0a;
const encoder = new TextEncoder();

export function stdioTransport(server: StdioServer, o: StdioOptions = {}): StdioTransport {
  const maxUnterminated = o.maxUnterminatedBytes ?? MCP_MAX_UNTERMINATED_BYTES;
  const splitter = new LineSplitter({
    maxLineBytes: o.maxLineBytes ?? MCP_MAX_LINE_BYTES,
    maxDepth: MCP_MAX_JSON_DEPTH,
  });
  let onLine: (l: string) => void = () => {};
  let onOversize: () => void = () => {};
  let onInbound: (n: { bytes: number; lines: number }) => void = () => {};
  let onClose: (why: 'eof' | 'error' | 'unterminated_line') => void = () => {};
  let started = false;
  /** Set once: the connection ended (it reported why) or `close()` ran. Nothing is delivered after. */
  let dead = false;
  let closing: Promise<void> | undefined;
  let unterminated = 0;
  let rejected = 0;

  const end = (why: 'eof' | 'error' | 'unterminated_line'): void => {
    if (dead) return;
    dead = true;
    try {
      onClose(why);
    } catch {
      // the listener's bug
    }
  };
  const deliver = (events: LineEvent[]): void => {
    for (const e of events) {
      if (dead) return;
      try {
        if (e.kind === 'line') onLine(e.text);
        else if (e.reason === 'too_long') onOversize();
        else rejected++;
      } catch {
        // a listener that throws must not stop the reading
      }
    }
  };
  const start = (): void => {
    if (started) return;
    started = true;
    server.stdout.on('data', (chunk: Uint8Array) => {
      if (dead) return; // read and thrown away: the server must not block on a full pipe while it is being stopped
      let lines = 0;
      for (let i = chunk.indexOf(LF); i >= 0; i = chunk.indexOf(LF, i + 1)) lines++;
      try {
        onInbound({ bytes: chunk.length, lines });
      } catch {
        // a listener's bug
      }
      if (dead) return; // the listener ended the connection: nothing of this chunk is delivered
      deliver(splitter.push(chunk));
      const lastNl = chunk.lastIndexOf(LF);
      unterminated = lastNl >= 0 ? chunk.length - lastNl - 1 : unterminated + chunk.length;
      if (unterminated > maxUnterminated) end('unterminated_line');
    });
    server.stdout.on('error', () => end('error'));
    server.stdout.on('end', () => {
      // the end of stdout is not the end of the server; a last whole line is still a line
      if (!dead) deliver(splitter.end());
    });
    server.exited.then(
      () => {
        if (!dead) deliver(splitter.end());
        end('eof');
      },
      () => end('eof'),
    );
  };

  return {
    get rejectedLines() {
      return rejected;
    },
    write(line: string): boolean | Promise<void> {
      if (server.write(encoder.encode(`${line}\n`))) return true;
      return server.drain().then((open) => {
        if (!open) throw new Error('the server input is closed');
      });
    },
    onLine(cb) {
      onLine = cb;
      start();
    },
    onOversize(cb) {
      onOversize = cb;
    },
    onInbound(cb) {
      onInbound = cb;
    },
    onClose(cb) {
      onClose = cb;
    },
    close() {
      dead = true;
      closing ??= server.stop(o.stop).then(undefined, () => {});
      return closing;
    },
  };
}
