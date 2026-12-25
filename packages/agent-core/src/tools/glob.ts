// SPDX-License-Identifier: Apache-2.0
//
// `glob`: file names by pattern, and the ONE glob implementation of the agent. `compileGlob` / `globMatch` are
// what `grep`'s `glob` filter and the permission rules (permissions/rules.ts, Task 11) build on.
//
// Syntax (the whole of it): `*` any run of characters within one path element, `?` one character (one code
// point), `**` as a whole element: zero or more directories, `{a,b}` alternatives (nestable, across slashes
// too), `\x` the character x literally. Everything else is literal, `[` and `]` included (they are common in
// file names such as `[id]/page.tsx`). Case-sensitive; dot files are ordinary names. A trailing `/` or `**`
// means "everything below". Patterns are relative: no leading `/`, no `..`.
//
// Why this cannot be made to take exponential time (a model chooses the pattern, and the names come from a
// repository somebody else wrote): there is no regular expression. A pattern is compiled to a list of path
// elements; an element is matched against a name by the classic two-pointer wildcard algorithm (it remembers
// only the LAST star, so it needs O(name x element) steps, and names are at most 255 bytes); the elements of the
// pattern are matched against the elements of a path by simulating the automaton with a SET of states, so one
// path costs O(path elements x pattern elements) however many `**` there are (`**/**/**/x` is merged into one).
// Brace expansion is the only way a pattern grows, and it stops at 128 alternatives and 1,024 pattern
// characters, before anything is built. The tool also stops at a deadline and on abort, whatever the pattern.

import { GLOB_MAX_RESULTS, type Limits } from '../limits.js';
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
  describedPath,
  displayPath,
  optionalString,
  requiredString,
  resolveDirForRead,
  safeName,
  type OkVerdict,
} from './common.js';
import { describeSkips, walkTree, type WalkResult } from './walk.js';

export const GLOB_MAX_PATTERN_CHARS = 1024;
export const GLOB_MAX_ALTERNATIVES = 128;
const GLOB_MAX_BRACE_DEPTH = 16;
const GLOB_MAX_SEGMENTS = 64;
/** A walk looks at this many entries per allowed scanned file before it gives up. */
const ENTRIES_PER_SCANNED_FILE = 5;

export class GlobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GlobError';
  }
}

// ------------------------------------------------------------------------------------- brace expansion

/** `a x b`, refusing to build more than `max` strings. */
function cross(a: string[], b: string[], max: number): string[] {
  if (a.length * b.length > max) {
    throw new GlobError(`the pattern expands to too many alternatives (limit ${max})`);
  }
  const out: string[] = [];
  for (const x of a) for (const y of b) out.push(x + y);
  return out;
}

/**
 * Expands `{a,b}` groups. A group needs a matching `}` and at least one top-level comma; otherwise its braces are
 * literal text (so is every unmatched brace). Matching braces are found in one pass, so no input can make this
 * rewind and retry; the work is bounded by `max` strings. `\{`, `\}` and `\,` are not group syntax.
 */
export function expandBraces(pattern: string, max = GLOB_MAX_ALTERNATIVES): string[] {
  const n = pattern.length;
  const match = new Int32Array(n).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < n; i++) {
    const c = pattern[i];
    if (c === '\\') {
      i++;
    } else if (c === '{') {
      stack.push(i);
    } else if (c === '}' && stack.length > 0) {
      match[stack.pop() as number] = i;
    }
  }

  const range = (from: number, to: number, depth: number): string[] => {
    if (depth > GLOB_MAX_BRACE_DEPTH) throw new GlobError('braces are nested too deeply');
    let acc: string[] = [''];
    let lit = '';
    let i = from;
    while (i < to) {
      const c = pattern[i] as string;
      if (c === '\\' && i + 1 < to) {
        lit += pattern.slice(i, i + 2);
        i += 2;
        continue;
      }
      const close = c === '{' ? (match[i] as number) : -1;
      if (close < 0 || close >= to) {
        lit += c;
        i++;
        continue;
      }
      // a group from i to close: split its inside at top-level commas
      const parts: Array<[number, number]> = [];
      let start = i + 1;
      for (let j = i + 1; j < close; j++) {
        const d = pattern[j] as string;
        if (d === '\\') j++;
        else if (d === '{' && (match[j] as number) > 0 && (match[j] as number) < close)
          j = match[j] as number;
        else if (d === ',') {
          parts.push([start, j]);
          start = j + 1;
        }
      }
      parts.push([start, close]);
      acc = cross(acc, [lit], max);
      lit = '';
      if (parts.length < 2) {
        // {x}: literal braces around the (still expanded) inside
        const inner = range(i + 1, close, depth + 1);
        acc = cross(cross(acc, ['{'], max), cross(inner, ['}'], max), max);
      } else {
        const alts: string[] = [];
        for (const [a, b] of parts) {
          for (const s of range(a, b, depth + 1)) alts.push(s);
          if (alts.length > max)
            throw new GlobError(`the pattern expands to too many alternatives (limit ${max})`);
        }
        acc = cross(acc, alts, max);
      }
      i = close + 1;
    }
    return cross(acc, [lit], max);
  };
  return range(0, n, 0);
}

