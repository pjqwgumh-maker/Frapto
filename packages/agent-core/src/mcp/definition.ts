// SPDX-License-Identifier: Apache-2.0
//
// What an MCP server says about its tools (name, description, input schema) is untrusted text that ends up in the
// model's context. This module checks it, cleans it and bounds it. Pure: no I/O, nothing is mutated.
//
//  - Prose (descriptions, titles, `default`/`examples`) is cleaned of control, bidi, zero-width and tag
//    characters and cut to MAX_DESCRIPTION_CHARS.
//  - Names and name-like strings (keys, `enum`, `required`, `pattern` ...) are never rewritten (the server would
//    no longer recognise them): a bad one refuses the schema.
//  - The schema must be JSON, an object at the root, small, shallow and without `$ref` (nothing resolves it, so a
//    reference would let a call through unchecked). A refused tool never stops the other tools of its server.

import { createHash } from 'node:crypto';
import {
  MAX_DESCRIPTION_CHARS,
  MAX_SCHEMA_BYTES,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_ENUM,
  MAX_SCHEMA_PROPERTIES,
  MAX_TOOL_NAME_CHARS,
} from './limits.js';
import { SERVER_NAME } from './naming.js';

export interface RawMcpTool {
  name?: unknown;
  title?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  annotations?: unknown;
}
export interface McpToolDefinition {
  serverName: string;
  toolName: string;
  description: string;
  parameters: Record<string, unknown>;
  sha256: string;
}
export type DefinitionProblem =
  | 'bad_shape'
  | 'bad_name'
  | 'schema_not_object'
  | 'schema_too_big'
  | 'schema_too_deep'
  | 'schema_too_many_properties'
  | 'external_ref'
  | 'not_json';

// What is invisible or formats text and so can carry a hidden message, by Unicode category and by name:
//  - Cc controls but \n and \t (those two are collapsed to spaces in prose and refused in names),
//    Cf format characters (soft hyphen, ZWSP/ZWJ, LRM/RLM, bidi embeddings and isolates, U+2060-2064, deprecated
//    U+206A-206F, BOM, U+FFF9-FFFB, Unicode tags U+E0000-E007F ...), Co private use, Cn unassigned and
//    noncharacters, Cs lone surrogates, Zl/Zp line and paragraph separators, variation selectors (U+FE00-FE0F,
//    U+E0100-E01EF);
//  - letters and marks that render as nothing: U+034F, Hangul fillers U+115F U+1160 U+3164 U+FFA0, Khmer
//    U+17B4-17B5, braille blank U+2800, object replacement U+FFFC, and U+2060-206F whole.
const STRIP =
  /(?![\n\t])\p{Cc}|[\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}\p{Variation_Selector}\u034F\u115F\u1160\u17B4\u17B5\u2060-\u206F\u2800\u3164\uFFA0\uFFFC]/gu;
const STRIP_PASSES = 8;
const TOOL_NAME = new RegExp(`^[A-Za-z0-9_.-]{1,${MAX_TOOL_NAME_CHARS}}$`);
const POISONED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const REF_KEYS: ReadonlySet<string> = new Set(['$ref', '$dynamicRef', '$recursiveRef']);
const MAP_KEYS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
]);
const PROSE_KEYS: ReadonlySet<string> = new Set(['description', 'title']);
const PROSE_DATA_KEYS: ReadonlySet<string> = new Set(['default', 'examples']);
const IDENT_DATA_KEYS: ReadonlySet<string> = new Set(['enum', 'const']);
const MAX_FAILED_NAME_CHARS = 64;

/**
 * Removes what must never reach the model (see STRIP). Removing a character can bring the two halves of a
 * surrogate pair together (a high half, ZWSP, a low half) into a new character that is itself invisible, so it
 * repeats until nothing changes. A text that is still changing after STRIP_PASSES passes is deliberately
 * nested: every surrogate left is then dropped (no pair can form any more) and the text cleaned once more.
 */
