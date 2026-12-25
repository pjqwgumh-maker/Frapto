// SPDX-License-Identifier: Apache-2.0
//
// What the four read-only tools share: turning a model-written path into a directory or file the tool may look
// at, printing names safely, and keeping a result inside its size budget.

import { lstat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { ToolArgError, type ToolContext, type PathVerdict } from '../types.js';
import { describeFsError } from './fsutil.js';

export type OkVerdict = Extract<PathVerdict, { ok: true }>;

/**
 * Characters that must never reach the model (or a screen) as themselves. In a file NAME that is every control
 * character; in file CONTENT it is every control character except TAB (and the newline that ends a line, which
 * the tools split on before they get here), plus invisible, line-separating and bidirectional characters and
 * the tag block. The loop's sanitiser would otherwise rewrite some of them (a lone CR becomes a newline, so a
 * line `x<CR>other.ts:1:text` would turn into a second, forged result line); the tools therefore show them as
 * escapes themselves and the loop has nothing left to rewrite.
 */
const NAME_UNSAFE_SOURCE =
  '[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069\\ufeff]|[\\u{e0000}-\\u{e007f}]';
const TEXT_UNSAFE_SOURCE =
  '[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069\\ufeff]|[\\u{e0000}-\\u{e007f}]';
const UNSAFE_IN_NAME = new RegExp(NAME_UNSAFE_SOURCE, 'gu');
const UNSAFE_IN_NAME_TEST = new RegExp(NAME_UNSAFE_SOURCE, 'u');
const UNSAFE_IN_TEXT = new RegExp(TEXT_UNSAFE_SOURCE, 'gu');
const UNSAFE_IN_TEXT_TEST = new RegExp(TEXT_UNSAFE_SOURCE, 'u');

function escapeChar(c: string): string {
  const n = c.codePointAt(0) as number;
  if (n === 13) return '\\r';
  if (n <= 0xff) return `\\x${n.toString(16).padStart(2, '0')}`;
  if (n <= 0xffff) return `\\u${n.toString(16).padStart(4, '0')}`;
  return `\\u{${n.toString(16)}}`;
}

/**
 * A file name for a result line: control, hidden and bidirectional characters are shown as `\x0a` / `\u202e`.
 * A name with a newline in it can therefore never start a second, forged result line. (Such a file cannot be
 * opened by the name shown: `Workspace.resolve` refuses control characters in a path anyway.)
 */
export function safeName(s: string): string {
  if (!UNSAFE_IN_NAME_TEST.test(s)) return s;
  return s.replace(UNSAFE_IN_NAME, (c) => {
    const n = c.codePointAt(0) as number;
    return n <= 0xff
      ? `\\x${n.toString(16).padStart(2, '0')}`
      : n <= 0xffff
        ? `\\u${n.toString(16).padStart(4, '0')}`
        : `\\u{${n.toString(16)}}`;
  });
}

/**
 * One line of file content for a result: a lone CR is shown as `\r`, other control characters as `\x1b`, and
 * invisible or bidirectional ones as `\u202e` (TAB stays). The text is therefore NOT byte-exact: a tool result
 * must never be used as the `old_string` of an edit (edit_file matches against the bytes it reads itself).
 */
export function escapeText(s: string): string {
  if (!UNSAFE_IN_TEXT_TEST.test(s)) return s;
  return s.replace(UNSAFE_IN_TEXT, escapeChar);
}

/**
 * How many hidden, invisible, bidirectional or control characters `s` holds (what `escapeText` would escape),
 * not counting the CR of a CRLF line end: a write tool says so in its preview, also for text its preview cuts off.
 */
export function countUnsafeChars(s: string): number {
  if (s === '') return 0;
  const t = s.includes('\r\n') ? s.replaceAll('\r\n', '\n') : s;
  return (t.match(UNSAFE_IN_TEXT) ?? []).length;
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** False when `s` holds a lone surrogate (it cannot be written as UTF-8: it would silently become U+FFFD). */
export function isWellFormedText(s: string): boolean {
  return !LONE_SURROGATE.test(s);
}

/** `s` cut to at most `max` UTF-16 units without leaving half of a surrogate pair. */
export function cutText(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return s.slice(0, end);
}

/** The path as the model should write it back: relative to the workspace root, or absolute when outside it. */
export function displayPath(root: string, real: string): string {
  const rel = relative(root, real);
  if (rel === '') return '.';
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return safeName(real);
  return safeName(sep === '/' ? rel : rel.split(sep).join('/'));
}

export function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new ToolArgError(`"${key}" must be a string`);
  return v;
}

export function optionalBool(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw new ToolArgError(`"${key}" must be a boolean`);
  return v;
}

export function optionalInt(
  args: Record<string, unknown>,
  key: string,
  min: number,
): number | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v))
    throw new ToolArgError(`"${key}" must be an integer`);
  if (v < min) throw new ToolArgError(`"${key}" must be at least ${min}`);
  return v;
}

