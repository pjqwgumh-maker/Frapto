// SPDX-License-Identifier: Apache-2.0
// The requests of protocol v1: what a client may ask of the server (`METHODS`) and what the server may ask of the client
// (`SERVER_REQUESTS`, the approval). One definition per message: the params and result schema give the TypeScript type
// (`MethodParams`, `MethodResult`), the check both ends run, and the JSON Schema that is committed to spec/.
//
// The rules the shapes follow (methods.test.ts pins each):
//   - what a CLIENT sends (the params of a request, the answer to an approval) is CLOSED: a key the schema does not name
//     is -32602. What the SERVER sends (results, notifications, the params of an approval request) is OPEN: a client keeps
//     the keys it does not know and ignores them, so the server can add a key without a new major version.
//   - nothing is `unknown`; every string and list has a named maximum (limits.ts); a message cannot be larger than a line.
//   - there is no field that could carry a secret (no token, key, password, environment, header, config path), and no
//     field that says "approve without asking": an approval is answered with one of three words, in a closed object.
//   - a session id is `s_` and 16 characters of base32 (80 bits, the id agent-core makes): a client cannot guess another's.
//   - the texts of an action in an approval request (`summary`, `command`, `diff`, `paths`, `reason`) are the loop's own:
//     hidden and control characters are shown escaped, secrets are redacted, the text is capped. A client shows them AS THEY
//     ARE and must not escape them a second time.
//   - `session.send` text is limited in UTF-8 bytes (`MAX_SEND_TEXT_BYTES`); the schema can only count characters, which
//     are never more than bytes, so the server also checks `isSendTextWithinLimit`.
// No Node module: it runs in the browser (Frapto Desktop) as well.

import { RPC_ERRORS } from './errors';
import type { MethodSpec } from './jsonrpc';
import {
  MAX_ACTION_COMMAND_CHARS,
  MAX_ACTION_DIFF_CHARS,
  MAX_ACTION_PATHS,
  MAX_ACTION_PATH_CHARS,
  MAX_ACTION_SUMMARY_CHARS,
  MAX_CLIENT_NAME_CHARS,
  MAX_CLIENT_VERSION_CHARS,
  MAX_COMPACT_FOCUS_CHARS,
  MAX_CWD_CHARS,
  MAX_LISTED_SESSIONS,
  MAX_MCP_SERVERS,
  MAX_REASON_CHARS,
  MAX_ROUTE_CHARS,
  MAX_SEND_TEXT_BYTES,
  MAX_SESSION_PREVIEW_CHARS,
  MAX_TOOL_NAME_CHARS,
  MAX_TRANSCRIPT_ITEMS,
  MAX_TRANSCRIPT_ITEM_CHARS,
  MAX_TRUST_TEXT_CHARS,
  MAX_UNDO_CONFIRM_PATHS,
  MAX_UNDO_PATHS,
  MAX_UNDO_PATH_CHARS,
  MAX_WARNINGS,
  MAX_WARNING_CHARS,
  MAX_SESSIONS,
  MAX_LINE_BYTES_IN,
  MAX_ID_LENGTH,
} from './limits';
import { s, type Infer, type Schema, type Shape } from './schema';

// ---------- the definition helpers ----------

export type MethodKind = 'request' | 'server_request';

export interface MethodDef<
  N extends string = string,
  P extends Schema = Schema,
  R extends Schema = Schema,
> {
  readonly name: N;
  /** `request`: the client asks, the server answers. `server_request`: the server asks, the client answers. */
  readonly kind: MethodKind;
  readonly params: P;
  readonly result: R;
}

export function defineMethod<const N extends string, P extends Schema, R extends Schema>(
  name: N,
  kind: MethodKind,
  params: P,
  result: R,
): MethodDef<N, P, R> {
  return Object.freeze({ name, kind, params, result });
}

/** A table keyed by name; a name listed twice is a bug in the definitions and stops the module from loading. */
export function tableOf<const T extends readonly { readonly name: string }[]>(
  defs: T,
): { readonly [D in T[number] as D['name']]: D } {
  const table: Record<string, unknown> = {};
  for (const d of defs) {
    if (Object.hasOwn(table, d.name)) throw new Error('protocol: a name is defined twice');
    table[d.name] = d;
  }
  return Object.freeze(table) as { readonly [D in T[number] as D['name']]: D };
}

/** An object the client sends: a key the schema does not name is refused. */
export const closed = <S extends Shape>(shape: S) => s.object(shape);
/** An object the server sends: a key the schema does not name is kept and ignored by the client. */
export const open = <S extends Shape>(shape: S) => s.object(shape, { open: true });

