// SPDX-License-Identifier: Apache-2.0
import { createDisplay, createRedactor } from '@frapto/agent-core/browser';
import schema from '../../../../../../spec/config.schema.json';
import { hasCredentialLiterals } from '../../config/literals';
import { tomlToProposal } from '../../config/tomlCheck';

/**
 * A proposal is text a model wrote. It is checked here and can only ever become a draft in the
 * config editor, which has its own diff and its own save: nothing in this file writes anything,
 * and nothing in a verdict quotes the proposal.
 */
export type ProposalReject =
  | 'too_large'
  | 'not_toml'
  | 'credential_literal'
  | 'touches_server'
  | 'empty'
  /** Valid TOML that the config schema does not allow (unknown key, wrong type, bad value). */
  | 'invalid_schema'
  /** A secret reference that is not `keychain:<name>` or `env:<NAME>` of the plain forms (a `file:` path, `..`). */
  | 'unsafe_reference'
  /** A `base_url` that is not a plain http(s) URL (user info, query, fragment, another scheme). */
  | 'unsafe_url';

export interface Proposal {
  id: string;
  /** The text to put in the editor as a draft. Empty when the proposal was rejected. */
  toml: string;
  verdict: { ok: true } | { ok: false; reason: ProposalReject };
}

/** Longest proposal, in characters (a config fragment; the whole reply is cut at 16 KiB). */
export const MAX_PROPOSAL_CHARS = 8 * 1024;

type Verdict = Proposal['verdict'];
const no = (reason: ProposalReject): Verdict => ({ ok: false, reason });

/** Token shapes (keys, JWTs, bearer values, PEM blocks) and the placeholders of the context pack. */
const SHAPES = createRedactor([]);
const PLACEHOLDER = '[redacted';

const POISON = new Set(['__proto__', 'constructor', 'prototype']);

/* ---- the schema (spec/config.schema.json, generated from the Go structs) ---- */

interface Node {
  $ref?: string;
  type?: string;
  properties?: Record<string, Node>;
  additionalProperties?: boolean | Node;
  items?: Node;
  enum?: unknown[];
  pattern?: string;
  required?: string[];
}
type Root = { $ref?: string; $defs?: Record<string, Node> };
const ROOT = schema as unknown as Root;
const patterns = new Map<string, RegExp>();

/** Keywords that carry no rule: ignoring them cannot loosen the check. */
const ANNOTATIONS = new Set(['description', 'title', 'examples', '$comment', '$schema', '$id']);
/** Keywords the checker implements. Anything else in the schema makes the checker refuse everything. */
const IMPLEMENTED = new Set([
  '$ref',
  'type',
  'properties',
  'additionalProperties',
  'items',
  'enum',
  'pattern',
  'required',
]);
const TYPES = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean']);

/**
 * Where the schema uses something this file does not check (a keyword it does not implement, a type
 * it does not know, a node with no rule at all). The checker would treat such a node as looser than
 * the relay does, so while this list is not empty `configFits` accepts nothing.
 */