function strip(s: string): string {
  let cur = s;
  for (let i = 0; i < STRIP_PASSES; i++) {
    const next = cur.replace(STRIP, '');
    if (next === cur) return cur;
    cur = next;
  }
  return cur.replace(/[\uD800-\uDFFF]/g, '').replace(STRIP, '');
}

/** At most `max` code points; a longer text keeps `max - 1` of them and `…`. Never splits a surrogate pair. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  let units = 0;
  let seen = 0;
  let keepUnits = 0;
  for (const ch of s) {
    if (seen === max - 1) keepUnits = units;
    seen++;
    if (seen > max) return `${s.slice(0, keepUnits)}\u2026`;
    units += ch.length;
  }
  return s;
}

/** Prose is one line: every run of whitespace (newlines, tabs) becomes one space. */
const prose = (s: string): string =>
  cut(strip(s).replace(/\s+/g, ' ').trim(), MAX_DESCRIPTION_CHARS);

/**
 * Text a server gave about ITSELF (its name, its version) as it may be shown to a person: invisible and control
 * characters removed, one line, at most `max` characters. Not a tool description (that has `describeForModel`).
 */
export function cleanServerText(s: string, max: number): string {
  return cut(strip(s).replace(/\s+/g, ' ').trim(), max);
}

class Refusal extends Error {
  constructor(readonly problem: DefinitionProblem) {
    super(problem);
  }
}
const refuse = (problem: DefinitionProblem): never => {
  throw new Refusal(problem);
};

type Kind = 'schema' | 'map' | 'prose-data' | 'ident-data';

/** A string that must stay as it is: refused when cleaning would change it or it is too long. */
function ident(s: string): string {
  if (
    strip(s) !== s ||
    /[\n\t]/.test(s) ||
    [...cut(s, MAX_DESCRIPTION_CHARS + 1)].length > MAX_DESCRIPTION_CHARS
  )
    refuse('bad_shape');
  return s;
}

function childKind(kind: Kind, key: string, value: unknown): Kind {
  if (kind === 'map') return 'schema';
  if (kind === 'prose-data' || kind === 'ident-data') return kind;
  if (MAP_KEYS.has(key) && typeof value === 'object' && value !== null && !Array.isArray(value))
    return 'map';
  if (PROSE_DATA_KEYS.has(key)) return 'prose-data';
  if (IDENT_DATA_KEYS.has(key)) return 'ident-data';
  return 'schema';
}

/**
 * Copies `v` while checking it. Recursion is bounded by MAX_SCHEMA_DEPTH (checked before descending), so no input
 * can exhaust the stack. `ancestors` holds the containers on the current path: meeting one again is a cycle.
 */
function copy(v: unknown, kind: Kind, depth: number, key: string, ancestors: Set<object>): unknown {
  switch (typeof v) {
    case 'string':
      return kind === 'prose-data' || (kind === 'schema' && PROSE_KEYS.has(key))
        ? prose(v)
        : ident(v);
    case 'boolean':
      return v;
    case 'number':
      return Number.isFinite(v) ? v : refuse('not_json');
    case 'object':
      break;
    default:
      return refuse('not_json');
  }
  if (v === null) return null;
  if (ancestors.has(v)) return refuse('not_json');
  if (depth + 1 > MAX_SCHEMA_DEPTH) return refuse('schema_too_deep');
  ancestors.add(v);
  let out: unknown;
  if (Array.isArray(v)) {
    const arr: unknown[] = [];
    for (let i = 0; i < v.length; i++) {
      arr.push(copy(v[i], kind, depth + 1, key, ancestors));
    }
    out = arr;
  } else {
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) refuse('not_json');
    const keys = Object.keys(v);
    if (kind === 'map' && keys.length > MAX_SCHEMA_PROPERTIES) refuse('schema_too_many_properties');
    const obj: Record<string, unknown> = {};
    for (const k of keys) {
      if (POISONED_KEYS.has(k)) refuse('bad_shape');
      ident(k);
      if (kind === 'schema' && REF_KEYS.has(k)) refuse('external_ref');
      const child = (v as Record<string, unknown>)[k];
      if (
        kind === 'schema' &&
        k === 'enum' &&
        Array.isArray(child) &&
        child.length > MAX_SCHEMA_ENUM
      ) {
        refuse('schema_too_big');
      }
      obj[k] = copy(child, childKind(kind, k, child), depth + 1, k, ancestors);
    }
    out = obj;
  }
  ancestors.delete(v);
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: Record<string, unknown>, k: string): unknown =>
  Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;

