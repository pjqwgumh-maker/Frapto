// SPDX-License-Identifier: Apache-2.0
//
// For the tests of the process wiring (lifecycle.ts, run.ts): a fake standard input, a fake standard output sink, a fake
// process, a clock that moves only when told, and a composition root made of fake runtimes. Nothing here is imported by
// the shipped program.
import { SessionError, createRedactor, type Redactor } from '@frapto/agent-core';
import { makeTempDir } from '@frapto/relay-testkit';
import { EventEmitter } from 'node:events';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_APPROVAL_TIMEOUT_SEC, type CliArgs } from '../args.ts';
import type { Runtime } from '../compose.ts';
import { runAppServer, type AppServerIo, type RunAppServerOptions } from './lifecycle.ts';
import type { ComposeRequest } from './server.ts';
import { FakeClock, fakeRuntime, settle, sid, until, type FakeRuntime } from './testkit.ts';
import type { Scenario } from './turnkit.ts';

export class FakeStdin extends EventEmitter {
  paused = false;
  pauses = 0;
  resumes = 0;
  destroyed = false;
  pause(): this {
    this.paused = true;
    this.pauses++;
    return this;
  }
  resume(): this {
    this.paused = false;
    this.resumes++;
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
  feed(text: string | Uint8Array): void {
    this.emit('data', typeof text === 'string' ? Buffer.from(text) : text);
  }
  /** What a closed pipe does. */
  eof(): void {
    this.emit('end');
    this.emit('close');
  }
}

/** The write side: collects the bytes; `full` makes `write` say "wait for the drain". */
export class FakeSink {
  chunks: Uint8Array[] = [];
  full = false;
  throwOnWrite: Error | undefined;
  #drain: (() => void)[] = [];
  write = (chunk: Uint8Array): boolean => {
    if (this.throwOnWrite !== undefined) throw this.throwOnWrite;
    this.chunks.push(chunk);
    return !this.full;
  };
  onDrain = (cb: () => void): void => void this.#drain.push(cb);
  drain(): void {
    this.full = false;
    const cbs = this.#drain;
    this.#drain = [];
    for (const cb of cbs) cb();
  }
  get waiting(): number {
    return this.#drain.length;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
  /** Every complete line must be one JSON object: that is what standard output is allowed to hold. */
  frames(): Record<string, unknown>[] {
    const t = this.text();
    if (t === '') return [];
    expectEndsWithNewline(t);
    return t
      .slice(0, -1)
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}
function expectEndsWithNewline(t: string): void {
  if (!t.endsWith('\n'))
    throw new Error(`a partial frame on stdout: ${JSON.stringify(t.slice(-80))}`);
}

export class FakeProc extends EventEmitter {
  exits: number[] = [];
  exit(code: number): void {
    this.exits.push(code);
  }
}

export interface Life {
  stdin: FakeStdin;
  sink: FakeSink;
  proc: FakeProc;
  clock: FakeClock;
  stderr: string[];
  /** Completes with the exit code. */
  done: Promise<number>;
  code: () => number | undefined;
  killShells: number;
  /** How often the MCP server groups were killed at once (the forced ends only: a clean end stops them politely). */
  killServers: number;
  /** How often the process was told to let go of its output. */
  released: number;
  parentAlive: Set<number>;
  stdoutErrors: ((e: unknown) => void)[];
  /** A request line as the client writes it; resolves with the reply frame. */
  call(method: string, params?: unknown): Promise<Record<string, unknown>>;
  line(text: string): void;
  replies(): Record<string, unknown>[];
  notes(method?: string): Record<string, unknown>[];
  /** The store of the fake compose: runtimes built, locks held. */
  built: FakeRuntime[];
  live(): FakeRuntime[];
  workspace: string;
  cleanup(): void;
}

export interface LifeOptions {
  args?: Partial<CliArgs>;
  maxSessions?: number;
  approvalTimeoutSec?: number;
  parentPid?: number;
  env?: Record<string, string | undefined>;
  redact?: Redactor;
  scenario?: () => Scenario;
  /** Replaces the compose (it gets the runtime built by default as `build`). */
  compose?: (req: ComposeRequest, build: () => FakeRuntime) => Promise<Runtime>;
  audit?: RunAppServerOptions['audit'];
  tune?: RunAppServerOptions['tune'];
  disposeThrows?: boolean;
  /** Stop before the server starts (the caller starts it). */
  noStart?: boolean;
}

export function startLife(over: LifeOptions = {}): Life {
  const base = realpathSync(makeTempDir('frapto-life-test-'));
  const workspace = join(base, 'project');
  const fraptoHome = join(base, 'frapto-home');
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  mkdirSync(fraptoHome, { recursive: true, mode: 0o700 });
  const stdin = new FakeStdin();
  const sink = new FakeSink();
  const proc = new FakeProc();
  const clock = new FakeClock();
  const stderr: string[] = [];
  const stdoutErrors: ((e: unknown) => void)[] = [];
  const parentAlive = new Set<number>();
  const built: FakeRuntime[] = [];
  const locks = new Set<string>();
  let serial = 0;
  let exitCode: number | undefined;
  const life = { killShells: 0, killServers: 0, released: 0 } as {
    killShells: number;
    killServers: number;
    released: number;
  };

  const buildFor = (req: ComposeRequest) => (): FakeRuntime => {
    const id = sid(++serial);
    locks.add(id);
    const sc = over.scenario?.();
    const rt = fakeRuntime({
      id,
      root: req.cwd,
      mode: req.approvalMode ?? 'suggest',
      redact: over.redact ?? createRedactor([]),
      ...(sc?.make(req) ?? {}),
      ...(over.disposeThrows === true ? { disposeThrows: true } : {}),
      onDispose: () => locks.delete(id),
    });
    built.push(rt);
    return rt;
  };
  const composeFor = (req: ComposeRequest): Promise<Runtime> => {
    if (req.resume !== undefined) return Promise.reject(new SessionError('not_found', 'no'));
    const build = buildFor(req);
    return over.compose !== undefined ? over.compose(req, build) : Promise.resolve(build());
  };

  const io: AppServerIo = {
    stdin,
    sink: { write: sink.write, onDrain: sink.onDrain },
    onStdoutError: (fn) => void stdoutErrors.push(fn),
    stderr: (t) => void stderr.push(t),
    proc: proc as unknown as AppServerIo['proc'],
    clock,
    parentAlive: (pid) => parentAlive.has(pid),
    killShells: () => void life.killShells++,
    killServers: () => void life.killServers++,
    abandon: () => void life.released++,
  };
  const args: CliArgs = {
    mode: 'app-server',
    outputFormat: 'text',
    noSession: false,
    verbose: false,
    debug: false,
    appServer: {
      maxSessions: over.maxSessions ?? 8,
      approvalTimeoutSec: over.approvalTimeoutSec ?? DEFAULT_APPROVAL_TIMEOUT_SEC,
      ...(over.parentPid !== undefined ? { parentPid: over.parentPid } : {}),
    },
    ...over.args,
  };
  const waiters = new Map<number, (m: Record<string, unknown>) => void>();
  let nextId = 0;
  const l: Life = {
    stdin,
    sink,
    proc,
    clock,
    stderr,
    parentAlive,
    stdoutErrors,
    built,
    workspace,
    live: () => built.filter((r) => r.disposeCount === 0),
    get released() {
      return life.released;
    },
    get killShells() {
      return life.killShells;
    },
    get killServers() {
      return life.killServers;
    },
    code: () => exitCode,
    done: undefined as unknown as Promise<number>,
    call(method, params = {}) {
      const id = ++nextId;
      const p = new Promise<Record<string, unknown>>((resolve) => waiters.set(id, resolve));
      stdin.feed(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return p;
    },
    line: (t) => stdin.feed(`${t}\n`),
    replies: () => sink.frames().filter((m) => m['id'] !== undefined && m['method'] === undefined),
    notes: (method) =>
      sink
        .frames()
        .filter(
          (m) =>
            typeof m['method'] === 'string' &&
            m['id'] === undefined &&
            (method === undefined || m['method'] === method),
        ),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
  // replies are matched as the sink receives them
  const write = sink.write;
  sink.write = (c: Uint8Array): boolean => {
    const r = write(c);
    try {
      for (const line of Buffer.from(c).toString('utf8').split('\n')) {
        if (line === '') continue;
        const m = JSON.parse(line) as Record<string, unknown>;
        if (typeof m['id'] === 'number' && m['method'] === undefined) waiters.get(m['id'])?.(m);
      }
    } catch {
      // not JSON: the frame checks in the tests say so
    }
    return r;
  };
  io.sink = { write: sink.write, onDrain: sink.onDrain };
  if (over.noStart !== true) {
    l.done = runAppServer({
      io,
      args,
      env: { FRAPTO_HOME: fraptoHome, LANG: 'en_US.UTF-8', ...over.env },
      version: '9.8.7',
      redact: over.redact ?? createRedactor([]),
      composeFor,
      ...(over.audit !== undefined ? { audit: over.audit } : {}),
      ...(over.tune !== undefined ? { tune: over.tune } : {}),
    }).then((c) => {
      exitCode = c;
      return c;
    });
  }
  return l;
}

export const initialize = (l: Life): Promise<Record<string, unknown>> =>
  l.call('initialize', { protocolVersion: 1, clientInfo: { name: 'test', version: '1' } });

export async function openSession(l: Life): Promise<string> {
  const a = await initialize(l);
  if ('error' in a) throw new Error('initialize failed');
  const r = await l.call('session.start', { cwd: l.workspace });
  if ('error' in r) throw new Error(`session.start failed ${JSON.stringify(r['error'])}`);
  return (r['result'] as { sessionId: string }).sessionId;
}

export { settle, until };