// ---------- shared shapes ----------

/** `s_` and 16 base32 characters: the id agent-core makes for a session. */
export const SESSION_ID_PATTERN = /^s_[a-z2-7]{16}$/;
export const sessionId = s.string({ min: 18, max: 18, pattern: SESSION_ID_PATTERN });
/** A session id, or `latest`. */
const sessionRef = s.string({ min: 6, max: 18, pattern: /^(s_[a-z2-7]{16}|latest)$/ });
/** An absolute path (POSIX, drive letter or UNC) without NUL. Whether it exists is the server's to say. */
const cwd = s.string({ min: 1, max: MAX_CWD_CHARS, pattern: /^(\/|[A-Za-z]:[\\/]|\\\\)[^\x00]*$/ });
/** A route name: printable ASCII without space, as in `cli.toml`. */
const route = s.string({ min: 1, max: MAX_ROUTE_CHARS, pattern: /^[\x21-\x7e]+$/ });
const approvalMode = s.enumOf(['suggest', 'auto-edit', 'full-auto'] as const);
/** Text a server wrote for people: short, display-safe (escaped, redacted) by the server. */
const text = (max: number) => s.string({ max });
const count = s.int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const turnNumber = s.int({ min: 1, max: 1_000_000_000 });
const printable = (min: number, max: number) => s.string({ min, max, pattern: /^[\x20-\x7e]+$/ });
const sha256 = s.string({ min: 64, max: 64, pattern: /^[0-9a-f]{64}$/ });
const trustState = s.enumOf(['none', 'trusted', 'untrusted'] as const);
const undoPath = text(MAX_UNDO_PATH_CHARS);
const pathFlag = s.enumOf([
  'outside_workspace',
  'git_internal',
  'dotenv',
  'symlink_escape',
  'exec_config',
  'shell_startup',
] as const);

/** What the approval screen shows of an action (the TUI shows the same: summary, paths, command, diff, a warning). */
export const actionSummary = open({
  summary: text(MAX_ACTION_SUMMARY_CHARS),
  paths: s.array(text(MAX_ACTION_PATH_CHARS), { max: MAX_ACTION_PATHS }),
  command: s.optional(text(MAX_ACTION_COMMAND_CHARS)),
  diff: s.optional(text(MAX_ACTION_DIFF_CHARS)),
  /** True when the summary, the paths, the command or the diff do NOT show everything the action will do. */
  previewIncomplete: s.optional(s.bool()),
});

export const usageShape = open({
  promptTokens: count,
  completionTokens: count,
  estimated: s.optional(s.bool()),
});

/** A word of a code (a reason, a failure): lower-case letters, digits and `_`, so that a later value does not break an old client. */
const codeWord = s.string({ min: 1, max: 64, pattern: /^[a-z0-9_]+$/ });

/**
 * What the shell sandbox of a session IS, as its own self-test found it (never what the configuration asked for):
 * `state` `active` only after the test passed. `mode` is what cli.toml asked (`required` with `unavailable` means
 * commands are refused). `network: true` says the self-test saw the network cut; `unixSockets` is always `false`
 * when active: path-based unix sockets outside the hidden directories may stay reachable even with the network cut.
 */
export const sandboxState = open({
  // code words, not closed lists: a later server may say `degraded` or `landlock`, and an old client must not drop it.
  // Known today: state off | active | unavailable; mode off | auto | required; kind bubblewrap | seatbelt
  state: codeWord,
  mode: s.optional(codeWord),
  kind: s.optional(codeWord),
  network: s.optional(s.bool()),
  unixSockets: s.optional(s.literal(false)),
  reason: s.optional(codeWord),
});

/**
 * One configured MCP server, by name and state only: nothing that launches it (no command, arguments, environment or
 * directory) is a member. `cwd` is which kind of directory it runs in (its own private one, or the project).
 */
export const mcpServerState = open({
  name: s.string({ min: 1, max: 64, pattern: /^[A-Za-z0-9_.-]+$/ }),
  /** Known today: starting | ready | idle | reconnecting | failed | disabled (a code word: later ones are tolerated). */
  state: codeWord,
  /** Tools the model can use from this server now. */
  tools: count,
  /** Tool definitions that were refused when the server was listed. */
  dropped: s.optional(count),
  /** Tools that cannot be called since a reconnect (their definition changed or they are gone). */
  blocked: s.optional(count),
  /** Known today: active | none | off. */
  sandbox: codeWord,
  /** Known today: private | project. */
  cwd: codeWord,
  failure: s.optional(codeWord),
});

