// SPDX-License-Identifier: Apache-2.0
//
// Test support for the terminal UI (not imported by the program): Ink's `render` over a fake terminal.
//  - `createTerminal` is a small terminal emulator for what Ink writes (SGR, erase line, cursor up / column, the
//    synchronized-output and bracketed-paste switches). It keeps the screen as cells, so a test can ask "what would a
//    person see" (`screen()`), "what was redrawn last" (`lastFrame()`) and "with colours" (`ansiLines()`).
//  - it also records every control sequence it did not expect: model or tool text must never produce one.
//  - `renderForTest` mounts an element with a fake stdout (columns / rows, isTTY) and a fake stdin (PassThrough with
//    setRawMode / ref / unref), and gives `press()` which writes bytes and waits for the frame to settle.
import type React from 'react';
import { render } from 'ink';
import { PassThrough, Writable } from 'node:stream';
import { graphemes, graphemeWidth } from './width.ts';
import { createGuardedStdin } from './guarded-stdin.ts';

interface Cell {
  ch: string;
  w: number;
  sgr: string;
}

export interface Terminal {
  feed(chunk: string): void;
  /** Plain text of every row (scrollback and live part), trailing blanks removed, trailing empty rows removed. */
  screen(): string[];
  /** The rows redrawn by the last synchronized update (what the live region shows now). */
  lastFrame(): string[];
  /** Rows with their SGR sequences (for screenshots and colour tests). */
  ansiLines(): string[];
  cursor(): { row: number; col: number; visible: boolean };
  /** Control sequences that are not SGR / cursor / erase / the known mode switches. Must stay empty. */
  unexpected: string[];
  /** Every sequence of the known mode switches seen, in order (for restore checks). */
  modes: string[];
  /** Raw bytes written. */
  raw: string[];
}

/**
 * A terminal with a screen of `rows` rows: what scrolls off the top is scrollback, and the cursor cannot move above
 * the first row of the screen (which is how a live region taller than the screen ends up repeated in scrollback).
 */