// ------------------------------------------------------------------------------------------- matching

type Token = { t: 'c'; ch: string } | { t: '?' } | { t: '*' };
type Segment =
  { globstar: true } | { globstar: false; tokens: Token[]; literal: string | undefined };

function parseSegment(text: string): Segment {
  const tokens: Token[] = [];
  let literal: string | undefined = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === '\\' && i + 1 < text.length) {
      const cp = text.codePointAt(i + 1) as number;
      const ch = String.fromCodePoint(cp);
      tokens.push({ t: 'c', ch });
      literal += ch;
      i += ch.length;
    } else if (c === '*') {
      if (tokens.length === 0 || tokens[tokens.length - 1]?.t !== '*') tokens.push({ t: '*' });
      literal = undefined;
    } else if (c === '?') {
      tokens.push({ t: '?' });
      literal = undefined;
    } else {
      const cp = text.codePointAt(i) as number;
      const ch = String.fromCodePoint(cp);
      tokens.push({ t: 'c', ch });
      if (literal !== undefined) literal += ch;
      i += ch.length - 1;
    }
  }
  return { globstar: false, tokens, literal };
}

/** One name against one element: wildcard matching that remembers only the last `*`. O(name x element). */
function matchName(tokens: Token[], name: string, chars: string[]): boolean {
  void name;
  const n = chars.length;
  const m = tokens.length;
  let ti = 0;
  let ni = 0;
  let starT = -1;
  let starN = 0;
  while (ni < n) {
    const tk = tokens[ti];
    if (tk !== undefined && tk.t === '*') {
      starT = ti++;
      starN = ni;
    } else if (tk !== undefined && (tk.t === '?' || chars[ni] === tk.ch)) {
      ti++;
      ni++;
    } else if (starT >= 0) {
      ti = starT + 1;
      ni = ++starN;
    } else {
      return false;
    }
  }
  while (ti < m && tokens[ti]?.t === '*') ti++;
  return ti === m;
}

function matchSegment(seg: Segment & { globstar: false }, name: string): boolean {
  if (seg.literal !== undefined) return seg.literal === name;
  return matchName(seg.tokens, name, Array.from(name));
}

interface Alternative {
  segs: Segment[];
}

function compileAlternative(text: string, anywhere: boolean): Alternative {
  if (text.startsWith('/')) throw new GlobError('the pattern must be relative (no leading "/")');
  const segs: Segment[] = [];
  for (const raw of text.split('/')) {
    if (raw === '' || raw === '.') continue;
    if (raw === '..') throw new GlobError('the pattern must not contain ".." elements');
    const seg: Segment = raw === '**' ? { globstar: true } : parseSegment(raw);
    const last = segs[segs.length - 1];
    if (seg.globstar && last?.globstar === true) continue; // **/** is **
    segs.push(seg);
  }
  if (segs.length === 0) throw new GlobError('the pattern is empty');
  if (segs[segs.length - 1]?.globstar === true) segs.push(parseSegment('*')); // dir/** = everything below dir
  if (anywhere && segs.length === 1 && segs[0]?.globstar === false)
    segs.unshift({ globstar: true });
  if (segs.length > GLOB_MAX_SEGMENTS)
    throw new GlobError('the pattern has too many path elements');
  return { segs };
}

export interface GlobMatcher {
  /** Does this relative path (`/`-separated) match? */
  matches(path: string): boolean;
  /** Can a path below the directory with these elements match (false: do not enter it)? */
  couldContain(dirSegments: readonly string[]): boolean;
  /** Does the pattern spell out a directory or file element exactly this name (`node_modules`)? */
  mentions(name: string): boolean;
}

