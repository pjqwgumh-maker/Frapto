// SPDX-License-Identifier: Apache-2.0
//
// `grep`: search file contents, in pure Node (no ripgrep, no shell).
//
// Regular expression safety. The pattern is chosen by the model, so it may be (or be talked into) a pattern
// like `(a+)+$` that takes exponential time. The defences, in the order they apply:
//   1. A pattern with no regular expression syntax in it ("handleRequest", "foo bar") is searched as a literal
//      on the main thread (`indexOf`), the same as `fixed_strings: true`. So are the common cases, with no
//      thread to start. This is not an optimisation of semantics: such a pattern means the same thing both ways.
//   2. Any other pattern runs in a `worker_threads` Worker (grepWorker.ts), never on the main thread. The main
//      thread reads the files (through the workspace rules), sends each file's text, and waits for the answer
//      with a timer. When the deadline (10 s) passes, or the turn is aborted, the Worker is `terminate()`d: V8
//      stops a running regular expression at its next backtrack check, so a catastrophic pattern costs the
//      deadline and nothing more. The Worker has no environment, no file access in our code, and a heap limit.
//   3. The pattern is at most 2,000 characters, and is compiled on the main thread first only to report a
//      syntax error (compiling does not run it). It is compiled with the `u` flag when the pattern allows it
//      (so `\\p{L}` works) and without it otherwise (so `\\-` and the like still work).
//   Time. Two clocks run. Each FILE gets its own regular expression budget (2 s): a file that exceeds it is
//   skipped and named (the thread is terminated and a fresh one started), and the search goes on, so one 900 KB
//   minified file can not end a search of the whole tree. The whole search has the overall deadline (10 s): when
//   it arrives, even inside a scan, the search ends with a `[truncated: time limit reached ...]` marker and the
//   matches found so far, NOT an error. It is an error only when every file the expression was tried on was too
//   slow (nothing was searched): then the result says the expression took too long and how to fix that.
//   The Worker is always terminated before `run` returns (success, error, abort or exception): nothing is left
//   running. If no Worker can be started (unsupported runtime, resource limits) the result is a tool error that
//   points at `fixed_strings`, which does not need one.
//
// What is searched: regular files below the path, walked by walk.ts (no symbolic links followed, protected paths
// and hard links to them skipped, `.git` and `node_modules` skipped, and sensitive files (`.env*`, `.npmrc`,
// private keys, ... see `isSensitiveName`) NOT searched when the path is a directory: a search must not hand a
// project's secrets to the model; such a file named as the path is read, because the permission engine sees
// that path and asks). Binary files (a NUL byte
// anywhere) and files over 1 MiB are skipped and counted. Output order: file path order, then line order.

