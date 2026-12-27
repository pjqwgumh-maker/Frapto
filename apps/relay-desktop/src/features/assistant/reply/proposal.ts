// SPDX-License-Identifier: Apache-2.0
import { createRedactor } from '@frapto/agent-core/browser';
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
  | 'invalid_schema';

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
const ROOT = schema as unknown as { $ref: string; $defs: Record<string, Node> };
const patterns = new Map<string, RegExp>();

function resolve(n: Node): Node {
  if (n.$ref === undefined) return n;
  const name = n.$ref.replace('#/$defs/', '');
  return Object.prototype.hasOwnProperty.call(ROOT.$defs, name) ? (ROOT.$defs[name] as Node) : {};
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The JSON-Schema subset the config schema uses. Own properties only. */
function fits(value: unknown, node: Node, depth = 0): boolean {
  if (depth > 12) return false;
  const n = resolve(node);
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
        if (sub === undefined || !fits(value[k], sub, depth + 1)) return false;
      }
      return (n.required ?? []).every((k) => Object.prototype.hasOwnProperty.call(value, k));
    }
    case 'array':
      return (
        Array.isArray(value) &&
        value.every((v) => (n.items === undefined ? true : fits(v, n.items, depth + 1)))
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
  return fits(config, { $ref: ROOT.$ref }) ? { ok: true } : no('invalid_schema');
}