/** The set of automaton states after reading `names`; the last name is a file name when `last` is true. */
function run(segs: Segment[], names: readonly string[], endsWithFile: boolean): Set<number> {
  let states = new Set<number>();
  const close = (set: Set<number>, i: number): void => {
    set.add(i);
    if (i < segs.length && segs[i]?.globstar === true) set.add(i + 1); // ** may match nothing
  };
  close(states, 0);
  for (let k = 0; k < names.length; k++) {
    const name = names[k] as string;
    const isFile = endsWithFile && k === names.length - 1;
    const next = new Set<number>();
    for (const i of states) {
      const seg = segs[i];
      if (seg === undefined) continue;
      if (seg.globstar) {
        if (!isFile) close(next, i); // ** swallows this directory and stays
      } else if (matchSegment(seg, name)) {
        close(next, i + 1);
      }
    }
    states = next;
    if (states.size === 0) break;
  }
  return states;
}

export interface CompileOptions {
  /**
   * A pattern (or alternative) of a single path element matches that name at any depth, like a `.gitignore` line
   * or `rg -g`: `*.ts` means `**\/*.ts`. A pattern with a `/` is left as it is. grep's `glob` filter uses this.
   */
  anywhere?: boolean;
}

export function compileGlob(pattern: string, opts: CompileOptions = {}): GlobMatcher {
  if (typeof pattern !== 'string') throw new GlobError('the pattern must be a string');
  if (pattern.length === 0) throw new GlobError('the pattern is empty');
  if (pattern.length > GLOB_MAX_PATTERN_CHARS) {
    throw new GlobError(`the pattern is too long (limit ${GLOB_MAX_PATTERN_CHARS} characters)`);
  }
  if (pattern.includes('\0')) throw new GlobError('the pattern contains a NUL byte');
  let text = pattern;
  if (text.endsWith('/') && !text.endsWith('\\/')) text += '**';
  const alternatives = expandBraces(text).map((a) => compileAlternative(a, opts.anywhere === true));
  const mentioned = new Set<string>();
  for (const alt of alternatives) {
    for (const s of alt.segs) if (!s.globstar && s.literal !== undefined) mentioned.add(s.literal);
  }
  return {
    matches(path: string): boolean {
      const names = path.split('/').filter((s) => s !== '');
      if (names.length === 0) return false;
      return alternatives.some((alt) => run(alt.segs, names, true).has(alt.segs.length));
    },
    couldContain(dirSegments: readonly string[]): boolean {
      return alternatives.some((alt) => {
        const states = run(alt.segs, dirSegments, false);
        for (const i of states) if (i < alt.segs.length) return true;
        return false;
      });
    },
    mentions(name: string): boolean {
      return mentioned.has(name);
    },
  };
}

/** One pattern against one relative path. For a pattern used many times, compile it once. */
export function globMatch(pattern: string, path: string): boolean {
  return compileGlob(pattern).matches(path);
}

// ------------------------------------------------------------------------------------------------ tool

interface GlobArgs {
  pattern: string;
  path?: string;
}

export interface GlobRun {
  matches: string[];
  truncated: 'results' | 'output' | undefined;
  walk: WalkResult;
  root: string;
}

/** Shared walk setup for `glob` and `grep`: how many entries and how long a walk may take, from the limits. */
export function walkBudget(limits: Limits): { maxEntries: number; deadlineAt: number } {
  return {
    maxEntries: Math.max(1, limits.grepMaxFilesScanned * ENTRIES_PER_SCANNED_FILE),
    deadlineAt: Date.now() + Math.max(0, limits.grepDeadlineMs),
  };
}

export async function runGlob(
  ctx: ToolContext,
  args: GlobArgs,
  matcher: GlobMatcher,
  start: OkVerdict,
): Promise<GlobRun> {
  const matches: string[] = [];
  let truncated: GlobRun['truncated'];
  const maxResults = Math.max(1, Math.min(ctx.limits.globMaxResults, GLOB_MAX_RESULTS));
  const budget = new LineBudget(bodyBudget(ctx.limits.maxToolResultChars));
  const skipNames = new Set<string>();
  if (!start.flags.includes('git_internal')) skipNames.add('.git');
  if (!matcher.mentions('node_modules')) skipNames.add('node_modules');
  void args;
  const walk = await walkTree(
    start.real,
    {
      workspace: ctx.workspace,
      signal: ctx.signal,
      ...walkBudget(ctx.limits),
      skipNames,
      skipSensitive: false,
      shouldDescend: (segments) => matcher.couldContain(segments),
    },
    (file) => {
      if (!matcher.matches(file.rel)) return Promise.resolve('continue');
      if (matches.length >= maxResults) {
        truncated = 'results';
        return Promise.resolve('stop');
      }
      const shown = displayPath(ctx.workspace.root, file.real);
      if (!budget.add(shown)) {
        truncated = 'output';
        return Promise.resolve('stop');
      }
      matches.push(shown);
      return Promise.resolve('continue');
    },
  );
  return { matches, truncated, walk, root: ctx.workspace.root };
}

