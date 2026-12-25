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
//      syntax error (compiling does not run it).
//   A timed-out regular expression is an ERROR result that says so, shows the matches found before it, and tells
//   the model to simplify the pattern or use `fixed_strings`. The Worker is always terminated before `run`
//   returns (success, error, abort or exception): nothing is left running.
//
// What is searched: regular files below the path, walked by walk.ts (no symbolic links followed, protected paths
// and hard links to them skipped, `.git` and `node_modules` skipped, and `.env` / `.env.*` files NOT searched
// when the path is a directory: a search must not hand a project's secrets to the model; a `.env` file named
// as the path is read, because the permission engine sees that path and asks). Binary files (a NUL byte
// anywhere) and files over 1 MiB are skipped and counted. Output order: file path order, then line order.

import type { BigIntStats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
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
}

interface Hit {
  line: number;
  /** The first GREP_LINE_CHARS + 1 UTF-16 units of the line. */
  text: string;
  /** Length of the whole line in UTF-16 units. */
  len: number;
}

type ScanResult =
  { kind: 'hits'; hits: Hit[] } | { kind: 'timeout' } | { kind: 'aborted' } | { kind: 'dead' };
type Scanner = (text: string, max: number) => Promise<ScanResult>;

export function defaultCreateWorker(source: string): Worker {
  return new Worker(source, {
    eval: true,
    env: {}, // the thread never needs the process environment (tokens live there)
    execArgv: [], // nor the parent's loader / inspector flags
    stdout: false,
    stderr: false,
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
  });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** Lines of `text` for which `test` is true, as hits; at most `max`. Same line rules as the Worker. */
function scanWithTest(text: string, test: (line: string) => boolean, max: number): Hit[] {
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
    if (test(l)) hits.push({ line, text: l.slice(0, GREP_LINE_CHARS + 1), len: l.length });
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
  let counted = 0; // text before this index has been counted for line numbers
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
    counted = lineStart;
    let stop = end;
    if (stop > lineStart && text.charCodeAt(stop - 1) === 13) stop--;
    const l = text.slice(lineStart, stop);
    hits.push({ line, text: l.slice(0, GREP_LINE_CHARS + 1), len: l.length });
    from = end + 1;
    counted = Math.max(counted, lineStart);
    if (from > n) break;
  }
  return hits;
}

/** One Worker for one grep call. */
class RegexRunner {
  private seq = 0;
  private fault = false;
  private constructor(private readonly worker: Worker) {
    // an 'error' with nobody listening would crash the process; ours are answered through `ask`
    worker.on('error', () => {
      this.fault = true;
    });
  }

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

  /** Compile in the thread. Anything but 'ready' ends the search (the pattern was checked once already). */
  async init(pattern: string, flags: string, until: number, signal: AbortSignal) {
    return this.ask({ t: 'init', pattern, flags }, until, signal);
  }

