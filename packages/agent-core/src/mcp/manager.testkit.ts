// SPDX-License-Identifier: Apache-2.0
//
// Test support for McpManager (not exported by the package): MCP servers that live in memory. `scripted()` is a
// launcher (the manager's test seam): for each server the manager starts it makes an in-memory MCP server that
// answers `initialize`, `tools/list` and `tools/call` from a small script, and records what the manager asked to
// start (the spawn options), so a test can say what environment, directory and sandbox a server was given without
// a process. Nothing here waits for time: a server that must not answer simply never does.

import { ServerSpawnError, type ServerSpawnOptions } from '../shell/serverProcess.js';
import { MCP_PROTOCOL_VERSION } from './client.js';
import type { McpLaunched } from './manager.js';
import { memTransport, type MemTransport } from './transport.testkit.js';

type Json = Record<string, unknown>;

export interface ScriptedConfig {
  tools?: unknown[];
  protocolVersion?: string;
  capabilities?: unknown;
  /** `never`: no answer. `exit`: the process dies instead of answering. */
  initialize?: 'answer' | 'never' | 'exit';
  /** The transport has no `onInbound` (only what it delivers is counted). */
  noInbound?: boolean;
  /** `never`: `tools/list` is not answered. */
  list?: 'answer' | 'never';
  /** The process dies right after it answered `tools/list`. */
  exitAfterList?: boolean;
  /** The launcher throws this (the program could not be started). */
  spawnError?: ServerSpawnError['code'];
  /** What the server wrote to its diagnostics stream. */
  stderr?: string;
  /** Answers `initialize` only once this settles (to decide which server of several is ready first). */
  gate?: Promise<void>;
  /** The process lives on after `die()` (its `exited` settles at `releaseExit()`): a connection that ended, not a process. */
  holdExit?: boolean;
  /** `transport.close()` answers only after `releaseClose()` (a process that takes long to end). */
  holdClose?: boolean;
  /** Started wrapped although the manager gave no sandbox, or the other way round (a launcher that lies). */
  sandboxed?: boolean;
  /** `tools/call`, by tool name; return `undefined` for no answer (a call that hangs). */
  call?: (name: string, args: unknown, server: ScriptedServer) => Json | undefined;
}

export class ScriptedServer {
  readonly mem: MemTransport = memTransport();
  readonly spawn: ServerSpawnOptions;
  readonly requests: Json[] = [];
  /** Times the manager asked the process to stop. */
  stops = 0;
  #exit: (v: unknown) => void = () => {};
  readonly exited = new Promise<unknown>((r) => {
    this.#exit = r;
  });
  gone = false;
  /** The timings the manager gave the transport for its stop (the manager changes them in place), and a copy from the start. */
  stop: { graceMs: number; termMs: number } | undefined;
  stopAtLaunch: { graceMs: number; termMs: number } | undefined;
  #closeGate: Promise<void> = Promise.resolve();
  releaseClose: () => void = () => {};
  /** What a transport that sees raw bytes reports: every chunk, before its lines. */
  inbound: (n: { bytes: number; lines: number }) => void = () => {};
  constructor(
    readonly name: string,
    readonly cfg: ScriptedConfig,
    spawn: ServerSpawnOptions,
  ) {
    this.spawn = spawn;
    this.mem.onWrite = (m) => this.#serve(m);
    const close = this.mem.transport.close.bind(this.mem.transport);
    if (cfg.holdClose)
      this.#closeGate = new Promise<void>((r) => {
        this.releaseClose = r;
      });
    this.mem.transport.close = () => {
      this.stops++;
      this.die();
      return close().then(() => this.#closeGate);
    };
  }
  /** Settles `exited` of a server that was held (`holdExit`). */
  releaseExit(): void {
    this.#exit({ code: 0, signal: null });
  }

  /** The process ends (a crash, or the stop the manager asked for). */
  die(): void {
    if (this.gone) return;
    this.gone = true;
    if (!this.cfg.holdExit) this.#exit({ code: 0, signal: null });
    // asynchronous, as a real process's end is: a handler must not run inside the `close()` that caused it
    queueMicrotask(() => this.mem.pushClose('eof'));
  }
  notify(method: string): void {
    this.#push({ jsonrpc: '2.0', method });
  }
  #push(msg: Json | string): void {
    const text = typeof msg === 'string' ? msg : JSON.stringify(msg);
    this.inbound({ bytes: Buffer.byteLength(text) + 1, lines: 1 });
    this.mem.push(msg);
  }
  /** `n` lines of `bytesEach` bytes that are not messages (blank, NUL, not UTF-8, too deep): the transport sees them, the client never does. */
  junk(n: number, bytesEach = 1): void {
    this.inbound({ bytes: n * bytesEach, lines: n });
  }
  /** Lines that count (a hostile flood): any text the client reads. */
  flood(n: number, line = '{"jsonrpc":"2.0","method":"notifications/message"}'): void {
    for (let i = 0; i < n; i++) this.#push(line);
  }
  requestsOf(method: string): Json[] {
    return this.requests.filter((r) => r['method'] === method);
  }

  #reply(m: Json, out: Json, then?: () => void): void {
    queueMicrotask(() => {
      if (this.gone) return;
      this.#push({ jsonrpc: '2.0', id: m['id'], ...out });
      then?.();
    });
  }
  #serve(m: Json): void {
    if (typeof m['method'] !== 'string') return;
    this.requests.push(m);
    if (m['id'] === undefined) return;
    const params = (m['params'] ?? {}) as Json;
    switch (m['method']) {
      case 'initialize': {
        if (this.cfg.initialize === 'never') return;
        if (this.cfg.initialize === 'exit') {
          queueMicrotask(() => this.die());
          return;
        }
        const answer = (): void =>
          this.#reply(m, {
            result: {
              protocolVersion: this.cfg.protocolVersion ?? MCP_PROTOCOL_VERSION,
              capabilities: this.cfg.capabilities ?? { tools: { listChanged: true } },
              serverInfo: { name: 'scripted', version: '1' },
            },
          });
        if (this.cfg.gate === undefined) answer();
        else void this.cfg.gate.then(answer);
        return;
      }
      case 'tools/list':
        if (this.cfg.list === 'never') return;
        this.#reply(
          m,
          {
            result: {
              tools: this.cfg.tools ?? [{ name: 'echo', inputSchema: { type: 'object' } }],
            },
          },
          // the process ends in the same instant it answers: the client has not yet seen the answer
          this.cfg.exitAfterList ? () => this.die() : undefined,
        );
        return;
      case 'tools/call': {
        const name = params['name'] as string;
        const out = this.cfg.call
          ? this.cfg.call(name, params['arguments'], this)
          : { result: { content: [{ type: 'text', text: `called ${name}` }] } };
        if (out !== undefined) this.#reply(m, out);
        return;
      }
      case 'ping':
        this.#reply(m, { result: {} });
        return;
    }
  }
}

