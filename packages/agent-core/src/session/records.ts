// SPDX-License-Identifier: Apache-2.0
//
// What a line of the session file may contain, in both directions.
//
// WRITING (`prepareRecord`): the loop already hands over text that went through the sanitiser and the redactor;
// this is the second lock on the same door. Every string that is stored passes the session redactor again, tool
// call arguments stay valid JSON, sizes are bounded, and the record is rebuilt field by field, so nothing the
// caller attached by mistake (an object with a token in it, a function, a getter) can reach the disk.
//
// READING (`parseRecord`): a session file is DATA FROM DISK, not a trusted store: it may be damaged, from a newer
// version, or edited by somebody. Every record is validated and rebuilt from known fields only; a `system` (or
// any unknown) role is refused; ids and names must have the shape the loop gives them; a tool result that is not
// wrapped as untrusted data is wrapped again; text goes through the terminal sanitiser (and the redactor, when
// the caller has one). Nothing in a record can name a permission, an approval mode or a policy: approval and
// event records are validated and then ignored by the loader.

import { parseToolArguments, type ToolCall } from '@frapto/relay-client';
import { pickBoundary, TOOL_RESULT_END_OPEN, TOOL_RESULT_OPEN, wrapToolResult } from '../loop.js';
import { capText, sanitizeForTerminal } from '../terminal.js';
import type { ChatMessage, SessionRecord } from '../types.js';
import { SessionError } from './errors.js';

/** One stored text (a message, the arguments of a call) is cut to this many characters, with a marker. */
export const MAX_FIELD_CHARS = 2 * 1024 * 1024;
/** One line of the file, in bytes. A longer line is never written and never parsed. */
export const MAX_LINE_BYTES = 16 * 1024 * 1024;
/** Turn numbers and token counts that are larger than this are not believed. */
export const MAX_TURN = 1_000_000;
export const MAX_TOKENS_PER_RECORD = 1_000_000_000;
const MAX_META_CHARS = 256;

export const SESSION_ID_RE = /^s_[a-z2-7]{16}$/;
const CALL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const APPROVAL_DECISIONS = new Set(['approve', 'reject', 'approve_always', 'denied']);
const EVENT_KINDS = new Set(['shell_ran', 'interrupted']);

type Redact = (s: string) => string;

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const isTurn = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= MAX_TURN;
const isCount = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= MAX_TOKENS_PER_RECORD;

const bad = (message: string): never => {
  throw new SessionError('bad_record', message);
};

/** The id of a call as the loop stores it (`normalizeId` in loop.ts). */
function normalizeId(id: string): string {
  // the loop cuts ids at 64 and may add `_<n>` to make them unique: 128 leaves room and keeps them distinct
  return id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || 'call';
}
function normalizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 128) || '_';
}

/** Metadata (route, mode, version, paths): one short line, nothing a terminal acts on, no secret. */
export function cleanMeta(s: unknown, redact: Redact | undefined): string {
  if (typeof s !== 'string') return '';
  let t = sanitizeForTerminal(s.slice(0, MAX_FIELD_CHARS)).replace(/\s+/g, ' ').trim();
  if (redact !== undefined) t = redact(t);
  return capText(t, MAX_META_CHARS, 1).text;
}

function cap(s: string): string {
  return s.length > MAX_FIELD_CHARS ? capText(s, MAX_FIELD_CHARS).text : s;
}

// ------------------------------------------------------------------------------------------------ writing

function redactDeep(v: unknown, redact: Redact): unknown {
  if (typeof v === 'string') return redact(v);
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, redact));
  if (typeof v === 'object' && v !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[redact(k)] = redactDeep(x, redact);
    return out;
  }
  return v;
}

const OMITTED_KEY = '_frapto_omitted';
const omitted = (why: string): string => JSON.stringify({ [OMITTED_KEY]: why });

/**
 * Arguments as stored: a JSON object, redacted. Arguments that cannot be stored (not JSON, too large) become an
 * explicit marker object, so that the resumed model, and a person reading the file, can see that something was
 * left out and does not take the call for one with no arguments.
 */
function cleanArgs(argsJson: unknown, redact: Redact | undefined): string {
  if (typeof argsJson !== 'string') return omitted('the arguments were not a valid JSON object');
  if (argsJson.length > MAX_FIELD_CHARS) return omitted('the arguments were too large to store');
  const parsed = parseToolArguments(argsJson);
  if (!parsed.ok) return omitted('the arguments were not a valid JSON object');
  const value = redact === undefined ? parsed.value : redactDeep(parsed.value, redact);
  const out = JSON.stringify(value);
  return out.length > MAX_FIELD_CHARS ? omitted('the arguments were too large to store') : out;
}