const startResultShape = {
  sessionId,
  cwd: text(MAX_CWD_CHARS),
  approvalMode,
  route,
  warnings: s.array(text(MAX_WARNING_CHARS), { max: MAX_WARNINGS }),
  trust: open({ permissions: trustState, instructions: trustState }),
  /** Added later, optional: a server that does not know it leaves it out, a client that does not know it ignores it. */
  sandbox: s.optional(sandboxState),
  mcp: s.optional(s.array(mcpServerState, { max: MAX_MCP_SERVERS })),
};

const transcriptItem = s.union('kind', {
  user: open({ turn: turnNumber, text: text(MAX_TRANSCRIPT_ITEM_CHARS) }),
  assistant: open({ turn: turnNumber, text: text(MAX_TRANSCRIPT_ITEM_CHARS) }),
  tool: open({
    turn: turnNumber,
    tool: text(MAX_TOOL_NAME_CHARS),
    isError: s.bool(),
    text: text(MAX_TRANSCRIPT_ITEM_CHARS),
  }),
  /** A compacted session: the summary that stands in for the earlier turns (one item, cut short). */
  summary: open({ text: text(MAX_TRANSCRIPT_ITEM_CHARS) }),
});

const optionalSessionStartParams = {
  approvalMode: s.optional(approvalMode),
  confirmFullAuto: s.optional(s.bool()),
  route: s.optional(route),
};

/** The numbers of the agent loop's limits, as `config.get` reports them. */
const limitCount = s.int({ min: 0, max: 1_000_000_000_000 });
const ratio = s.number({ min: 0, max: 1 });

// ---------- the requests of a client ----------

