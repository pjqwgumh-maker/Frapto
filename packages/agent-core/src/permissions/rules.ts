// SPDX-License-Identifier: Apache-2.0
//
// Permission rules: the `[[allow]]` / `[[deny]]` tables of a permissions file, and how a pattern matches.
//
//   [[allow]]
//   tool  = "run_command"
//   match = ["npm test", "git diff*"]
//
// Two kinds of pattern, chosen by the tool the rule is for:
//  - `run_command` (any tool that runs a command): a COMMAND pattern, matched against one whole segment of the
//    command line (the engine splits the line first, shell/split.ts). `*` is any run of characters (`/` and
//    blanks too); every other character, `?` `[` `{` `\` included, stands for itself. There is no way to write a
//    literal `*`. A pattern matches the whole segment, never a prefix: `git diff` does not match `git diff x`
//    and `git diff*` does. Runs of blanks are collapsed on both sides.
//  - every other tool: a PATH pattern, `tools/glob.ts` syntax (`*` stays inside one path element, `**` crosses
//    directories, `{a,b}`, `?`), matched against the REAL path of the file, relative to the workspace root. A
//    pattern that starts with `/` is matched against the absolute real path instead (for deny rules about
//    places outside the workspace). A tool that has no path (a network tool) is matched by the pattern `*` or
//    `**` only, which means "every call of this tool".
//
// A rule file that has any problem grants nothing (the loaders in trust.ts drop every allow rule of it); a
// problem message never repeats what the file said, only where (rule number, line number) and what kind.

import { parse, TomlError } from 'smol-toml';
import { compileGlob, type GlobMatcher } from '../tools/glob.js';
import { collapseBlanks } from '../shell/split.js';

export interface Rule {
  tool: string;
  match: string[];
  /** Where the rule came from. The engine does not trust this field: it takes the list a rule arrived in. */
  source: 'user' | 'project' | 'session' | 'builtin';
}

export interface RuleSet {
  allow: Rule[];
  deny: Rule[];
}

export const MAX_RULES = 500;
export const MAX_PATTERNS_PER_RULE = 200;
export const MAX_PATTERN_CHARS = 1024;
export const MAX_RULES_FILE_BYTES = 256 * 1024;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** Tools whose rules are command patterns. */
export const COMMAND_TOOLS: ReadonlySet<string> = new Set(['run_command']);

export function emptyRules(): RuleSet {
  return { allow: [], deny: [] };
}

// ------------------------------------------------------------------------------------------ command patterns

/** `*` is any string, everything else is literal. Linear in the text for each piece; no backtracking. */
function commandMatcher(pattern: string): (text: string) => boolean {
  const p = collapseBlanks(pattern);
  const parts = p.split('*');
  if (parts.length === 1) return (t) => t === p;
  const first = parts[0] as string;
  const last = parts[parts.length - 1] as string;
  const mids = parts.slice(1, -1).filter((x) => x !== '');
  return (t) => {
    if (!t.startsWith(first) || !t.endsWith(last)) return false;
    let pos = first.length;
    const end = t.length - last.length;
    if (end < pos) return false;
    for (const m of mids) {
      const at = t.indexOf(m, pos);
      if (at < 0 || at + m.length > end) return false;
      pos = at + m.length;
    }
    return true;
  };
}

// ---------------------------------------------------------------------------------------------- path patterns

/** The folding the workspace uses for names: case, Unicode normalisation, and code points a file system ignores. */
const IGNORED = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;
export function foldPath(s: string): string {
  return s.replace(IGNORED, '').normalize('NFD').toLowerCase().normalize('NFD');
}

export interface PathPattern {
  /** The pattern started with `/`: it is matched against absolute real paths. */
  absolute: boolean;
  /** The pattern is `*` / `**`: every call of the tool. */
  toolWide: boolean;
  exact: GlobMatcher;
  folded: GlobMatcher;
}

export function compilePathPattern(pattern: string): PathPattern {
  const absolute = pattern.startsWith('/');
  const body = absolute ? pattern.replace(/^\/+/, '') : pattern;
  if (body === '') throw new Error('empty path pattern');
  return {
    absolute,
    toolWide: !absolute && (pattern === '*' || pattern === '**'),
    exact: compileGlob(body),
    folded: compileGlob(foldPath(body)),
  };
}

export function toPosix(p: string): string {
  return p.includes('\\') && process.platform === 'win32' ? p.replaceAll('\\', '/') : p;
}

/**
 * Does a compiled path pattern match this path? `real` is the absolute real path (`/`-separated), `rel` the same
 * relative to the workspace root (undefined when the path is outside it). Deny rules fold case and Unicode
 * normalisation (a superset of the exact match: a deny rule must not be dodged by a different spelling on a
 * case-insensitive or normalising file system); allow rules compare exactly.
 */
export function pathPatternMatches(
  p: PathPattern,
  real: string,
  rel: string | undefined,
  folding: boolean,
): boolean {
  const text = p.absolute ? real.replace(/^\/+/, '') : rel;
  if (text === undefined || text === '') return false;
  if (p.exact.matches(text)) return true;
  return folding && p.folded.matches(foldPath(text));
}

