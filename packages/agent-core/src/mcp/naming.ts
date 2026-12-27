// SPDX-License-Identifier: Apache-2.0
//
// How a server's tool is named to the model: mcp__<server>__<tool>, cleaned and cut. The `mcp__` prefix keeps a
// server from shadowing a built-in tool; two tools that end up behind one name are both dropped, never one picked.

import { createHash } from 'node:crypto';
import type { McpToolDefinition } from './definition.js';
import { MAX_MODEL_TOOL_NAME_CHARS } from './limits.js';

/** A server name from `cli.toml`: starts with a letter or digit, then letters, digits, `_` and `-`; 1 to 24. */
export const SERVER_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;

const HASH_CHARS = 8;
const clean = (s: string): string => s.replace(/[^A-Za-z0-9_-]/gu, '_');
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * `mcp__<server>__<tool>` where every character outside [A-Za-z0-9_-] (one per code point) becomes `_`. Over 64
 * characters: the first 55 and `_` and the first 8 hex digits of the SHA-256 of the whole cleaned name.
 */
export function modelToolName(server: string, tool: string): string {
  const full = `mcp__${clean(server)}__${clean(tool)}`;
  if (full.length <= MAX_MODEL_TOOL_NAME_CHARS) return full;
  const hash = createHash('sha256').update(full).digest('hex').slice(0, HASH_CHARS);
  return `${full.slice(0, MAX_MODEL_TOOL_NAME_CHARS - HASH_CHARS - 1)}_${hash}`;
}

export interface DroppedTool {
  toolName: string;
  serverName: string;
  reason: 'collides_with_existing' | 'ambiguous';
}

/**
 * Gives every definition its model name. A name already `taken` (a built-in, an earlier server) drops the tool;
 * two definitions with the same name drop both. The result does not depend on the order of `defs`: `accepted` is
 * sorted by model name and `dropped` by server then tool name.
 */
export function resolveNames(
  defs: readonly McpToolDefinition[],
  taken: ReadonlySet<string>,
): { accepted: Map<string, McpToolDefinition>; dropped: DroppedTool[] } {
  const sorted = [...defs].sort(
    (a, b) => byCode(a.serverName, b.serverName) || byCode(a.toolName, b.toolName),
  );
  const named = sorted.map((def) => ({ def, name: modelToolName(def.serverName, def.toolName) }));
  // Names that differ only in case count as the same name (a case-insensitive log or provider would confuse them).
  const takenLower = new Set([...taken].map((t) => t.toLowerCase()));
  const uses = new Map<string, number>();
  for (const { name } of named)
    uses.set(name.toLowerCase(), (uses.get(name.toLowerCase()) ?? 0) + 1);
  const kept: { name: string; def: McpToolDefinition }[] = [];
  const dropped: DroppedTool[] = [];
  for (const { def, name } of named) {
    const base = { toolName: def.toolName, serverName: def.serverName };
    if (takenLower.has(name.toLowerCase()))
      dropped.push({ ...base, reason: 'collides_with_existing' });
    else if ((uses.get(name.toLowerCase()) ?? 0) > 1)
      dropped.push({ ...base, reason: 'ambiguous' });
    else kept.push({ name, def });
  }
  kept.sort((a, b) => byCode(a.name, b.name));
  return { accepted: new Map(kept.map((k) => [k.name, k.def])), dropped };
}