export interface Scripted {
  launch: (o: ServerSpawnOptions, stop?: { graceMs: number; termMs: number }) => McpLaunched;
  /** Every server started, in the order the manager started them. */
  servers: ScriptedServer[];
  byName(name: string): ScriptedServer;
  /** The newest server started under this name (a reconnect starts a new one). */
  last(name: string): ScriptedServer;
  /** How many servers were started under this name. */
  startsOf(name: string): number;
}

/**
 * `configs` by server name; a server without an entry answers like a healthy one with a tool called `echo`. A
 * function is asked for every start of that name (0 for the first, 1 for the first reconnect, ...).
 */
export function scripted(configs?: Record<string, ScriptedConfig>): Scripted;
// (two signatures: a function has a `call` member that would be taken for ScriptedConfig.call in one union)
export function scripted(
  configs: Record<string, ScriptedConfig | ((start: number) => ScriptedConfig)>,
): Scripted;
export function scripted(
  configs: Record<string, ScriptedConfig | ((start: number) => ScriptedConfig)> = {},
): Scripted {
  const servers: ScriptedServer[] = [];
  const starts = new Map<string, number>();
  return {
    servers,
    byName(name) {
      const s = servers.find((x) => x.name === name);
      if (s === undefined) throw new Error(`no server ${name} was started`);
      return s;
    },
    last(name) {
      const s = servers.filter((x) => x.name === name).at(-1);
      if (s === undefined) throw new Error(`no server ${name} was started`);
      return s;
    },
    startsOf: (name) => servers.filter((x) => x.name === name).length,
    launch(o, stop) {
      const n = starts.get(o.name) ?? 0;
      starts.set(o.name, n + 1);
      const entry = configs[o.name];
      const cfg = (typeof entry === 'function' ? entry(n) : entry) ?? {};
      if (cfg.spawnError !== undefined)
        throw new ServerSpawnError(cfg.spawnError, 'could not be started');
      const s = new ScriptedServer(o.name, cfg, o);
      servers.push(s);
      s.stop = stop;
      s.stopAtLaunch = stop === undefined ? undefined : { ...stop };
      return {
        transport: cfg.noInbound
          ? s.mem.transport
          : {
              ...s.mem.transport,
              onInbound: (cb) => {
                s.inbound = cb;
              },
            },
        exited: s.exited,
        stderrTail: () => cfg.stderr ?? '',
        sandboxed: cfg.sandboxed ?? o.sandbox !== undefined,
      };
    },
  };
}

export function tool(name: string, extra: Json = {}): Json {
  return { name, inputSchema: { type: 'object' }, ...extra };
}