export const METHODS = tableOf([
  defineMethod(
    'initialize',
    'request',
    closed({
      // any whole number: a version this server does not speak is -32002 with `supported`, not -32602
      protocolVersion: s.int({ min: 0, max: 2 ** 31 - 1 }),
      clientInfo: closed({
        name: printable(1, MAX_CLIENT_NAME_CHARS),
        version: printable(1, MAX_CLIENT_VERSION_CHARS),
      }),
    }),
    open({
      protocolVersion: s.literal(1),
      serverInfo: open({
        name: s.literal('frapto'),
        version: printable(1, MAX_CLIENT_VERSION_CHARS),
      }),
      capabilities: open({
        compaction: s.bool(),
        undo: s.bool(),
        approvalModes: s.array(approvalMode, { max: 3 }),
        /** Reserved: `tool.output.delta` is not sent in v1. */
        toolOutputDelta: s.literal(false),
        /** Not supported in v1: `session.send` takes text only. */
        attachments: s.literal(false),
      }),
      limits: open({
        maxLineBytes: s.int({ min: 1, max: MAX_LINE_BYTES_IN }),
        maxSessions: s.int({ min: 1, max: MAX_SESSIONS }),
        approvalTimeoutMs: s.int({ min: 1, max: 2 ** 31 - 1 }),
        maxSendTextBytes: s.int({ min: 1, max: MAX_SEND_TEXT_BYTES }),
      }),
    }),
  ),
  defineMethod('shutdown', 'request', closed({}), open({})),
  defineMethod(
    'session.start',
    'request',
    closed({ cwd, ...optionalSessionStartParams }),
    open(startResultShape),
  ),
  defineMethod(
    'session.resume',
    'request',
    closed({ cwd, sessionId: sessionRef, ...optionalSessionStartParams }),
    open({
      ...startResultShape,
      /** The newest items, display-ready, each cut to MAX_TRANSCRIPT_ITEM_CHARS. */
      transcript: s.array(transcriptItem, { max: MAX_TRANSCRIPT_ITEMS }),
    }),
  ),
  defineMethod(
    'session.list',
    'request',
    closed({ cwd }),
    open({
      sessions: s.array(
        open({
          id: sessionId,
          createdAt: s.string({ min: 20, max: 30, pattern: /^[0-9TZ:.-]+$/ }),
          preview: text(MAX_SESSION_PREVIEW_CHARS),
        }),
        { max: MAX_LISTED_SESSIONS },
      ),
    }),
  ),
  defineMethod(
    'session.send',
    'request',
    // characters here; the server also checks the UTF-8 bytes (isSendTextWithinLimit)
    closed({ sessionId, text: s.string({ min: 1, max: MAX_SEND_TEXT_BYTES }) }),
    open({ turn: turnNumber }),
  ),
  defineMethod(
    'session.interrupt',
    'request',
    closed({ sessionId }),
    open({ interrupted: s.bool() }),
  ),
  defineMethod(
    'session.undo',
    'request',
    closed({
      sessionId,
      /** Overwrite a file that was changed after the agent wrote it. */
      force: s.optional(s.bool()),
      /** The paths (as `needsConfirmation` showed them) the person agreed to have restored. Only these. */
      confirmPaths: s.optional(s.array(undoPath, { max: MAX_UNDO_CONFIRM_PATHS })),
      /** The files outside the workspace (as `outside` showed them) the person agreed to have restored. Only these. */
      restoreOutsidePaths: s.optional(s.array(undoPath, { max: MAX_UNDO_CONFIRM_PATHS })),
    }),
    open({
      status: s.enumOf(['report', 'nothing', 'turn_in_progress', 'disabled'] as const),
      turn: s.optional(turnNumber),
      restored: s.array(undoPath, { max: MAX_UNDO_PATHS }),
      removed: s.array(undoPath, { max: MAX_UNDO_PATHS }),
      conflicts: s.array(
        open({
          path: undoPath,
          reason: s.enumOf([
            'modified_after',
            'missing',
            'unsafe_path',
            'needs_confirmation',
            'backup_unusable',
            'io_error',
          ] as const),
        }),
        { max: MAX_UNDO_PATHS },
      ),
      outside: s.array(
        open({
          path: undoPath,
          status: s.enumOf(['restored', 'removed', 'unchanged', 'left'] as const),
          copyKept: s.bool(),
        }),
        { max: MAX_UNDO_PATHS },
      ),
      /** Paths that need a go-ahead before they are touched, with why (a `.env`, `.git`, a shell start-up file ...). */
      needsConfirmation: s.array(open({ path: undoPath, flags: s.array(pathFlag, { max: 6 }) }), {
        max: MAX_UNDO_PATHS,
      }),
      /** A shell command ran in the turn: whatever it did is NOT undone. */
      shellRan: s.bool(),
      fullyUndone: s.bool(),
      /** A list above was cut to its maximum, or a path was too long to name. */
      truncated: s.bool(),
    }),
  ),
  defineMethod(
    'session.compact',
    'request',
    closed({ sessionId, focus: s.optional(text(MAX_COMPACT_FOCUS_CHARS)) }),
    open({
      status: s.enumOf(['compacted', 'failed', 'nothing'] as const),
      beforeTokens: s.optional(count),
      afterTokens: s.optional(count),
    }),
  ),
  defineMethod(
    'session.setApproval',
    'request',
    closed({ sessionId, mode: approvalMode, confirmFullAuto: s.optional(s.bool()) }),
    open({ mode: approvalMode }),
  ),
  defineMethod('session.setRoute', 'request', closed({ sessionId, route }), open({ route })),
  defineMethod('session.close', 'request', closed({ sessionId }), open({})),
  defineMethod(
    'config.get',
    'request',
    closed({ cwd: s.optional(cwd) }),
    // built field by field by the server (an allow list): there is no member that could hold a path or a secret
    open({
      route,
      approvalMode,
      language: s.enumOf(['auto', 'ja', 'en'] as const),
      limits: open({
        maxToolCallsPerTurn: limitCount,
        sessionTokenBudget: limitCount,
        turnWallClockMs: limitCount,
        toolAbortGraceMs: limitCount,
        maxReadBytes: limitCount,
        readDefaultLines: limitCount,
        readMaxLineChars: limitCount,
        grepMaxMatches: limitCount,
        grepMaxFilesScanned: limitCount,
        grepDeadlineMs: limitCount,
        globMaxResults: limitCount,
        maxToolResultChars: limitCount,
        shellDefaultTimeoutMs: limitCount,
        shellMaxTimeoutMs: limitCount,
        shellMaxCaptureBytes: limitCount,
        streamRetryMax: limitCount,
      }),
      context: open({
        windowTokens: limitCount,
        triggerRatio: ratio,
        hardRatio: ratio,
        keepRecentTokens: limitCount,
        summaryMaxTokens: limitCount,
        summarizerInputTokens: limitCount,
        summarizerRoute: s.nullable(route),
        summarizerTimeoutMs: limitCount,
        minGrowthTokens: limitCount,
        maxAutoPerTurn: limitCount,
        autoCompact: s.bool(),
      }),
      relay: open({
        connected: s.bool(),
        /** Where the relay's address came from. The token itself is never reported. */
        source: s.optional(s.enumOf(['env', 'file'] as const)),
        host: s.optional(s.string({ min: 1, max: 255, pattern: /^[A-Za-z0-9.:\[\]-]+$/ })),
      }),
    }),
  ),
  defineMethod(
    'trust.get',
    'request',
    closed({ cwd }),
    open({
      permissions: open({
        state: trustState,
        sha256: s.optional(sha256),
        allowRules: count,
        summary: s.optional(text(MAX_TRUST_TEXT_CHARS)),
      }),
      instructions: open({
        state: trustState,
        sha256: s.optional(sha256),
        bytes: s.optional(count),
        preview: s.optional(text(MAX_TRUST_TEXT_CHARS)),
      }),
    }),
  ),
  defineMethod(
    'trust.grant',
    'request',
    // the hash names exactly what the person was shown: a file that changed since is -32014 (staleOffer)
    closed({ cwd, kind: s.enumOf(['permissions', 'instructions'] as const), sha256 }),
    open({ granted: s.literal(true), appliesTo: s.literal('new_sessions') }),
  ),
] as const);