function writeCalls(raw: unknown, redact: Redact): ToolCall[] {
  if (!Array.isArray(raw)) return bad('tool calls must be a list');
  return raw.map((c: unknown) => {
    if (!isRecord(c) || typeof c['id'] !== 'string' || typeof c['name'] !== 'string') {
      return bad('a tool call needs an id and a name');
    }
    return {
      id: normalizeId(redact(c['id'])),
      name: normalizeName(redact(c['name'])),
      argsJson: cleanArgs(c['argsJson'], redact),
    };
  });
}

/**
 * The record that is written for `rec`: validated, rebuilt, redacted and bounded. Throws `SessionError`
 * (`bad_record`) for a record that is not one of the appendable kinds. A header is never appended (the writer
 * writes the only one), and a `system` message is never stored.
 */
export function prepareRecord(rec: unknown, redact: Redact, now: () => Date): SessionRecord {
  if (!isRecord(rec) || typeof rec['type'] !== 'string')
    return bad('a session record must be an object');
  const turn = rec['turn'];
  if (!isTurn(turn)) return bad('a session record needs a turn number');
  const ts = (v: unknown): string =>
    typeof v === 'string' && /^\d{4}-\d\d-\d\dT[0-9:.]{8,16}Z$/.test(v) ? v : now().toISOString();
  switch (rec['type']) {
    case 'message': {
      const m = rec['message'];
      if (!isRecord(m)) return bad('a message record needs a message');
      const content = m['content'];
      let message: ChatMessage;
      if (m['role'] === 'user') {
        if (typeof content !== 'string') return bad('a user message needs text');
        message = { role: 'user', content: cap(redact(content)) };
      } else if (m['role'] === 'assistant') {
        if (content !== null && typeof content !== 'string')
          return bad('an assistant message needs text');
        const calls = m['toolCalls'] === undefined ? [] : writeCalls(m['toolCalls'], redact);
        message = {
          role: 'assistant',
          content: content === null ? null : cap(redact(content)),
          ...(calls.length > 0 ? { toolCalls: calls } : {}),
        };
      } else if (m['role'] === 'tool') {
        if (typeof content !== 'string' || typeof m['toolCallId'] !== 'string') {
          return bad('a tool message needs text and a call id');
        }
        message = {
          role: 'tool',
          toolCallId: normalizeId(redact(m['toolCallId'])),
          content: cap(redact(content)),
        };
      } else {
        return bad('only user, assistant and tool messages are stored');
      }
      return { type: 'message', turn, ts: ts(rec['ts']), message };
    }
    case 'approval': {
      const { toolCallId, decision, mode } = rec;
      if (
        typeof toolCallId !== 'string' ||
        typeof decision !== 'string' ||
        !APPROVAL_DECISIONS.has(decision)
      ) {
        return bad('an approval record needs a call id and a decision');
      }
      return {
        type: 'approval',
        turn,
        toolCallId: normalizeId(redact(toolCallId)),
        decision: decision as 'approve',
        mode: cleanMeta(mode, redact),
      };
    }
    case 'usage': {
      const count = (n: unknown): number =>
        typeof n === 'number' && Number.isFinite(n)
          ? Math.min(MAX_TOKENS_PER_RECORD, Math.max(0, Math.trunc(n)))
          : 0;
      return {
        type: 'usage',
        turn,
        promptTokens: count(rec['promptTokens']),
        completionTokens: count(rec['completionTokens']),
        estimated: rec['estimated'] === true,
      };
    }
    case 'undo':
      return { type: 'undo', turn, ts: ts(rec['ts']) };
    case 'event': {
      const kind = rec['kind'];
      if (typeof kind !== 'string' || !EVENT_KINDS.has(kind)) return bad('unknown event kind');
      return { type: 'event', turn, kind: kind as 'shell_ran', ts: ts(rec['ts']) };
    }
    default:
      return bad('this kind of record cannot be appended');
  }
}

// ------------------------------------------------------------------------------------------------ reading

export type Parsed =
  | {
      kind: 'ok';
      rec: Exclude<SessionRecord, { type: 'header' }>;
      notes: string[];
      /** Tool calls of this record that were left out because their id or name cannot be real. */
      droppedCalls?: number;
    }
  | { kind: 'header'; value: Record<string, unknown> }
  | { kind: 'unknown' }
  | { kind: 'invalid'; why: string };

/** Is `content` a result wrapped by `wrapToolResult` with one boundary that appears nowhere else? */
export function isWrappedResult(content: string): boolean {
  if (!content.startsWith(TOOL_RESULT_OPEN)) return false;
  const nl = content.indexOf('\n');
  if (nl === -1) return false;
  const first = content.slice(0, nl);
  const m = / boundary=([0-9a-f]{16})(?: |\])/.exec(first);
  if (m === null || first.indexOf('boundary=') !== first.lastIndexOf('boundary=')) return false;
  const b = m[1]!;
  if (!content.endsWith(`\n${TOOL_RESULT_END_OPEN}${b}]`)) return false;
  // the boundary occurs on the header line and on the end line, and nowhere in between
  return content.split(b).length === 3;
}