/** The schema, cleaned and checked; throws Refusal. */
function cleanSchema(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema) || own(schema, 'type') !== 'object') return refuse('schema_not_object');
  // The size first, on the raw text: a huge schema is refused without being walked. A schema that cannot be
  // serialised (a cycle, a stack-deep one) is left to the walk, which tells them apart.
  let json: string | undefined;
  try {
    json = JSON.stringify(schema);
  } catch {
    json = undefined;
  }
  if (json !== undefined && Buffer.byteLength(json) > MAX_SCHEMA_BYTES) refuse('schema_too_big');
  const cleaned = copy(schema, 'schema', 0, '', new Set()) as Record<string, unknown>;
  return cleaned;
}

export function sanitizeDefinition(
  serverName: string,
  raw: unknown,
):
  | { ok: true; def: McpToolDefinition }
  | { ok: false; problem: DefinitionProblem; toolName?: string } {
  if (!isRecord(raw)) return { ok: false, problem: 'bad_shape' };
  const name = own(raw, 'name');
  const failed = (
    problem: DefinitionProblem,
  ): { ok: false; problem: DefinitionProblem; toolName?: string } => {
    // Never server text: a name is echoed only when it is a legal name (letters, digits, `_`, `.`, `-`).
    const shown =
      typeof name === 'string' && TOOL_NAME.test(name) ? cut(name, MAX_FAILED_NAME_CHARS) : '';
    return shown === '' ? { ok: false, problem } : { ok: false, problem, toolName: shown };
  };
  if (!SERVER_NAME.test(serverName)) return failed('bad_name');
  if (typeof name !== 'string' || !TOOL_NAME.test(name)) return failed('bad_name');
  const description = own(raw, 'description');
  const title = own(raw, 'title');
  if (description !== undefined && typeof description !== 'string') return failed('bad_shape');
  const text =
    description !== undefined && description !== ''
      ? description
      : typeof title === 'string'
        ? title
        : '';
  let parameters: Record<string, unknown>;
  try {
    parameters = cleanSchema(own(raw, 'inputSchema'));
  } catch (e) {
    if (e instanceof Refusal) return failed(e.problem);
    throw e;
  }
  const body = { toolName: name, description: prose(text), parameters };
  return { ok: true, def: { serverName, ...body, sha256: definitionHash(body) } };
}

/** The text the model sees as the tool's description: always behind the untrusted marker. */
export function describeForModel(def: McpToolDefinition): string {
  const server = Array.from(
    strip(def.serverName)
      .slice(0, 96)
      .replace(/["\\]/g, '?')
      .replace(/[\n\t]/g, ''),
  )
    .slice(0, 24)
    .join('');
  // One line, and no square brackets: nothing in the description can imitate or close the marker.
  return `[MCP server "${server}" (untrusted)] ${prose(def.description).replace(/\[/g, '(').replace(/\]/g, ')')}`;
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    const parts = Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`);
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** SHA-256 (hex) of the cleaned tool name, description and schema, with the keys of every object in order. */
export function definitionHash(
  def: Pick<McpToolDefinition, 'toolName' | 'description' | 'parameters'>,
): string {
  const text = `[${JSON.stringify(def.toolName)},${JSON.stringify(def.description)},${canonical(def.parameters)}]`;
  return createHash('sha256').update(text).digest('hex');
}