// -------------------------------------------------------------------------------------------------- the API

/** One pattern against one text. `command`: `*` is anything; `path`: tools/glob.ts syntax, `*` stays in one element. */
export function globMatch(pattern: string, text: string, kind: 'command' | 'path'): boolean {
  if (kind === 'command') return commandMatcher(pattern)(collapseBlanks(text));
  try {
    const p = compilePathPattern(pattern);
    if (p.absolute !== text.startsWith('/')) return false;
    return p.exact.matches(text.replace(/^\/+/, ''));
  } catch {
    return false;
  }
}

export interface CompiledRule {
  rule: Rule;
  /** Matches one segment of a command line (command rules). */
  command: ((segment: string) => boolean)[];
  path: PathPattern[];
}

/** Compiles rules for the engine. THROWS on a pattern that is not valid: a rule must never silently match nothing. */
export function compileRules(rules: readonly Rule[]): CompiledRule[] {
  return rules.map((rule) => {
    if (typeof rule.tool !== 'string' || !Array.isArray(rule.match) || rule.match.length === 0) {
      throw new TypeError('a permission rule needs a tool and a non-empty match list');
    }
    for (const m of rule.match) {
      if (typeof m !== 'string' || m === '')
        throw new TypeError('a permission rule pattern must be a non-empty string');
    }
    if (COMMAND_TOOLS.has(rule.tool)) {
      return { rule, command: rule.match.map(commandMatcher), path: [] };
    }
    return { rule, command: [], path: rule.match.map(compilePathPattern) };
  });
}

function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/**
 * Reads `[[allow]]` / `[[deny]]` tables. Keeps the valid entries and lists what was wrong with the others; an entry
 * with an unknown key, an empty or non-string `match`, a pattern that cannot be compiled, or beyond the 500th is a
 * problem and is dropped. Callers must treat ANY problem as "this file grants nothing" (see trust.ts).
 */
export function parseRules(
  toml: string,
  source: Rule['source'],
): { rules: RuleSet; problems: string[] } {
  const rules: RuleSet = { allow: [], deny: [] };
  const problems: string[] = [];
  if (typeof toml !== 'string') return { rules, problems: ['the rules file is not text'] };
  if (toml.length > MAX_RULES_FILE_BYTES) {
    return { rules, problems: ['the rules file is too large'] };
  }
  let doc: Record<string, unknown>;
  try {
    doc = parse(toml) as Record<string, unknown>;
  } catch (e) {
    // smol-toml's message quotes the source around the error: say where, never what
    const line = e instanceof TomlError && Number.isInteger(e.line) ? ` (line ${e.line})` : '';
    return {
      rules,
      problems: [
        `the rules file is not valid TOML${line}; all of its rules, the deny rules too, are ignored`,
      ],
    };
  }
  for (const key of Object.keys(doc)) {
    if (key !== 'allow' && key !== 'deny')
      problems.push('the rules file has an unknown top-level key');
  }
  let count = 0;
  for (const table of ['allow', 'deny'] as const) {
    const entries = Object.hasOwn(doc, table) ? doc[table] : undefined;
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) {
      problems.push(`"${table}" must be a list of [[${table}]] tables`);
      continue;
    }
    entries.forEach((entry, idx) => {
      const where = `[[${table}]] #${idx + 1}`;
      if (count >= MAX_RULES) {
        if (count === MAX_RULES)
          problems.push(`more than ${MAX_RULES} rules: the rest are ignored`);
        count++;
        return;
      }
      count++;
      if (!isPlainObject(entry)) {
        problems.push(`${where} is not a table`);
        return;
      }
      for (const k of Object.keys(entry)) {
        if (k !== 'tool' && k !== 'match') {
          problems.push(`${where} has an unknown key`);
          return;
        }
      }
      const tool = entry['tool'];
      if (typeof tool !== 'string' || !TOOL_NAME.test(tool)) {
        problems.push(`${where} needs "tool" to be a tool name`);
        return;
      }
      const match = entry['match'];
      if (!Array.isArray(match) || match.length === 0 || match.length > MAX_PATTERNS_PER_RULE) {
        problems.push(
          `${where} needs "match" to be a non-empty list of at most ${MAX_PATTERNS_PER_RULE} patterns`,
        );
        return;
      }
      for (const m of match) {
        if (
          typeof m !== 'string' ||
          m.trim() === '' ||
          m.length > MAX_PATTERN_CHARS ||
          hasControl(m)
        ) {
          problems.push(
            `${where} has a pattern that is empty, too long, not text or contains a control character`,
          );
          return;
        }
      }
      const rule: Rule = { tool, match: match as string[], source };
      try {
        compileRules([rule]);
      } catch {
        problems.push(`${where} has a pattern that is not valid for this tool`);
        return;
      }
      rules[table].push(rule);
    });
  }
  return { rules, problems };
}