function readText(v: unknown, redact: Redact | undefined): string {
  let t = sanitizeForTerminal(cap(v as string));
  if (redact !== undefined) t = redact(t);
  return t;
}

function readCalls(raw: unknown): { calls: ToolCall[]; dropped: number } | undefined {
  if (!Array.isArray(raw)) return undefined;
  const calls: ToolCall[] = [];
  let dropped = 0;
  for (const c of raw as unknown[]) {
    if (!isRecord(c)) {
      dropped++;
      continue;
    }
    const { id, name, argsJson } = c;
    if (
      typeof id !== 'string' ||
      !CALL_ID_RE.test(id) ||
      typeof name !== 'string' ||
      !TOOL_NAME_RE.test(name)
    ) {
      dropped++;
      continue;
    }
    calls.push({ id, name, argsJson: cleanArgs(argsJson, undefined) });
  }
  return { calls, dropped };
}

/** One line of the file as a record, or why it is not one. Never throws. */
export function parseRecord(line: string, redact?: Redact): Parsed {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { kind: 'invalid', why: 'not JSON' };
  }
  if (!isRecord(raw)) return { kind: 'invalid', why: 'not an object' };
  const type = raw['type'];
  if (type === 'header') return { kind: 'header', value: raw };
  if (typeof type !== 'string') return { kind: 'invalid', why: 'no type' };
  const turn = raw['turn'];
  switch (type) {
    case 'message': {
      const m = raw['message'];
      if (!isTurn(turn) || !isRecord(m)) return { kind: 'invalid', why: 'malformed message' };
      const ts = typeof raw['ts'] === 'string' ? cleanMeta(raw['ts'], undefined).slice(0, 40) : '';
      const notes: string[] = [];
      let droppedCalls = 0;
      let message: ChatMessage;
      if (m['role'] === 'user') {
        if (typeof m['content'] !== 'string') return { kind: 'invalid', why: 'malformed message' };
        message = { role: 'user', content: readText(m['content'], redact) };
      } else if (m['role'] === 'assistant') {
        const content = m['content'];
        if (content !== null && typeof content !== 'string')
          return { kind: 'invalid', why: 'malformed message' };
        const read = readCalls(m['toolCalls']);
        droppedCalls = read?.dropped ?? 0;
        message = {
          role: 'assistant',
          content: content === null ? null : readText(content, redact),
          ...(read !== undefined && read.calls.length > 0 ? { toolCalls: read.calls } : {}),
        };
      } else if (m['role'] === 'tool') {
        const id = m['toolCallId'];
        if (typeof id !== 'string' || !CALL_ID_RE.test(id) || typeof m['content'] !== 'string') {
          return { kind: 'invalid', why: 'malformed message' };
        }
        let content = readText(m['content'], redact);
        if (!isWrappedResult(content)) {
          // not what the loop writes: whatever it holds is data, and it is fenced as data again
          content = wrapToolResult('unknown', id, content, true, pickBoundary(content));
          notes.push('a tool result that was not marked as untrusted data was wrapped again');
        }
        message = { role: 'tool', toolCallId: id, content };
      } else {
        return { kind: 'invalid', why: 'refused role' };
      }
      return {
        kind: 'ok',
        rec: { type: 'message', turn, ts, message },
        notes,
        ...(droppedCalls > 0 ? { droppedCalls } : {}),
      };
    }
    case 'undo':
      if (!isTurn(turn)) return { kind: 'invalid', why: 'malformed undo' };
      return { kind: 'ok', rec: { type: 'undo', turn, ts: '' }, notes: [] };
    case 'usage': {
      const { promptTokens, completionTokens } = raw;
      if (!isTurn(turn) || !isCount(promptTokens) || !isCount(completionTokens)) {
        return { kind: 'invalid', why: 'malformed usage' };
      }
      return {
        kind: 'ok',
        rec: {
          type: 'usage',
          turn,
          promptTokens,
          completionTokens,
          estimated: raw['estimated'] === true,
        },
        notes: [],
      };
    }
    case 'approval': {
      const { toolCallId, decision } = raw;
      if (
        !isTurn(turn) ||
        typeof toolCallId !== 'string' ||
        typeof decision !== 'string' ||
        !APPROVAL_DECISIONS.has(decision)
      ) {
        return { kind: 'invalid', why: 'malformed approval' };
      }
      return {
        kind: 'ok',
        rec: {
          type: 'approval',
          turn,
          toolCallId: cleanMeta(toolCallId, undefined).slice(0, 128),
          decision: decision as 'approve',
          mode: cleanMeta(raw['mode'], undefined),
        },
        notes: [],
      };
    }
    case 'event': {
      const kind = raw['kind'];
      if (!isTurn(turn) || typeof kind !== 'string' || !EVENT_KINDS.has(kind))
        return { kind: 'unknown' };
      return {
        kind: 'ok',
        rec: { type: 'event', turn, kind: kind as 'shell_ran', ts: '' },
        notes: [],
      };
    }
    default:
      return { kind: 'unknown' };
  }
}
