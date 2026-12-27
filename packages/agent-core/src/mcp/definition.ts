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

// Control characters but \n and \t (C0, DEL, C1), U+061C, zero-width and direction marks U+200B-200F, line and
// paragraph separators and the bidi embeddings U+2028-202E, U+2060, the bidi isolates U+2066-2069, U+FEFF and the
// Unicode tag characters U+E0000-E007F.
const STRIP =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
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

/** Removes what must never reach the model (see STRIP), and lone surrogates. */
function strip(s: string): string {
  return s.replace(STRIP, '').replace(LONE_SURROGATE, '');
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

const prose = (s: string): string => cut(strip(s), MAX_DESCRIPTION_CHARS);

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
  if (strip(s) !== s || [...cut(s, MAX_DESCRIPTION_CHARS + 1)].length > MAX_DESCRIPTION_CHARS)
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
  const cleaned = copy(schema, 'schema', 0, '', new Set()) as Record<string, unknown>;
  // The raw size counts, not the cleaned one: a huge description must not hide a huge schema.
  if (Buffer.byteLength(JSON.stringify(schema)) > MAX_SCHEMA_BYTES) refuse('schema_too_big');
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
    const shown = typeof name === 'string' ? cut(strip(name), MAX_FAILED_NAME_CHARS) : '';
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
  return `[MCP server "${server}" (untrusted)] ${prose(def.description)}`;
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
