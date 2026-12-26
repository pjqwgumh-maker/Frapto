// SPDX-License-Identifier: Apache-2.0
// The whole protocol as ONE document: the schema of every message, the version, the error codes and the limits. It is
// what `spec/app-server.schema.json` holds, so a change to any message, code or limit is a change to that file, and the
// check (`pnpm gen:appserver:check`, schema.snapshot.test.ts) fails until the file is regenerated and committed.
//
// How to read it (`properties` is JSON Schema, draft 2020-12 subset, see JSON_SCHEMA_KEYWORDS):
//   methods.<name>.{params,result}        the request of a client, and the answer to it
//   serverRequests.<name>.{params,result} the request of the server, and the answer of the client
//   notifications.<name>.params           what the server tells
//   protocolVersion, errors, limits       `const` entries: the numbers of the contract
//   reserved.<name>                       names that exist but are not defined yet
// The text is deterministic: keys are sorted at every level, 2-space indent, LF, one final newline, ASCII only.

import { RPC_ERRORS } from './errors';
import * as limits from './limits';
import { METHODS, PROTOCOL_VERSION, SERVER_REQUESTS } from './methods';
import { NOTIFICATIONS, RESERVED_NOTIFICATIONS } from './notifications';
import { s, toJsonSchema, type JsonSchema, type Schema, type Shape } from './schema';

export const PROTOCOL_SCHEMA_ID = 'urn:frapto:app-server:v1';
export const PROTOCOL_SCHEMA_TITLE = 'Frapto app-server protocol v1 (draft)';

const constants = (table: Record<string, number | string>, type: 'number' | 'string'): Shape =>
  Object.fromEntries(
    Object.entries(table).map(([name, value]) => [
      name,
      type === 'number' ? s.literal(value as number) : s.literal(value as string),
    ]),
  );
const pairs = (table: Record<string, { params: Schema; result?: Schema }>): Shape =>
  Object.fromEntries(
    Object.entries(table).map(([name, d]) => [
      name,
      s.object(
        d.result === undefined ? { params: d.params } : { params: d.params, result: d.result },
      ),
    ]),
  );

function protocolSchema(): Schema {
  return s.object({
    protocolVersion: s.literal(PROTOCOL_VERSION),
    methods: s.object(
      pairs(METHODS as unknown as Record<string, { params: Schema; result: Schema }>),
    ),
    serverRequests: s.object(
      pairs(SERVER_REQUESTS as unknown as Record<string, { params: Schema; result: Schema }>),
    ),
    notifications: s.object(
      pairs(NOTIFICATIONS as unknown as Record<string, { params: Schema; result?: Schema }>),
    ),
    reserved: s.object(
      constants(Object.fromEntries(RESERVED_NOTIFICATIONS.map((n) => [n, 'future'])), 'string'),
    ),
    errors: s.object(constants({ ...RPC_ERRORS }, 'number')),
    limits: s.object(constants({ ...limits }, 'number')),
  });
}

/** The document, as plain JSON (keys in the order the DSL writes them; `renderProtocolSchema` sorts them). */
export function protocolDocument(): JsonSchema {
  return toJsonSchema(protocolSchema(), { id: PROTOCOL_SCHEMA_ID, title: PROTOCOL_SCHEMA_TITLE });
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
      out[k] = sorted((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}

/** Writes characters outside printable ASCII as \uXXXX, so the bytes do not depend on an encoding. */
function asciiOnly(json: string): string {
  return json.replace(
    /[^\x0a\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** The canonical text of a document: sorted keys, 2 spaces, LF, one final newline, ASCII only. */
export function renderProtocolSchema(doc: unknown = protocolDocument()): string {
  return `${asciiOnly(JSON.stringify(sorted(doc), null, 2))}\n`;
}

export type SnapshotVerdict =
  { ok: true } | { ok: false; reason: 'missing' | 'drift'; hint: string };

const HINT = 'run `pnpm gen:appserver` and commit spec/app-server.schema.json';

/** Compares the committed text with the emitted one. Not equal is not ok: a missing file, a changed byte, a CR. */
export function compareSnapshot(committed: string | undefined, emitted: string): SnapshotVerdict {
  if (committed === undefined)
    return {
      ok: false,
      reason: 'missing',
      hint: `spec/app-server.schema.json is missing: ${HINT}`,
    };
  if (committed !== emitted)
    return {
      ok: false,
      reason: 'drift',
      hint: `spec/app-server.schema.json is not what the definitions emit: ${HINT}`,
    };
  return { ok: true };
}