// ---------- the requests of the server ----------

export const SERVER_REQUESTS = tableOf([
  defineMethod(
    'approval.request',
    'server_request',
    open({
      sessionId,
      /** Unique for the server's life; the answer must name nothing else, and answers to an unknown id change nothing. */
      approvalId: s.string({ min: 1, max: MAX_ID_LENGTH, pattern: /^[A-Za-z0-9_.:-]+$/ }),
      /** The tool call this is about: the `toolCallId` of the `tool.proposed` before it. */
      toolCallId: s.string({ min: 1, max: MAX_ID_LENGTH, pattern: /^[A-Za-z0-9_.:-]+$/ }),
      turn: turnNumber,
      tool: text(MAX_TOOL_NAME_CHARS),
      summary: actionSummary,
      reason: text(MAX_REASON_CHARS),
      /** "Always allow" may be offered. A client that cannot show the whole action must not offer it. */
      canRemember: s.bool(),
      /** Hidden or control characters that were escaped in the texts; more than 0 deserves a banner. */
      hazards: count,
      /** Non-ASCII characters left as they are (a look-alike warning). */
      nonAscii: count,
      /** How long the server waits before it rejects the request. */
      timeoutMs: s.int({ min: 1, max: 2 ** 31 - 1 }),
    }),
    // closed: one of three words and nothing else (no "auto", no "remember", no "mode")
    closed({ decision: s.enumOf(['approve', 'reject', 'approve_always'] as const) }),
  ),
] as const);

export type MethodName = keyof typeof METHODS;
export type ServerRequestName = keyof typeof SERVER_REQUESTS;
type AnyMethodName = MethodName | ServerRequestName;
type AnyTable = typeof METHODS & typeof SERVER_REQUESTS;
export type MethodParams<N extends AnyMethodName> = Infer<AnyTable[N]['params']>;
export type MethodResult<N extends AnyMethodName> = Infer<AnyTable[N]['result']>;

// ---------- tables for a peer ----------

function specsOf(table: Record<string, MethodDef>): ReadonlyMap<string, MethodSpec> {
  return new Map(Object.values(table).map((d) => [d.name, { params: d.params, result: d.result }]));
}
/** The allow list of the SERVER's peer: the requests a client may make. */
export function serverMethodSpecs(): ReadonlyMap<string, MethodSpec> {
  return specsOf(METHODS as unknown as Record<string, MethodDef>);
}
/** The allow list of the CLIENT's peer: the requests the server may make. */
export function clientMethodSpecs(): ReadonlyMap<string, MethodSpec> {
  return specsOf(SERVER_REQUESTS as unknown as Record<string, MethodDef>);
}

// ---------- the handshake ----------

export const PROTOCOL_VERSION = 1;
/** The major versions this server speaks. A new major version is added here, never replaces silently. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly number[] = Object.freeze([1]);

export type VersionVerdict =
  | { ok: true; version: number }
  | {
      ok: false;
      code: typeof RPC_ERRORS.unsupportedVersion;
      data: { code: 'unsupported_version'; supported: number[] };
    };

/** `initialize`: the version the client asks for is spoken, or the answer is -32002 naming the ones that are. */
export function negotiateVersion(requested: number): VersionVerdict {
  if (SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) return { ok: true, version: requested };
  return {
    ok: false,
    code: RPC_ERRORS.unsupportedVersion,
    data: { code: 'unsupported_version', supported: [...SUPPORTED_PROTOCOL_VERSIONS] },
  };
}

// ---------- the byte limit of a text ----------

/** The number of bytes `text` takes in UTF-8 (a lone surrogate is written as U+FFFD, 3 bytes). */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length) {
      const d = value.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/** `session.send`: not empty and at most MAX_SEND_TEXT_BYTES bytes of UTF-8. The schema alone counts characters. */
export function isSendTextWithinLimit(value: string): boolean {
  return value.length > 0 && utf8ByteLength(value) <= MAX_SEND_TEXT_BYTES;
}