export function unsupportedKeywords(root: unknown): string[] {
  const found: string[] = [];
  const defs = isObj(root) && isObj(root['$defs']) ? root['$defs'] : {};
  const visit = (n: unknown, path: string, top: boolean): void => {
    if (!isObj(n)) {
      found.push(`${path}: not a schema object`);
      return;
    }
    for (const k of Object.keys(n)) {
      const known = IMPLEMENTED.has(k) || ANNOTATIONS.has(k) || (top && k === '$defs');
      if (!known) found.push(`${path}.${k}`);
    }
    if (typeof n['$ref'] === 'string') {
      const name = n['$ref'].replace(/^#\/\$defs\//, '');
      if (!n['$ref'].startsWith('#/$defs/') || !Object.prototype.hasOwnProperty.call(defs, name)) {
        found.push(`${path}.$ref`);
      }
    } else if (typeof n['type'] !== 'string' || !TYPES.has(n['type'])) {
      found.push(`${path}.type`);
    }
    const t = n['type'];
    if (t !== 'string' && ('enum' in n || 'pattern' in n)) found.push(`${path}.enum/pattern`);
    if (t !== 'object' && ('properties' in n || 'required' in n || 'additionalProperties' in n)) {
      found.push(`${path}.object keywords`);
    }
    if (t !== 'array' && 'items' in n) found.push(`${path}.items`);
    if (isObj(n['properties'])) {
      for (const k of Object.keys(n['properties']))
        visit(n['properties'][k], `${path}.${k}`, false);
    } else if ('properties' in n) found.push(`${path}.properties`);
    if ('items' in n) visit(n['items'], `${path}[]`, false);
    const ap = n['additionalProperties'];
    if (isObj(ap)) visit(ap, `${path}{}`, false);
    else if ('additionalProperties' in n && ap !== false)
      found.push(`${path}.additionalProperties`);
    if (top) {
      for (const k of Object.keys(defs)) visit(defs[k], `$defs.${k}`, false);
    }
  };
  visit(root, '#', true);
  return found;
}

function resolve(n: Node, root: Root): Node {
  if (n.$ref === undefined) return n;
  const name = n.$ref.replace('#/$defs/', '');
  const defs = root.$defs ?? {};
  return Object.prototype.hasOwnProperty.call(defs, name) ? (defs[name] as Node) : {};
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The JSON-Schema subset the config schema uses. Own properties only. */
function fits(value: unknown, node: Node, root: Root, depth = 0): boolean {
  if (depth > 12) return false;
  const n = resolve(node, root);
  switch (n.type) {
    case 'object': {
      if (!isObj(value)) return false;
      const props = n.properties ?? {};
      for (const k of Object.keys(value)) {
        if (POISON.has(k)) return false;
        const sub = Object.prototype.hasOwnProperty.call(props, k)
          ? props[k]
          : isObj(n.additionalProperties)
            ? n.additionalProperties
            : undefined;
        if (sub === undefined || !fits(value[k], sub, root, depth + 1)) return false;
      }
      return (n.required ?? []).every((k) => Object.prototype.hasOwnProperty.call(value, k));
    }
    case 'array':
      return (
        Array.isArray(value) &&
        value.every((v) => (n.items === undefined ? true : fits(v, n.items, root, depth + 1)))
      );
    case 'string': {
      if (typeof value !== 'string') return false;
      if (n.enum !== undefined && !n.enum.includes(value)) return false;
      if (n.pattern !== undefined) {
        let re = patterns.get(n.pattern);
        if (re === undefined) patterns.set(n.pattern, (re = new RegExp(n.pattern)));
        if (!re.test(value)) return false;
      }
      return true;
    }
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    default:
      return false;
  }
}

/** Does `config` fit the document schema `root`? False for everything when the schema has a rule this file cannot check. */
export function configFits(config: unknown, root: unknown): boolean {
  if (unsupportedKeywords(root).length > 0) return false;
  const r = root as Root;
  return fits(config, r.$ref === undefined ? {} : { $ref: r.$ref }, r);
}

/** Computed once: the real schema is a build-time constant. */
const SCHEMA_UNDERSTOOD = unsupportedKeywords(ROOT).length === 0;

/* ---- references and URLs ---- */

/** The forms the assistant may write: a stored key by plain name, an environment variable by plain name. */
const SAFE_REF = /^(?:keychain:[A-Za-z0-9][A-Za-z0-9._-]{0,63}|env:[A-Za-z_][A-Za-z0-9_]{0,127})$/;
const ANY_REF = /^(?:keychain|env|file):/;

function unsafeReference(config: unknown): boolean {
  const providers = isObj(config) && Array.isArray(config['providers']) ? config['providers'] : [];
  for (const p of providers) {
    if (!isObj(p)) continue;
    const keys = Array.isArray(p['keys']) ? p['keys'] : [];
    if (keys.some((k) => typeof k !== 'string' || !SAFE_REF.test(k))) return true;
    const headers = isObj(p['headers']) ? p['headers'] : {};
    for (const k of Object.keys(headers)) {
      const v = headers[k];
      if (typeof v === 'string' && ANY_REF.test(v) && !SAFE_REF.test(v)) return true;
    }
  }
  return false;
}

/** A base_url is empty (the relay's default) or a plain http(s) URL: no user info, query, fragment or odd characters. */
function unsafeBaseUrl(config: unknown): boolean {
  const providers = isObj(config) && Array.isArray(config['providers']) ? config['providers'] : [];
  for (const p of providers) {
    const v = isObj(p) ? p['base_url'] : undefined;
    if (typeof v !== 'string' || v === '') continue;
    if (/[\s\\?#@]/.test(v) || !/^https?:\/\/[^/]/.test(v)) return true;
    try {
      const u = new URL(v);
      if (u.username !== '' || u.password !== '' || u.hostname === '') return true;
    } catch {
      return true;
    }
  }
  return false;
}

const DISPLAY = createDisplay(SHAPES);
/** Control, bidi or invisible characters anywhere in a key or a value (a TOML escape can carry them). */
function hasHazard(value: unknown, depth = 0): boolean {
  if (depth > 12) return true;
  if (typeof value === 'string') return DISPLAY.approval(value).hazards > 0;
  if (Array.isArray(value)) return value.some((v) => hasHazard(v, depth + 1));
  if (isObj(value)) {
    return Object.keys(value).some(
      (k) => hasHazard(k, depth + 1) || hasHazard(value[k], depth + 1),
    );
  }
  return false;
}

/* ---- credentials in the parsed document (what the line scan cannot see: multi-line strings, dotted keys) ---- */

function holdsCredential(value: unknown, key: string, depth = 0): boolean {
  if (depth > 12) return false; // too deep to be a config; `fits` rejects it
  if (typeof value === 'string') {
    const line =
      key === 'keys'
        ? `keys = [${JSON.stringify(value)}]`
        : `${JSON.stringify(key)} = ${JSON.stringify(value)}`;
    return hasCredentialLiterals(line) || SHAPES(value) !== value || value.includes(PLACEHOLDER);
  }
  if (Array.isArray(value)) return value.some((v) => holdsCredential(v, key, depth + 1));
  if (isObj(value)) return Object.keys(value).some((k) => holdsCredential(value[k], k, depth + 1));
  return false;
}

/** The checks, cheapest first. The order is part of the contract: the first reason found is the one reported. */
export function checkProposal(toml: string): Verdict {
  if (typeof toml !== 'string' || toml.trim() === '') return no('empty');
  if (toml.length > MAX_PROPOSAL_CHARS) return no('too_large');
  // A line or a token that is a credential, or a placeholder the context pack put where one was.
  if (hasCredentialLiterals(toml) || SHAPES(toml) !== toml || toml.includes(PLACEHOLDER)) {
    return no('credential_literal');
  }
  const parsed = tomlToProposal(toml);
  if (!parsed.ok) return no(parsed.message === 'empty' ? 'empty' : 'not_toml');
  const config: unknown = parsed.config;
  // Any [server] content (listen, origins, hosts, body logging, admin settings) is the operator's.
  if (isObj(config) && Object.prototype.hasOwnProperty.call(config, 'server')) {
    return no('touches_server');
  }
  if (holdsCredential(config, '')) return no('credential_literal');
  if (hasHazard(config)) return no('invalid_schema');
  if (!SCHEMA_UNDERSTOOD || !configFits(config, ROOT)) return no('invalid_schema');
  if (unsafeReference(config)) return no('unsafe_reference');
  if (unsafeBaseUrl(config)) return no('unsafe_url');
  return { ok: true };
}