import type { BigIntStats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { basename } from 'node:path';
import { Worker, type WorkerOptions } from 'node:worker_threads';
import { GREP_MAX_MATCHES, GREP_MAX_FILES_SCANNED } from '../limits.js';
import {
  ToolArgError,
  type ActionSummary,
  type Tool,
  type ToolContext,
  type ToolOutput,
} from '../types.js';
import {
  ABORTED_TEXT,
  LineBudget,
  argsObject,
  bodyBudget,
  cutText,
  describedPath,
  displayPath,
  escapeText,
  optionalBool,
  optionalInt,
  optionalString,
  plural,
  requiredString,
  resolveForRead,
  safeName,
} from './common.js';
import { describeFsError, openRegularRead } from './fsutil.js';
import { compileGlob, GlobError, walkBudget, type GlobMatcher } from './glob.js';
import { GREP_WORKER_SOURCE } from './grepWorker.js';
import { describeSkips, emptySkips, walkTree, type WalkSkips, type WalkStop } from './walk.js';

export const GREP_DEFAULT_RESULTS = 100;
export const GREP_MAX_PATTERN_CHARS = 2000;
export const GREP_LINE_CHARS = 300;
/** A hit in a longer line is shown starting this many characters before the match. */
const GREP_BEFORE_CHARS = 150;
/** Regular expression time one file may take (the overall deadline is `limits.grepDeadlineMs`). */
export const GREP_FILE_BUDGET_MS = 2000;
/** Time a new Worker may take to start and compile the pattern. */
const WORKER_START_MS = 5000;
/** Files for which the Worker died (out of memory, crash) before the search is given up. */
const MAX_WORKER_DEATHS = 3;
const MAX_SLOW_NAMES = 5;
const REGEX_ERROR_CHARS = 300;

/** No character that means anything in a regular expression: searched as text. */
const PLAIN_TEXT = /^[A-Za-z0-9_ \t\-,;:'"/#@%&=<>~!]+$/;

interface GrepArgs {
  pattern: string;
  path?: string;
  glob?: string;
  ignore_case?: boolean;
  fixed_strings?: boolean;
  max_results?: number;
}

export interface GrepOptions {
  /** Test seam: how the regular expression Worker is started. */
  createWorker?: (source: string) => Worker;
  /** Test seam: the regular expression time one file may take. */
  fileBudgetMs?: number;
}

interface Hit {
  line: number;
  /** The line, or a window of GREP_LINE_CHARS units of a longer one. */
  text: string;
  /** Length of the whole line in UTF-16 units. */
  len: number;
  /** Where `text` starts in the line. */
  start: number;
}

type ScanResult =
  | { kind: 'hits'; hits: Hit[] }
  /** This file used up its own regular expression budget. */
  | { kind: 'slow' }
  /** The overall deadline arrived (`midScan`: while a file was being scanned). */
  | { kind: 'deadline'; midScan: boolean }
  | { kind: 'aborted' }
  /** The Worker died. */
  | { kind: 'dead' }
  /** V8 refused to run the pattern. */
  | { kind: 'bad'; message: string }
  /** No Worker could be started. */
  | { kind: 'unavailable' };
type Scanner = (text: string, max: number) => Promise<ScanResult>;

/**
 * How the regular expression thread is started. The thread gets NO environment (the relay token and API keys
 * live there), no inherited exec flags, no stdio of its own and a bounded heap. It also runs no code of ours
 * that touches the file system or the network: it receives text and returns match positions.
 */
export function grepWorkerOptions(): WorkerOptions {
  return {
    eval: true,
    env: {},
    execArgv: [],
    stdout: false,
    stderr: false,
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
  };
}

export function defaultCreateWorker(source: string): Worker {
  return new Worker(source, grepWorkerOptions());
}

/** The pattern as a RegExp: with the `u` flag when it allows it (`\\p{L}`), else without (`\\-`). */
function compilePattern(pattern: string, flags: string): { re: RegExp; flags: string } {
  try {
    return { re: new RegExp(pattern, flags + 'u'), flags: flags + 'u' };
  } catch {
    return { re: new RegExp(pattern, flags), flags }; // throws the error to report
  }
}

/** The window of a hit: the whole line when short, else GREP_LINE_CHARS units around the match start. */
function windowOf(l: string, matchAt: number): { text: string; start: number } {
  if (l.length <= GREP_LINE_CHARS) return { text: l, start: 0 };
  let s = Math.max(0, Math.min(matchAt - GREP_BEFORE_CHARS, l.length - GREP_LINE_CHARS));
  const c = l.charCodeAt(s);
  if (s > 0 && c >= 0xdc00 && c <= 0xdfff) s++; // not in the middle of a surrogate pair
  return { text: l.slice(s, s + GREP_LINE_CHARS), start: s };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** Lines of `text` in which `find` returns the index of a match (-1: none); at most `max`. Same line rules as the Worker. */
function scanWithFind(text: string, find: (line: string) => number, max: number): Hit[] {
  const hits: Hit[] = [];
  const n = text.length;
  let start = 0;
  let line = 1;
  while (start < n && hits.length < max) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = n;
    let stop = end;
    if (stop > start && text.charCodeAt(stop - 1) === 13) stop--;
    const l = text.slice(start, stop);
    const at = find(l);
    if (at >= 0) hits.push({ line, len: l.length, ...windowOf(l, at) });
    start = end + 1;
    line++;
  }
  return hits;
}

/** Case-sensitive literal search over the whole text: jumps from match to match instead of testing every line. */
function scanLiteral(text: string, needle: string, max: number): Hit[] {
  const hits: Hit[] = [];
  const n = text.length;
  let from = 0;
  let counted = 0; // line numbers are known for the text before this index
  let line = 1;
  while (hits.length < max) {
    const idx = text.indexOf(needle, from);
    if (idx === -1) break;
    const lineStart = text.lastIndexOf('\n', idx - 1) + 1;
    let end = text.indexOf('\n', idx);
    if (end === -1) end = n;
    for (
      let p = text.indexOf('\n', counted);
      p !== -1 && p < lineStart;
      p = text.indexOf('\n', p + 1)
    )
      line++;
    counted = Math.max(counted, lineStart);
    let stop = end;
    if (stop > lineStart && text.charCodeAt(stop - 1) === 13) stop--;
    const l = text.slice(lineStart, stop);
    hits.push({ line, len: l.length, ...windowOf(l, idx - lineStart) });
    from = end + 1;
    if (from > n) break;
  }
  return hits;
}

/** One Worker at a time; replaced when a file made it get stuck. */
class RegexRunner {
  private seq = 0;
  private fault = false;
  private constructor(private readonly worker: Worker) {
    // an 'error' with nobody listening would crash the process; ours are answered through `ask`
    worker.on('error', () => {
      this.fault = true;
    });
    worker.on('exit', () => {
      this.fault = true;
    });
  }

  /** Throws when no Worker can be started. */
  static start(create: (source: string) => Worker): RegexRunner {
    return new RegexRunner(create(GREP_WORKER_SOURCE));
  }

  private ask(
    msg: unknown,
    until: number,
    signal: AbortSignal,
  ): Promise<Record<string, unknown> | 'timeout' | 'aborted' | 'dead'> {
    if (signal.aborted) return Promise.resolve('aborted');
    if (this.fault) return Promise.resolve('dead');
    return new Promise((resolve) => {
      const finish = (v: Record<string, unknown> | 'timeout' | 'aborted' | 'dead'): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.worker.off('message', onMessage);
        this.worker.off('error', onDead);
        this.worker.off('exit', onDead);
        resolve(v);
      };
      const onMessage = (m: unknown): void => finish(m as Record<string, unknown>);
      const onDead = (): void => finish('dead');
      const onAbort = (): void => finish('aborted');
      const timer = setTimeout(() => finish('timeout'), Math.max(0, until - Date.now()));
      signal.addEventListener('abort', onAbort, { once: true });
      this.worker.on('message', onMessage);
      this.worker.on('error', onDead);
      this.worker.on('exit', onDead);
      this.worker.postMessage(msg);
    });
  }

  /** Compile the pattern in the thread. 'deadline' = the overall deadline arrived while it started. */
  async init(
    pattern: string,
    flags: string,
    globalUntil: number,
    signal: AbortSignal,
  ): Promise<ScanResult | { kind: 'ready' }> {
    const startBound = Date.now() + WORKER_START_MS;
    const until = Math.min(globalUntil, startBound);
    const r = await this.ask({ t: 'init', pattern, flags }, until, signal);
    if (r === 'aborted') return { kind: 'aborted' };
    if (r === 'timeout') {
      // the overall deadline was the nearer bound (timers can fire a millisecond early: do not compare clocks)
      return globalUntil <= startBound ? { kind: 'deadline', midScan: false } : { kind: 'dead' };
    }
    if (r === 'dead') return { kind: 'dead' };
    if (r.t === 'ready') return { kind: 'ready' };
    if (r.t === 'bad') return { kind: 'bad', message: String(r.message) };
    return { kind: 'dead' };
  }

  /** One file's text. `fileUntil` is this file's own budget, `globalUntil` the overall deadline (epoch ms). */
  async scan(
    text: string,
    max: number,
    fileUntil: number,
    globalUntil: number,
    signal: AbortSignal,
  ): Promise<ScanResult> {
    const id = ++this.seq;
    const msg = { t: 'scan', id, text, max, cut: GREP_LINE_CHARS, before: GREP_BEFORE_CHARS };
    const r = await this.ask(msg, Math.min(fileUntil, globalUntil), signal);
    if (r === 'aborted') return { kind: 'aborted' };
    if (r === 'timeout') {
      // which bound was the nearer one decides (timers can fire a millisecond early: do not compare clocks)
      return globalUntil <= fileUntil ? { kind: 'deadline', midScan: true } : { kind: 'slow' };
    }
    if (r === 'dead' || r.id !== id) return { kind: 'dead' };
    if (r.t === 'fail') return { kind: 'bad', message: String(r.message) };
    if (r.t !== 'result') return { kind: 'dead' };
    const raw = r.hits as Array<[number, string, number, number]>;
    return {
      kind: 'hits',
      hits: raw.map(([line, text, len, start]) => ({ line, text, len, start })),
    };
  }

  async close(): Promise<void> {
    await this.worker.terminate().catch(() => undefined);
  }
}

type Loaded =
  { kind: 'text'; text: string } | { kind: 'binary' } | { kind: 'large' } | { kind: 'unreadable' };

async function loadText(
  real: string,
  st: BigIntStats | undefined,
  maxBytes: number,
): Promise<Loaded> {
  if (st !== undefined && st.size > BigInt(maxBytes)) return { kind: 'large' };
  let opened: Awaited<ReturnType<typeof openRegularRead>>;
  try {
    opened = await openRegularRead(real);
  } catch {
    return { kind: 'unreadable' };
  }
  const { handle, stat } = opened;
  try {
    if (stat.size > maxBytes) return { kind: 'large' };
    // one byte more than the limit, to notice a file that grew since it was looked at
    const buf = Buffer.allocUnsafe(Math.min(stat.size, maxBytes) + 1);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await handle.read(buf, got, buf.length - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    if (got > maxBytes) return { kind: 'large' };
    const view = buf.subarray(0, got);
    if (view.indexOf(0) !== -1) return { kind: 'binary' };
    return { kind: 'text', text: new TextDecoder('utf-8', { fatal: false }).decode(view) };
  } catch {
    return { kind: 'unreadable' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function formatHit(shown: string, h: Hit): string {
  const text = cutText(h.text, GREP_LINE_CHARS);
  const more = h.len - (h.start + text.length);
  const before = h.start > 0 ? `[${h.start} characters before]…` : '';
  const after = more > 0 ? `… [${more} more characters]` : '';
  return `${shown}:${h.line}:${before}${escapeText(text)}${after}`;
}

type Extra = { binary: number; tooLarge: number; slow: number };

export interface GrepRun {
  lines: string[];
  truncated: 'results' | 'output' | undefined;
  filesScanned: number;
  /** Files the regular expression finished on (the others were skipped before or while). */
  completed: number;
  skips: WalkSkips & Extra;
  stop: WalkStop | 'scanned';
  /** Files that used up their regular expression budget (names, display form). */
  slowFiles: string[];
  fileBudgetMs: number;
  /** The overall deadline arrived while a file was being scanned. */
  midScan: boolean;
  regex: 'ok' | 'dead' | 'bad' | 'unavailable';
  badMessage: string;
  /** Files for which the Worker died. */
  deaths: number;
}

export function createGrepTool(options: GrepOptions = {}): Tool<GrepArgs> {
  const createWorker = options.createWorker ?? defaultCreateWorker;
  const fileBudgetMs = options.fileBudgetMs ?? GREP_FILE_BUDGET_MS;

  return {
    name: 'grep',
    description:
      'Search file contents for a pattern. Returns matching lines as `<path>:<line number>:<text>` (path relative ' +
      'to the workspace root), in path order then line order. A line longer than 300 characters is shown as a ' +
      'window of 300 characters starting 150 before the match, with `[N characters before]` and `[N more ' +
      'characters]` markers. Control characters other than TAB and invisible or bidirectional characters are ' +
      'shown as escapes (`\\r`, `\\x1b`, `\\u202e`), so the text is not byte-exact. `pattern` is a JavaScript ' +
      'regular expression matched against single lines (no multi-line matching; Unicode mode is used when the ' +
      'pattern allows it, so `\\p{L}` works), or a literal string with `fixed_strings: true` (use that for text ' +
      'with regex characters such as `(`, `.`, `[`). A regular expression gets 2 seconds per file: a file that ' +
      'is slower is skipped and named in the footer, and the whole search stops after 10 seconds with a ' +
      '`[truncated: ...]` note. `path` is a directory (searched recursively) or one file, relative to the ' +
      'workspace root or absolute; default: the workspace root. `glob` limits the files: a pattern without `/` ' +
      'such as `*.ts` matches that name at any depth, one with `/` such as `src/**/*.ts` is relative to `path`. ' +
      'At most 100 matches are returned by default (`max_results`, up to 200); the footer says when more exist. ' +
      'Skipped without reading: binary files, files over 1 MiB, `.git` and `node_modules`, symbolic links, ' +
      'protected files, and when searching a directory the sensitive files (`.env*`, `.npmrc`, `.netrc`, ' +
      '`.envrc`, private keys `*.pem` `*.key` `id_rsa*`, `*.tfvars`); the footer `[skipped: ...]` counts them. ' +
      'To find files by name use glob; to read a file use read_file.',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description:
            'Regular expression (JavaScript syntax, one line at a time), or a literal string when fixed_strings is true. At most 2000 characters.',
        },
        path: {
          type: 'string',
          description: 'Directory or file to search. Default: the workspace root.',
        },
        glob: {
          type: 'string',
          description: 'Only search files matching this glob, e.g. "*.ts" or "src/**/*.{ts,tsx}".',
        },
        ignore_case: { type: 'boolean', description: 'Case-insensitive match. Default false.' },
        fixed_strings: {
          type: 'boolean',
          description: 'Treat pattern as plain text, not a regular expression. Default false.',
        },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: GREP_MAX_MATCHES,
          description: 'Maximum matching lines to return. Default 100, at most 200.',
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    kind: 'read',
    trust: 'local',
    parse(args: unknown): GrepArgs {
      const o = argsObject(args, [
        'pattern',
        'path',
        'glob',
        'ignore_case',
        'fixed_strings',
        'max_results',
      ]);
      const pattern = requiredString(o, 'pattern');
      if (pattern.length > GREP_MAX_PATTERN_CHARS) {
        throw new ToolArgError(
          `"pattern" is too long (limit ${GREP_MAX_PATTERN_CHARS} characters)`,
        );
      }
      const path = optionalString(o, 'path');
      if (path === '') throw new ToolArgError('"path" must not be empty');
      const glob = optionalString(o, 'glob');
      if (glob !== undefined) {
        try {
          compileGlob(glob, { anywhere: true });
        } catch (e) {
          throw new ToolArgError(
            `"glob": ${e instanceof GlobError ? e.message : 'not a valid pattern'}`,
          );
        }
      }
      const ignoreCase = optionalBool(o, 'ignore_case');
      const fixed = optionalBool(o, 'fixed_strings');
      const max = optionalInt(o, 'max_results', 1);
      return {
        pattern,
        ...(path !== undefined ? { path } : {}),
        ...(glob !== undefined ? { glob } : {}),
        ...(ignoreCase !== undefined ? { ignore_case: ignoreCase } : {}),
        ...(fixed !== undefined ? { fixed_strings: fixed } : {}),
        ...(max !== undefined ? { max_results: max } : {}),
      };
    },
    async describe(args: GrepArgs, ctx: ToolContext): Promise<ActionSummary> {
      const where = args.path ?? '.';
      const extra = args.glob !== undefined ? ` (files: ${args.glob})` : '';
      return {
        summary: `Search for ${JSON.stringify(args.pattern)} in ${where}${extra}`,
        paths: [await describedPath(ctx, where)],
      };
    },
    async run(args: GrepArgs, ctx: ToolContext): Promise<ToolOutput> {
      if (ctx.signal.aborted) return { content: ABORTED_TEXT, isError: true };
      const deadlineAt = Date.now() + Math.max(0, ctx.limits.grepDeadlineMs);
      const baseFlags = args.ignore_case === true ? 'i' : '';
      const literal = args.fixed_strings === true || PLAIN_TEXT.test(args.pattern);

      if (literal && args.pattern.includes('\n')) {
        return {
          content:
            'the pattern contains a newline, but lines are matched one at a time; search for one line of it',
          isError: true,
        };
      }
      let test: RegExp;
      let flags = baseFlags;
      try {
        if (literal) {
          test = new RegExp(escapeRegExp(args.pattern), baseFlags);
        } else {
          const c = compilePattern(args.pattern, baseFlags);
          test = c.re;
          flags = c.flags;
        }
      } catch (e) {
        return { content: invalidPattern(e), isError: true };
      }

      const target = await resolveForRead(ctx, args.path ?? '.');
      if (!target.ok) return { content: target.error, isError: true };
      const real = target.verdict.real;
      let st: BigIntStats;
      try {
        st = await lstat(real, { bigint: true });
      } catch (e) {
        return { content: `the path cannot be searched: ${describeFsError(e)}`, isError: true };
      }
      if (!st.isDirectory() && !st.isFile()) {
        return { content: 'the path is neither a file nor a directory', isError: true };
      }
      let matcher: GlobMatcher | undefined;
      if (args.glob !== undefined) matcher = compileGlob(args.glob, { anywhere: true });

      const maxResults = Math.max(
        1,
        Math.min(
          args.max_results ?? GREP_DEFAULT_RESULTS,
          ctx.limits.grepMaxMatches,
          GREP_MAX_MATCHES,
        ),
      );
      const maxScanned = Math.max(
        1,
        Math.min(ctx.limits.grepMaxFilesScanned, GREP_MAX_FILES_SCANNED),
      );

      const out: GrepRun = {
        lines: [],
        truncated: undefined,
        filesScanned: 0,
        completed: 0,
        skips: { ...emptySkips(), binary: 0, tooLarge: 0, slow: 0 },
        stop: 'complete',
        slowFiles: [],
        fileBudgetMs,
        midScan: false,
        regex: 'ok',
        badMessage: '',
        deaths: 0,
      };

      if (st.isFile() && matcher !== undefined && !matcher.matches(basename(real))) {
        return {
          content:
            `No matches for "${safeName(args.pattern).slice(0, 200)}" (scanned 0 files): ` +
            `the file does not match the glob "${safeName(args.glob ?? '')}"`,
        };
      }

      // how one file's text is searched
      let runner: RegexRunner | undefined;
      let regexReady = false;
      const dropRunner = async (): Promise<void> => {
        const r = runner;
        runner = undefined;
        regexReady = false;
        await r?.close();
      };
      let scan: Scanner;
      if (literal && args.ignore_case !== true) {
        scan = (text, max) =>
          Promise.resolve({ kind: 'hits', hits: scanLiteral(text, args.pattern, max) });
      } else if (literal) {
        scan = (text, max) =>
          Promise.resolve({
            kind: 'hits',
            hits: scanWithFind(text, (l) => test.exec(l)?.index ?? -1, max),
          });
      } else {
        scan = async (text, max) => {
          if (runner === undefined) {
            try {
              runner = RegexRunner.start(createWorker);
            } catch {
              return { kind: 'unavailable' };
            }
          }
          if (!regexReady) {
            const ready = await runner.init(args.pattern, flags, deadlineAt, ctx.signal);
            if (ready.kind !== 'ready') return ready;
            regexReady = true;
          }
          return runner.scan(text, max, Date.now() + fileBudgetMs, deadlineAt, ctx.signal);
        };
      }
      const budget = new LineBudget(bodyBudget(ctx.limits.maxToolResultChars));
      let aborted = false;

      /** Searches one file; 'stop' ends the walk. */
      const searchFile = async (
        fileReal: string,
        fileSt: BigIntStats | undefined,
      ): Promise<'continue' | 'stop'> => {
        if (out.filesScanned >= maxScanned) {
          out.stop = 'scanned';
          return 'stop';
        }
        out.filesScanned++;
        const loaded = await loadText(fileReal, fileSt, ctx.limits.maxReadBytes);
        if (loaded.kind === 'binary') out.skips.binary++;
        else if (loaded.kind === 'large') out.skips.tooLarge++;
        else if (loaded.kind === 'unreadable') out.skips.unreadable++;
        if (loaded.kind !== 'text') return 'continue';
        const want = maxResults + 1 - out.lines.length; // one more than allowed: tells "more exist"
        const r = await scan(loaded.text, want);
        const shown = displayPath(ctx.workspace.root, fileReal);
        switch (r.kind) {
          case 'aborted':
            aborted = true;
            return 'stop';
          case 'deadline':
            out.stop = 'deadline';
            out.midScan = r.midScan;
            return 'stop';
          case 'bad':
            out.regex = 'bad';
            out.badMessage = r.message;
            return 'stop';
          case 'unavailable':
            out.regex = 'unavailable';
            return 'stop';
          case 'slow':
            out.skips.slow++;
            out.slowFiles.push(shown);
            await dropRunner(); // the thread is stuck in this file's expression: stop it, start a new one
            return 'continue';
          case 'dead':
            out.deaths++;
            await dropRunner();
            if (out.deaths >= MAX_WORKER_DEATHS) {
              out.regex = 'dead';
              return 'stop';
            }
            return 'continue';
          case 'hits':
            break;
        }
        out.completed++;
        for (const h of r.hits) {
          if (out.lines.length >= maxResults) {
            out.truncated = 'results';
            return 'stop';
          }
          const line = formatHit(shown, h);
          if (!budget.add(line)) {
            out.truncated = 'output';
            return 'stop';
          }
          out.lines.push(line);
        }
        return 'continue';
      };

      try {
        if (st.isFile()) {
          await searchFile(real, st);
        } else {
          const skipNames = new Set<string>();
          if (!target.verdict.flags.includes('git_internal')) skipNames.add('.git');
          if (
            !/(^|[\\/])node_modules([\\/]|$)/.test(real) &&
            matcher?.mentions('node_modules') !== true
          )
            skipNames.add('node_modules');
          const walk = await walkTree(
            real,
            {
              workspace: ctx.workspace,
              signal: ctx.signal,
              ...walkBudget(ctx.limits),
              deadlineAt,
              skipNames,
              skipSensitive: true,
              ...(matcher !== undefined
                ? { shouldDescend: (segments: string[]) => matcher.couldContain(segments) }
                : {}),
            },
            (file) => {
              if (matcher !== undefined && !matcher.matches(file.rel))
                return Promise.resolve('continue');
              return searchFile(file.real, file.st);
            },
          );
          if (out.stop === 'complete') out.stop = walk.stop;
          Object.assign(out.skips, {
            protected: walk.skips.protected,
            symlinks: walk.skips.symlinks,
            special: walk.skips.special,
            sensitive: walk.skips.sensitive,
            excluded: walk.skips.excluded,
            tooDeep: walk.skips.tooDeep,
            dirCapped: walk.skips.dirCapped,
          });
          out.skips.unreadable += walk.skips.unreadable;
        }
      } finally {
        await dropRunner();
      }
      if (aborted || ctx.signal.aborted) {
        return { content: ABORTED_TEXT, isError: true };
      }
      return formatGrep(args, out, maxResults);
    },
  };
}

function invalidPattern(e: unknown): string {
  const msg = (e instanceof Error ? e.message : 'not valid')
    .replace(/^Invalid regular expression: /, '')
    .slice(0, REGEX_ERROR_CHARS);
  return `invalid regular expression: ${safeName(msg)}`;
}

function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10} s`;
}

export function formatGrep(args: GrepArgs, r: GrepRun, maxResults: number): ToolOutput {
  const advice = 'simplify it, or use fixed_strings: true for a plain-text search';
  if (r.regex === 'bad') {
    return { content: invalidPattern(new Error(r.badMessage)), isError: true };
  }
  if (r.regex === 'unavailable') {
    return {
      content:
        'regular expression search is not available here (the worker thread it needs could not be started); ' +
        'use fixed_strings: true for a plain-text search',
      isError: true,
    };
  }
  // every file the expression was tried on was too slow or killed its thread: nothing was searched
  if (r.completed === 0 && r.lines.length === 0 && (r.slowFiles.length > 0 || r.deaths > 0)) {
    const why =
      r.slowFiles.length > 0
        ? `the regular expression took too long (more than ${seconds(r.fileBudgetMs)} on each of ` +
          `${plural(r.slowFiles.length, 'file')}) and was stopped; it probably backtracks catastrophically`
        : 'the regular expression engine failed on every file (out of memory?)';
    return { content: `Error: ${why}; ${advice}.`, isError: true };
  }
  const lines = [...r.lines];
  if (lines.length === 0) {
    lines.push(
      `No matches for "${safeName(args.pattern).slice(0, 200)}" (scanned ${plural(r.filesScanned, 'file')}).`,
    );
  }
  if (r.truncated === 'results') {
    lines.push(
      `[truncated: showing the first ${maxResults} matches (the limit); narrow the pattern, path or glob to see others]`,
    );
  } else if (r.truncated === 'output') {
    lines.push(
      `[truncated: showing the first ${r.lines.length} matches (output size limit); narrow the pattern, path or glob to see others]`,
    );
  }
  if (r.regex === 'dead') {
    lines.push(
      `[truncated: the regular expression engine failed repeatedly (out of memory?); ${advice}]`,
    );
  } else if (r.stop === 'deadline') {
    lines.push(
      r.midScan && r.completed === 0
        ? `[truncated: time limit reached while searching the first file; if the pattern backtracks catastrophically, ${advice}]`
        : `[truncated: time limit reached after scanning ${plural(r.filesScanned, 'file')}; the matches above are what was found so far]`,
    );
  } else if (r.stop === 'scanned' || r.stop === 'entries') {
    lines.push(
      `[truncated: stopped after scanning ${plural(r.filesScanned, 'file')} (the limit); narrow the path or glob]`,
    );
  }
  const skipped = describeSkips(r.skips as never);
  if (skipped !== '') lines.push(`[skipped: ${skipped}]`);
  if (r.slowFiles.length > 0) {
    const names = r.slowFiles.slice(0, MAX_SLOW_NAMES).join(', ');
    const more =
      r.slowFiles.length > MAX_SLOW_NAMES ? ` and ${r.slowFiles.length - MAX_SLOW_NAMES} more` : '';
    lines.push(
      `[regular expression took longer than ${seconds(r.fileBudgetMs)} on: ${names}${more}; those files were not searched (${advice})]`,
    );
  }
  return { content: lines.join('\n') };
}

export const grepTool: Tool<GrepArgs> = createGrepTool();