export function createTerminal(rows = Number.POSITIVE_INFINITY): Terminal {
  const lines: Cell[][] = [[]];
  let top = 0;
  let row = 0;
  let col = 0;
  let sgr = '';
  let visible = true;
  let blockStart = 0;
  const unexpected: string[] = [];
  const modes: string[] = [];
  const raw: string[] = [];

  const lineAt = (r: number): Cell[] => {
    while (lines.length <= r) lines.push([]);
    return lines[r] as Cell[];
  };
  const widthOf = (cells: Cell[]): number => cells.reduce((n, c) => n + c.w, 0);

  function put(g: string): void {
    const w = graphemeWidth(g);
    const l = lineAt(row);
    // pad with spaces up to the cursor, then overwrite or append
    while (widthOf(l) < col) l.push({ ch: ' ', w: 1, sgr: '' });
    let at = 0;
    let used = 0;
    while (at < l.length && used < col) {
      used += (l[at] as Cell).w;
      at++;
    }
    const cell = { ch: g, w, sgr };
    if (at < l.length) {
      // overwrite one cell (and a second one when the new character is wider than the old)
      l.splice(at, 1, cell);
    } else l.push(cell);
    col += w;
  }

  function csi(params: string, final: string, whole: string): void {
    const n = parseInt(params, 10);
    const k = Number.isNaN(n) ? 1 : n;
    switch (final) {
      case 'm':
        if (params === '' || params === '0') sgr = '';
        else sgr += whole;
        return;
      case 'A':
        row = Math.max(top, row - k);
        return;
      case 'B':
        row = Math.min(top + rows - 1, row + k);
        lineAt(row);
        return;
      case 'C':
        col += k;
        return;
      case 'D':
        col = Math.max(0, col - k);
        return;
      case 'G':
        col = Math.max(0, (Number.isNaN(n) ? 1 : n) - 1);
        return;
      case 'K': {
        const l = lineAt(row);
        if (params === '2') l.length = 0;
        else if (params === '1') {
          for (let i = 0; i < l.length && i * 1 < col; i++) l[i] = { ch: ' ', w: 1, sgr: '' };
        } else {
          let used = 0;
          let at = 0;
          while (at < l.length && used < col) used += (l[at++] as Cell).w;
          l.length = at;
        }
        return;
      }
      case 'J': {
        if (params === '2') {
          for (let r = top; r < lines.length; r++) (lines[r] as Cell[]).length = 0;
          return;
        }
        if (params === '3') {
          // the scrollback goes (the screen stays)
          lines.splice(0, top);
          row -= top;
          top = 0;
          return;
        }
        lineAt(row).length = Math.min(lineAt(row).length, col);
        lines.length = row + 1;
        return;
      }
      case 'H':
        row = top;
        col = 0;
        return;
      default:
        unexpected.push(whole);
    }
  }

  function feed(chunk: string): void {
    raw.push(chunk);
    let i = 0;
    while (i < chunk.length) {
      const c = chunk[i] as string;
      if (c === '\x1b') {
        const m = /^\x1b\[([?0-9;]*)([A-Za-z])/.exec(chunk.slice(i));
        if (m === null) {
          // not a CSI Ink writes: record up to the next 12 characters
          unexpected.push(chunk.slice(i, i + 12));
          i += 1;
          continue;
        }
        const params = m[1] ?? '';
        const final = m[2] ?? '';
        const whole = m[0];
        i += whole.length;
        if (params.startsWith('?')) {
          if (params === '?2026' && final === 'h') {
            blockStart = row;
          } else if (params === '?2026' && final === 'l') {
            // end of a synchronized update
          } else if (params === '?25' && (final === 'h' || final === 'l')) {
            visible = final === 'h';
            modes.push(whole);
          } else if (params === '?2004' && (final === 'h' || final === 'l')) {
            modes.push(whole);
          } else unexpected.push(whole);
          continue;
        }
        csi(params, final, whole);
        if (final === 'K' || final === 'J') blockStart = row;
        continue;
      }
      if (c === '\n') {
        row += 1;
        col = 0;
        lineAt(row);
        if (row - top >= rows) top = row - rows + 1;
        i += 1;
        continue;
      }
      if (c === '\r') {
        col = 0;
        i += 1;
        continue;
      }
      if (c.charCodeAt(0) < 0x20 || c === '\x7f') {
        unexpected.push(`0x${c.charCodeAt(0).toString(16)}`);
        i += 1;
        continue;
      }
      // a run of ordinary text: one grapheme at a time
      let j = i;
      while (j < chunk.length && chunk.charCodeAt(j) >= 0x20 && chunk[j] !== '\x7f') j++;
      for (const g of graphemes(chunk.slice(i, j))) put(g);
      i = j;
    }
  }

  const text = (l: Cell[]): string =>
    l
      .map((c) => c.ch)
      .join('')
      .replace(/\s+$/, '');
  const trimmed = (all: string[]): string[] => {
    const out = all.slice();
    while (out.length > 0 && out[out.length - 1] === '') out.pop();
    return out;
  };

  return {
    feed,
    screen: () => trimmed(lines.map(text)),
    lastFrame: () => trimmed(lines.slice(blockStart).map(text)),
    ansiLines: () =>
      lines.map((l) => {
        let out = '';
        let cur = '';
        for (const c of l) {
          if (c.sgr !== cur) {
            out += c.sgr === '' ? '\x1b[0m' : (cur !== '' ? '\x1b[0m' : '') + c.sgr;
            cur = c.sgr;
          }
          out += c.ch;
        }
        return cur !== '' ? `${out}\x1b[0m` : out;
      }),
    cursor: () => ({ row, col, visible }),
    unexpected,
    modes,
    raw,
  };
}

export class FakeStdout extends Writable {
  columns: number;
  rows: number;
  readonly isTTY = true;
  constructor(
    columns: number,
    rows: number,
    private readonly term: Terminal,
  ) {
    super();
    this.columns = columns;
    this.rows = rows;
  }
  override _write(chunk: Buffer | string, _enc: BufferEncoding, cb: () => void): void {
    this.term.feed(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    cb();
  }
  getColorDepth(): number {
    return 24;
  }
  hasColors(): boolean {
    return true;
  }
}

export class FakeStdin extends PassThrough {
  readonly isTTY = true;
  rawMode = false;
  setRawMode(on: boolean): this {
    this.rawMode = on;
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

export interface TestRender {
  terminal: Terminal;
  stdin: FakeStdin;
  stdout: Writable & { columns: number; rows: number };
  frames(): string[];
  /** The live region as one string. */
  lastFrame(): string;
  /** Everything on the terminal as one string (scrollback and live region). */
  screen(): string;
  /** Writes bytes as the terminal would send them (one chunk) and waits for the screen to settle. */
  press(keys: string): Promise<void>;
  /** Waits for pending renders and timers of a few milliseconds. */
  settle(ms?: number): Promise<void>;
  resize(columns: number, rows?: number): Promise<void>;
  rerender(el: React.ReactElement): Promise<void>;
  unmount(): void;
  waitUntilExit(): Promise<unknown>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function renderForTest(
  el: React.ReactElement,
  o: { columns?: number; rows?: number; screenReader?: boolean } = {},
): TestRender {
  const terminal = createTerminal(o.rows ?? 40);
  const stdout = new FakeStdout(o.columns ?? 80, o.rows ?? 40, terminal);
  const stdin = new FakeStdin();
  // Ink reads what the tests write through the same paste guard as the real terminal
  const guarded = createGuardedStdin(stdin);
  const frames: string[] = [];
  const instance = render(el, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: guarded as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
    interactive: true,
    maxFps: 120,
    isScreenReaderEnabled: o.screenReader === true,
    onRender: () => frames.push(terminal.lastFrame().join('\n')),
  });
  const settle = async (ms = 20): Promise<void> => {
    await new Promise<void>((r) => setImmediate(r));
    await instance.waitUntilRenderFlush();
    await sleep(ms);
    await instance.waitUntilRenderFlush();
  };
  return {
    terminal,
    stdin,
    stdout,
    frames: () => frames.slice(),
    lastFrame: () => terminal.lastFrame().join('\n'),
    screen: () => terminal.screen().join('\n'),
    async press(keys) {
      stdin.write(keys);
      await settle();
    },
    settle,
    async resize(columns, rows) {
      stdout.columns = columns;
      if (rows !== undefined) stdout.rows = rows;
      stdout.emit('resize');
      await settle();
    },
    async rerender(next) {
      instance.rerender(next);
      await settle();
    },
    unmount: () => {
      instance.unmount();
      guarded.dispose();
    },
    waitUntilExit: () => instance.waitUntilExit(),
  };
}

// ---------------------------------------------------------------- a scripted host

import {
  createDisplay,
  createRedactor,
  type AgentEvent,
  type ApprovalDecision,
  type ApprovalMode,
  type McpServerStatus,
} from '@frapto/agent-core';
import { createTranslator, type Lang } from '../messages/index.ts';
import type { UndoOutcome } from '../undo.ts';
import type { TrustOffer } from './trust-offers.ts';
import type {
  ApprovalHandler,
  ApprovalRequest,
  HostStatus,
  SessionListing,
  TuiHost,
  UndoPrompts,
} from './host.ts';

export interface FakeTurn {
  prompt: string;
  signal: AbortSignal;
  emit(e: AgentEvent): void;
  /** Ends the turn (resolves `run`). */
  end(): void;
}

export interface FakeCompaction {
  focus: string | undefined;
  signal: AbortSignal;
  emit(e: AgentEvent): void;
  /** Ends the compaction (resolves `compact`). */
  end(result?: Awaited<ReturnType<TuiHost['compact']>>): void;
  /** Ends it as the host would when its promise rejects. */
  fail(message: string): void;
}

export interface FakeHost extends TuiHost {
  turns: FakeTurn[];
  /** Every /compact the App started, in order. */
  compactions: FakeCompaction[];
  /** What `status().context` says. */
  context: HostStatus['context'];
  /** What `status().sandbox` says. */
  sandbox: HostStatus['sandbox'];
  /** What `status().mcp` says. */
  mcp: McpServerStatus[];
  /** Tells the App that the servers changed (what the runtime does when a state changes). */
  changeMcp(): void;
  /** Tells the App a late warning. */
  lateWarning(line: string): void;
  /** How many listeners `onMcp` has now. */
  mcpListeners(): number;
  handler: ApprovalHandler | undefined;
  calls: string[];
  disposed: number;
  sessions: SessionListing[];
  undoOutcome: UndoOutcome;
  undoPrompts: UndoPrompts | undefined;
  /** What /trust offers (empty: nothing waits). */
  offers: TrustOffer[];
  /** What `trust()` does: resolves, or rejects with this message. */
  trustFails: string | undefined;
  /** What the loop does for an approval: emits the request event, then asks the handler. */
  ask(turn: FakeTurn, req: Partial<ApprovalRequest> & { id: string }): Promise<ApprovalDecision>;
}

export function createFakeHost(
  o: { lang?: Lang; mode?: ApprovalMode; route?: string; warnings?: string[] } = {},
): FakeHost {
  const display = createDisplay(createRedactor([]));
  const mcpListeners = new Set<(e: { warning?: string }) => void>();
  const host: FakeHost = {
    version: '0.0.0-test',
    cwd: '/home/me/app',
    t: createTranslator(o.lang ?? 'en'),
    display,
    initial: {
      mode: o.mode ?? 'suggest',
      route: o.route ?? 'frapto/auto',
      warnings: o.warnings ?? [],
      sessionId: 's_0123456789abcdef',
    },
    turns: [],
    compactions: [],
    context: {
      estimatedTokens: 38_000,
      windowTokens: 128_000,
      windowSet: true,
      generation: 0,
      autoCompact: true,
    },
    sandbox: { status: { state: 'off' }, mode: 'off' },
    mcp: [],
    changeMcp: () => {
      for (const cb of [...mcpListeners]) cb({});
    },
    lateWarning: (line) => {
      for (const cb of [...mcpListeners]) cb({ warning: line });
    },
    mcpListeners: () => mcpListeners.size,
    onMcp(cb) {
      mcpListeners.add(cb);
      return () => {
        mcpListeners.delete(cb);
      };
    },
    handler: undefined,
    calls: [],
    disposed: 0,
    sessions: [],
    undoPrompts: undefined,
    offers: [],
    trustFails: undefined,
    undoOutcome: { kind: 'undone', lines: ['Undid turn 1.', 'restored: a.txt'] },
    run(prompt, signal, emit) {
      return new Promise<void>((resolve) => {
        host.turns.push({ prompt, signal, emit, end: resolve });
      });
    },
    compact(focus, signal, emit) {
      host.calls.push(focus === undefined ? 'compact' : `compact:${focus}`);
      return new Promise((resolve, reject) => {
        host.compactions.push({
          focus,
          signal,
          emit,
          end: (r = { status: 'compacted' }) => resolve(r),
          fail: (m) => reject(new Error(m)),
        });
      });
    },
    undo(prompts) {
      host.calls.push('undo');
      host.undoPrompts = prompts;
      return Promise.resolve(host.undoOutcome);
    },
    setMode: (m) => void host.calls.push(`mode:${m}`),
    setRoute: (r) => void host.calls.push(`route:${r}`),
    newSession: () => {
      host.calls.push('new');
      return Promise.resolve({ sessionId: 's_fedcba9876543210', warnings: [] });
    },
    listSessions: () => Promise.resolve(host.sessions),
    resume: (id) => {
      host.calls.push(`resume:${id}`);
      return Promise.resolve({ sessionId: id, warnings: [], messages: 4 });
    },
    status: () => ({
      sessionId: 's_0123456789abcdef',
      undo: true,
      project: { trusted: false, ignoredAllowCount: 0 },
      userRules: 0,
      tainted: false,
      context: host.context,
      sandbox: host.sandbox,
      mcp: host.mcp,
    }),
    trustOffers: () => host.offers.slice(),
    trust: () => {
      host.calls.push('trust');
      if (host.trustFails !== undefined) return Promise.reject(new Error(host.trustFails));
      const granted = host.offers.length;
      host.offers = [];
      return Promise.resolve({ sessionId: 's_0123456789abcdef', warnings: [], granted });
    },
    attachApprover(h) {
      host.handler = h;
    },
    dispose() {
      host.disposed++;
    },
    ask(turn, req) {
      const full: ApprovalRequest = {
        tool: 'run_command',
        summary: { summary: 'Run a command', paths: [], command: 'npm test' },
        reason: 'mode: suggest mode asks before commands run',
        canRemember: true,
        hazards: 0,
        nonAscii: 0,
        ...req,
      };
      turn.emit({ type: 'approval_requested', ...full });
      if (host.handler === undefined) return Promise.resolve('reject');
      return host.handler(full, turn.signal);
    },
  };
  return host;
}