export function formatGlob(pattern: string, r: GlobRun, maxResults: number): ToolOutput {
  if (r.walk.stop === 'aborted') return { content: ABORTED_TEXT, isError: true };
  const lines = [...r.matches];
  if (lines.length === 0) {
    lines.push(`No files matched "${safeName(pattern)}" (looked at ${r.walk.entries} entries).`);
  }
  if (r.truncated === 'results') {
    lines.push(
      `[truncated: showing the first ${maxResults} matches (the limit); narrow the pattern or path to see others]`,
    );
  } else if (r.truncated === 'output') {
    lines.push(
      `[truncated: showing the first ${r.matches.length} matches (output size limit); narrow the pattern or path to see others]`,
    );
  }
  if (r.walk.stop === 'deadline') {
    lines.push(
      `[truncated: time limit reached after looking at ${r.walk.entries} entries; the results above are what was found so far]`,
    );
  } else if (r.walk.stop === 'entries') {
    lines.push(
      `[truncated: stopped after looking at ${r.walk.entries} entries (the limit); narrow the path]`,
    );
  }
  const skipped = describeSkips(r.walk.skips as never);
  if (skipped !== '') lines.push(`[skipped: ${skipped}]`);
  return { content: lines.join('\n') };
}

export const globTool: Tool<GlobArgs> = {
  name: 'glob',
  description:
    'Find files by name pattern. Returns file paths (not directories) relative to the workspace root, one per line, ' +
    'in ascending order, at most 1000. Syntax: `*` matches any characters within one path element (it never ' +
    'crosses `/`), `**` as a whole element matches any number of directories (including none), `?` matches one ' +
    'character, `{a,b}` matches either alternative; `\\` escapes a character; `[` and `]` are literal. So `*.ts` ' +
    'finds only top-level files, `**/*.ts` finds them at any depth, `src/**/*.{ts,tsx}` limits to src. ' +
    'The pattern is relative to `path` (default: the workspace root) and is case-sensitive. `.git` and ' +
    '`node_modules` are skipped unless the pattern names `node_modules`; symbolic links are not followed or ' +
    'listed; protected files are skipped. The footer line `[skipped: ...]` / `[truncated: ...]` says what was left out. ' +
    'To search file contents use grep; to list one directory use list_dir.',
  parameters: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Glob pattern, e.g. "**/*.test.ts" or "src/**/*.{ts,tsx}". Relative, no "..".',
      },
      path: {
        type: 'string',
        description:
          'Directory to search in, relative to the workspace root or absolute. Default: the workspace root.',
      },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  kind: 'read',
  trust: 'local',
  parse(args: unknown): GlobArgs {
    const o = argsObject(args, ['pattern', 'path']);
    const pattern = requiredString(o, 'pattern');
    try {
      compileGlob(pattern);
    } catch (e) {
      throw new ToolArgError(e instanceof GlobError ? e.message : 'the pattern is not valid');
    }
    const path = optionalString(o, 'path');
    return path === undefined ? { pattern } : { pattern, path };
  },
  async describe(args: GlobArgs, ctx: ToolContext): Promise<ActionSummary> {
    const where = args.path ?? '.';
    return {
      summary: `Find files matching ${args.pattern} in ${where}`,
      paths: [await describedPath(ctx, where)],
    };
  },
  async run(args: GlobArgs, ctx: ToolContext): Promise<ToolOutput> {
    const matcher = compileGlob(args.pattern);
    const start = await resolveDirForRead(ctx, args.path ?? '.');
    if (!start.ok) return { content: start.error, isError: true };
    const maxResults = Math.max(1, Math.min(ctx.limits.globMaxResults, GLOB_MAX_RESULTS));
    const r = await runGlob(ctx, args, matcher, start.verdict);
    return formatGlob(args.pattern, r, maxResults);
  },
};