  scan(text: string, max: number, until: number, signal: AbortSignal): Promise<ScanResult> {
    const id = ++this.seq;
    return this.ask({ t: 'scan', id, text, max, cut: GREP_LINE_CHARS + 1 }, until, signal).then(
      (r) => {
        if (r === 'timeout' || r === 'aborted' || r === 'dead') return { kind: r };
        if (r.t !== 'result' || r.id !== id) return { kind: 'dead' };
        const raw = r.hits as Array<[number, string, number]>;
        return { kind: 'hits', hits: raw.map(([line, text, len]) => ({ line, text, len })) };
      },
    );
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
  const text = h.len > GREP_LINE_CHARS ? cutText(h.text, GREP_LINE_CHARS) : h.text;
  const more = h.len - text.length;
  return `${shown}:${h.line}:${text}${more > 0 ? `… [${more} more characters]` : ''}`;
}

type Extra = { binary: number; tooLarge: number };

export interface GrepRun {
  lines: string[];
  truncated: 'results' | 'output' | undefined;
  filesScanned: number;
  skips: WalkSkips & Extra;
  stop: WalkStop | 'scanned';
  regex: 'ok' | 'timeout' | 'dead';
}

export function createGrepTool(options: GrepOptions = {}): Tool<GrepArgs> {
  const createWorker = options.createWorker ?? defaultCreateWorker;

  return {
    name: 'grep',
    description:
      'Search file contents for a pattern. Returns matching lines as `<path>:<line number>:<text>` (path relative ' +
      'to the workspace root; lines longer than 300 characters are cut with a count), in path order then line ' +
      'order. `pattern` is a JavaScript regular expression matched against single lines (no multi-line matching), ' +
      'or a literal string with `fixed_strings: true` (use that for text with regex characters such as `(`, `.`, ' +
      '`[`). A catastrophic regular expression is stopped after 10 seconds and reported as an error. `path` is a ' +
      'directory (searched recursively) or one file, relative to the workspace root or absolute; default: the ' +
      'workspace root. `glob` limits the files: a pattern without `/` such as `*.ts` matches that name at any ' +
      'depth, one with `/` such as `src/**/*.ts` is relative to `path`. At most 100 matches are returned by ' +
      'default (`max_results`, up to 200); the footer says when more exist. Skipped without reading: binary ' +
      'files, files over 1 MiB, `.git` and `node_modules`, symbolic links, `.env` files (when searching a ' +
      'directory), protected files; the footer `[skipped: ...]` counts them. To find files by name use glob; to ' +
      'read a file use read_file.',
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
      const flags = args.ignore_case === true ? 'i' : '';
      const literal = args.fixed_strings === true || PLAIN_TEXT.test(args.pattern);

      if (literal && args.pattern.includes('\n')) {
        return {
          content:
            'the pattern contains a newline, but lines are matched one at a time; search for one line of it',
          isError: true,
        };
      }
      let re: RegExp | undefined;
      try {
        re = new RegExp(literal ? escapeRegExp(args.pattern) : args.pattern, flags);
      } catch (e) {
        const msg = (e instanceof Error ? e.message : 'not valid')
          .replace(/^Invalid regular expression: /, '')
          .slice(0, REGEX_ERROR_CHARS);
        return { content: `invalid regular expression: ${msg}`, isError: true };
      }
      const test = re; // literal + ignore_case, and the syntax check for the Worker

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

      // how one file's text is searched
      let runner: RegexRunner | undefined;
      let regexReady = false;
      let scan: Scanner;
      if (literal && args.ignore_case !== true) {
        scan = (text, max) =>
          Promise.resolve({ kind: 'hits', hits: scanLiteral(text, args.pattern, max) });
      } else if (literal) {
        scan = (text, max) =>
          Promise.resolve({ kind: 'hits', hits: scanWithTest(text, (l) => test.test(l), max) });
      } else {
        scan = async (text, max) => {
          if (runner === undefined) runner = RegexRunner.start(createWorker);
          if (!regexReady) {
            const ready = await runner.init(args.pattern, flags, deadlineAt, ctx.signal);
            if (ready === 'timeout' || ready === 'aborted' || ready === 'dead')
              return { kind: ready };
            if (ready.t !== 'ready') return { kind: 'dead' };
            regexReady = true;
          }
          return runner.scan(text, max, deadlineAt, ctx.signal);
        };
      }

      const out: GrepRun = {
        lines: [],
        truncated: undefined,
        filesScanned: 0,
        skips: { ...emptySkips(), binary: 0, tooLarge: 0 },
        stop: 'complete',
        regex: 'ok',
      };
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
        if (r.kind === 'aborted') {
          aborted = true;
          return 'stop';
        }
        if (r.kind === 'timeout' || r.kind === 'dead') {
          out.regex = r.kind;
          return 'stop';
        }
        const shown = displayPath(ctx.workspace.root, fileReal);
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
          if (!/(^|[\\/])node_modules([\\/]|$)/.test(real)) skipNames.add('node_modules');
          const walk = await walkTree(
            real,
            {
              workspace: ctx.workspace,
              signal: ctx.signal,
              ...walkBudget(ctx.limits),
              deadlineAt,
              skipNames,
              skipDotenv: true,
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
        await runner?.close();
      }
      if (aborted || ctx.signal.aborted) {
        return { content: ABORTED_TEXT, isError: true };
      }
      return formatGrep(args, out, maxResults);
    },
  };
}

export function formatGrep(args: GrepArgs, r: GrepRun, maxResults: number): ToolOutput {
  const lines = [...r.lines];
  if (lines.length === 0 && r.regex === 'ok') {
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
  if (r.regex !== 'ok') {
    const why =
      r.regex === 'timeout'
        ? 'the regular expression took too long on one file and was stopped (it probably backtracks catastrophically); ' +
          'simplify it, or use fixed_strings: true for a plain-text search'
        : 'the regular expression engine failed (out of memory?); simplify the pattern or use fixed_strings: true';
    lines.push(
      `Error: ${why}.${r.lines.length > 0 ? ' The matches above were found before it stopped.' : ''}`,
    );
  } else if (r.stop === 'deadline') {
    lines.push(
      `[truncated: time limit reached after scanning ${plural(r.filesScanned, 'file')}; the matches above are what was found so far]`,
    );
  } else if (r.stop === 'scanned' || r.stop === 'entries') {
    lines.push(
      `[truncated: stopped after scanning ${plural(r.filesScanned, 'file')} (the limit); narrow the path or glob]`,
    );
  }
  const skipped = describeSkips(r.skips as never);
  if (skipped !== '') lines.push(`[skipped: ${skipped}]`);
  return r.regex === 'ok'
    ? { content: lines.join('\n') }
    : { content: lines.join('\n'), isError: true };
}

export const grepTool: Tool<GrepArgs> = createGrepTool();