/** The arguments object, checked for shape and for keys the tool does not know. */
export function argsObject(args: unknown, known: readonly string[]): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new ToolArgError('the arguments must be an object');
  }
  const o = args as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!known.includes(k))
      throw new ToolArgError(`unknown argument "${safeName(k).slice(0, 40)}"`);
  }
  return o;
}

export function requiredString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (v === undefined) throw new ToolArgError(`"${key}" is required`);
  if (typeof v !== 'string') throw new ToolArgError(`"${key}" must be a string`);
  if (v === '') throw new ToolArgError(`"${key}" must not be empty`);
  return v;
}

/**
 * What the workspace says about a path the tool is about to read, as the one error text a tool returns when it
 * must not go on. A path that is inside the workspace by its name but leads out through a symbolic link is
 * refused here (the person who approved a path inside the project did not approve a link into the rest of the
 * disk); an absolute path outside the workspace is the permission engine's business (it asks) and passes.
 */
export async function resolveForRead(
  ctx: ToolContext,
  input: string,
): Promise<{ ok: true; verdict: OkVerdict } | { ok: false; error: string }> {
  let v: PathVerdict;
  try {
    v = await ctx.workspace.resolve(input, 'read');
  } catch {
    return { ok: false, error: 'the path could not be checked' };
  }
  if (!v.ok) return { ok: false, error: v.message };
  if (v.flags.includes('symlink_escape')) {
    return {
      ok: false,
      error:
        'this path goes through a symbolic link that leads outside the workspace; it is not read. ' +
        'Use the real location as an absolute path if you mean to read it.',
    };
  }
  return { ok: true, verdict: v };
}

/** Like `resolveForRead`, and the target must be a directory. */
export async function resolveDirForRead(
  ctx: ToolContext,
  input: string,
): Promise<{ ok: true; verdict: OkVerdict } | { ok: false; error: string }> {
  const r = await resolveForRead(ctx, input);
  if (!r.ok) return r;
  try {
    const st = await lstat(r.verdict.real);
    if (!st.isDirectory()) {
      return {
        ok: false,
        error: st.isFile()
          ? 'the path is not a directory (use read_file for a file)'
          : 'the path is not a directory',
      };
    }
  } catch (e) {
    return { ok: false, error: `the path cannot be listed: ${describeFsError(e)}` };
  }
  return r;
}

/** The path a describe() reports: the real one when the workspace accepts the input, else the input itself. */
export async function describedPath(ctx: ToolContext, input: string): Promise<string> {
  try {
    const v = await ctx.workspace.resolve(input, 'read');
    return v.ok ? v.real : input;
  } catch {
    return input;
  }
}

/** Collects result lines up to a character budget; the first line is always taken. */
export class LineBudget {
  readonly lines: string[] = [];
  private chars = 0;
  constructor(private readonly budget: number) {}

  /** False (and nothing added) when the line does not fit. */
  add(line: string): boolean {
    const cost = line.length + 1;
    if (this.lines.length > 0 && this.chars + cost > this.budget) return false;
    this.lines.push(line);
    this.chars += cost;
    return true;
  }
}

/** Characters of body a tool may use, leaving room for its own footer lines. */
export function bodyBudget(maxToolResultChars: number): number {
  return Math.max(500, maxToolResultChars - 1500);
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export const ABORTED_TEXT = 'The search was aborted before it finished.';
