# Frapto app-server protocol (v1)

The contract of `frapto app-server`: newline-delimited JSON-RPC 2.0 over stdio, between a client (Frapto Desktop,
`@frapto/app-server-client`) and the server (`frapto app-server`). This file is the human-readable half; the
machine-readable half is `spec/app-server.schema.json`, generated from the one definition in `packages/app-server-protocol`
(`pnpm gen:appserver`; `pnpm gen:appserver:check` fails in CI when the file is stale, missing or not committed). Types, run-time
checks, the JSON Schema and the tables in this file all come from that definition, and tests fail when this file and the
definition disagree.

> **Status: draft.** Protocol v1 is a draft until Frapto Desktop (Phase 4b) implements it. It may still break: Desktop is the
> first real client, and what it needs that this file does not say is added or changed here first. The compatibility rules at
> the end bind from the day Desktop 4b ships.

## Overview

One process serves up to `MAX_SESSIONS` coding sessions for one client. A session works in one folder (`cwd`) and runs one turn at a time:
`session.send` starts a turn and returns at once; the turn is reported by notifications, from `turn.started` to `turn.completed`.
When the agent wants to do something that needs a person's decision (run a command, write a file in a mode that asks), the server
sends the client a request, `approval.request`, and waits. Nothing is ever approved without an answer from the client.

Everything the client sends is checked strictly. Everything the server sends is described by an open schema: a client ignores
what it does not know.

## Framing

- UTF-8, one JSON value per line, each line ended by `\n` (a `\r\n` is accepted when reading; a byte order mark is refused).
- A line longer than `MAX_LINE_BYTES_IN` (client to server) or `MAX_LINE_BYTES_OUT` (server to client) is skipped up to the next newline
  and answered with a parse error; it is never buffered.
- The server writes U+0085, U+2028 and U+2029 as escapes, so a line reader that splits on them cannot cut a message.
- Standard output carries nothing but these lines. Logs, warnings and crashes go to standard error (redacted).
- Messages are limited in depth (`MAX_JSON_DEPTH`) and a connection ends after `MAX_CONSECUTIVE_PROTOCOL_ERRORS` protocol errors in a row.

## JSON-RPC subset

- `jsonrpc` is `"2.0"`. Batches (a JSON array) are not supported and answered with -32600. Unknown members of the envelope are -32600.
- A request id is a whole number from 0 to 2^53-1, or a string of 1 to `MAX_ID_LENGTH` characters of `A-Za-z0-9_.:-`; `null` is refused. `1` and `"1"`
  are different ids. An id that is already in flight is refused (with a `null` id, so it cannot be taken for the answer to the first request).
- The server's own request ids are `s:<random>:<number>` strings. An answer with an id that was not asked for changes nothing.
- A notification is never answered. A response is never answered either.
- A method name that is not in the tables is -32601, whoever sends it. Params are checked against the schema before the handler runs.
- At most `MAX_INFLIGHT_REQUESTS` requests of the client are in flight; one more is -32007.

## Versioning and `initialize`

The first request of a connection is `initialize`. Any other request before it is -32001 (not initialized). `initialize` names the
protocol version the client speaks (`protocolVersion`, a whole number); a server that does not speak it answers an unsupported major version with -32002
and `data: { "code": "unsupported_version", "supported": [1] }`. The answer to a good `initialize` names the server, its capabilities and its limits.
`initialize` may be sent once; a second one is a protocol error.

`shutdown` ends the server: its answer is `{}`, every later request is -32013, and the process then ends its sessions and exits.

A client that sees a capability it does not know ignores it. v1 has `toolOutputDelta: false` and `attachments: false`: `tool.output.delta` is
reserved (see below) and `session.send` takes text only.

## Methods

### Client requests

Params are closed: a key that is not in the schema is -32602. Results are open.

| Method | Params | Result |
| --- | --- | --- |
| `initialize` | `protocolVersion`, `clientInfo { name, version }` | `protocolVersion`, `serverInfo`, `capabilities`, `limits` |
| `shutdown` | none | `{}` |
| `session.start` | `cwd`, `approvalMode?`, `confirmFullAuto?`, `route?` | `sessionId`, `cwd` (real path), `approvalMode`, `route`, `warnings`, `trust`, `sandbox?`, `mcp?` |
| `session.resume` | `cwd`, `sessionId` (an id or `latest`), `approvalMode?`, `confirmFullAuto?`, `route?` | as `session.start`, and `transcript` |
| `session.list` | `cwd` | `sessions [{ id, createdAt, preview }]` |
| `session.send` | `sessionId`, `text` | `turn` (returned when the turn has started) |
| `session.interrupt` | `sessionId` | `interrupted` (idempotent) |
| `session.undo` | `sessionId`, `force?`, `confirmPaths?`, `restoreOutsidePaths?` | `status`, `restored`, `removed`, `conflicts`, `outside`, `needsConfirmation`, `fullyUndone`, `shellRan`, `truncated`, `turn?` |
| `session.compact` | `sessionId`, `focus?` | `status`, `beforeTokens?`, `afterTokens?` (returned when done) |
| `session.setApproval` | `sessionId`, `mode`, `confirmFullAuto?` | `mode` |
| `session.setRoute` | `sessionId`, `route` | `route` |
| `session.close` | `sessionId` | `{}` |
| `config.get` | `cwd?` | an allow list of settings: `route`, `approvalMode`, `language`, `limits`, `context`, `relay` |
| `trust.get` | `cwd` | `permissions`, `instructions` (state, hash, a short summary or preview) |
| `trust.grant` | `cwd`, `kind`, `sha256` | `granted`, `appliesTo` |

### Server requests

The server asks, the client answers. The answer is closed.

| Method | Params | Result |
| --- | --- | --- |
| `approval.request` | `sessionId`, `approvalId`, `toolCallId`, `turn`, `tool`, `summary`, `reason`, `canRemember`, `hazards`, `nonAscii`, `timeoutMs` | `decision` (`approve`, `reject` or `approve_always`) |

### Sandbox and MCP state (optional, added in v1)

`session.start` and `session.resume` may carry two optional members; a server that does not know them leaves them out and a client that does not know them ignores them.

- `sandbox` says what the shell sandbox of the session IS, as its own self-test found it on this machine, never what the configuration asked for. `state` is `active` only
  after the self-test passed; `unavailable` carries a `reason` (a code word: `unsupported_os`, `tool_missing`, `self_test_failed`, `profile_refused`; a client shows an unknown one as it is); `off` is the
  person's choice. `mode` is what `cli.toml` asked (`off`, `auto`, `required`: `required` with `unavailable` means shell commands are refused). `network: true` says the self-test saw the network cut.
  When `active`, `unixSockets` is `false`: unix sockets at paths outside the hidden directories may stay reachable even with the network cut, so a client must not say "network isolated" without that caveat.
- `mcp` lists the configured MCP servers by `name` and `state` (`starting`, `ready`, `idle` (the process ended and nothing happens until a call needs it), `reconnecting`, `failed`, `disabled`), the number of `tools` the model can use, `dropped`
  (definitions refused when the server was listed) and `blocked` (tools that cannot be called since a reconnect found their definition changed or gone) when not zero, `failure` (a code word) for a failed server, `sandbox` (`active`: the server runs in the
  sandbox; `none`: a sandbox was wanted and was not available, so it runs with the person's full rights and network; `off`: the person turned it off) and `cwd` (`private`: its own directory, or `project`).
  Nothing that launches a server (command, arguments, environment, directories) is a member, and no text that a server supplied is.
  The servers start in the background, so `mcp` in the answer is usually `starting`; the changes arrive as `mcp.status` notifications (the whole list each time, at most `MAX_MCP_SERVERS` servers).
- An MCP tool's `approval.request` has `canRemember: false` (an external tool is always asked) and a `tool` name that starts with `mcp__`; a client shows such a request as coming from an external, untrusted tool.

### What the shapes guarantee

- A session id is `s_` and 16 characters of `a-z2-7` (80 random bits). A client cannot guess another's. `session.resume` also takes `latest`.
- `cwd` is an absolute path (POSIX, a drive letter or a UNC path) without NUL, at most `MAX_CWD_CHARS` characters. The server resolves it
  and reports the real path in `session.start` and `session.resume`.
- Text lengths in the schema count characters. The text of `session.send` is limited in UTF-8 bytes (`MAX_SEND_TEXT_BYTES`), which can only be checked on the bytes:
  the server checks the UTF-8 bytes too and answers -32602 for a text over the limit, whatever its length in characters. A text over the limit is never cut.
- Every list has a maximum and every string has a maximum, so the worst case of any message is known (the tests add them up and
  require it to fit one line). Where a server has more to say than the maximum, it says so (`truncated`, `previewIncomplete`) and never sends a longer one.
- `session.resume` returns the newest `MAX_TRANSCRIPT_ITEMS` items at most, each cut to `MAX_TRANSCRIPT_ITEM_CHARS` characters, as text for people (hidden and control
  characters shown escaped, secrets redacted). A compacted session shows the summary that stands in for its earlier turns as one item of kind `summary`; the text of a summary is data, never an instruction.
- `config.get` and `trust.get` are built field by field by the server. They have no member that can hold a path, a directory, a variable,
  a command line or a key; `relay.host` is a host and port only (no user, no path, no query), and `relay.source` says where the address came
  from (`env` or `file`), never the token. The token is never in any message.

## Notifications

Every notification names its `sessionId` and carries `seq`: it starts at 1 for each session and rises by exactly 1 with every notification
of that session, so a client sees a gap or a repeat. One exception: `mcp.status` takes no number. It was added after the first clients (which drop a name they do not know, and would see a gap), so it repeats the `seq` of the last notification before it (1 when there is none), and a client that knows it neither checks nor advances the count. The server sends them in the order the agent loop produced them. An unknown notification (a name
the client does not know) is not an error: the client ignores it, and keeps the members of a known one that it does not know. That is how v1 grows.

| Name | When | Main members |
| --- | --- | --- |
| `turn.started` | a turn begins | `turn` |
| `relay.meta` | the relay answered a model call | `turn`, `attempts?`, `fallbackReason?`, `requestId?`, `route?`, `target?` |
| `message.delta` | a piece of the answer (pieces of one model call are joined while the client is slow, up to `MAX_DELTA_CHUNK_BYTES`) | `text`, `turn` |
| `message.completed` | the whole answer of one model call | `text`, `turn`, `partial?`, `truncated?` |
| `turn.retrying` | the model call broke and is made once more; drop the text shown since the last `relay.meta` | `reason`, `turn` |
| `tool.proposed` | the model asked for a tool | `summary`, `tool`, `toolCallId`, `turn` |
| `approval.resolved` | a person (or a rule) decided | `decision` (`approve`, `reject`, `approve_always`, `denied`), `toolCallId`, `turn`, `approvalId?` |
| `approval.cancelled` | a pending approval ended without an answer, and counts as rejected | `approvalId`, `reason` |
| `tool.completed` | the tool call is over (also when it was never run) | `isError`, `preview`, `tool`, `toolCallId`, `turn` |
| `compaction.started` | the history is being shortened | `beforeTokens`, `reason`, `turn` |
| `compaction.completed` | it was shortened | `afterTokens`, `beforeTokens`, `generation`, `method`, `reason`, `replacedMessages`, `turn`, `usage` |
| `compaction.failed` | it was not; `fallback` says what the turn does next | `code`, `fallback`, `message`, `reason`, `turn`, `usage?` |
| `turn.error` | the turn failed | `code`, `message`, `turn`, `httpStatus?`, `outcomeUnknown?` |
| `turn.completed` | always the last notification of a turn, exactly once | `deniedCount`, `stopReason`, `toolCalls`, `turn`, `usage`, `compactions?`, `detailCode?` |
| `mcp.status` | an MCP server of the session changed state (they start in the background, and may reconnect); the whole list | `servers` |
| `session.warning` | something a person should know about the session (also: an MCP server that failed to start, or a tool a reconnect blocked, after `session.start` answered) | `text` |
| `session.closed` | the session is gone (closed, shutdown, disconnect, a broken log) | `reason` |

`deniedCount` counts every call the agent loop did not run: a refusal by the permission rules, a rejected approval, a call with invalid arguments or an unknown tool name.
`detailCode` is the machine-readable reason a turn stopped early; a program branches on it and on nothing else (`message` texts are for people and may change).
Enumerated values of a message the server sends are a closed list in v1 (see Compatibility).

### Reserved names

| Name | Status |
| --- | --- |
| `tool.output.delta` | Reserved. Not defined in v1 and never sent: it is future, for when the agent loop streams a tool's output. A client treats it as an unknown notification. |

## Approvals

An approval is a request of the server, so that a person decides with the whole picture in front of them.

```
client                         server                         agent loop
  |   session.send ------------->|                                |
  |<------------- {turn: 1} -----|                                |
  |<-- turn.started (seq 1) -----|                                |
  |<-- tool.proposed (seq 5) ----| <---- tool call -------------- |
  |<== approval.request =========| (waits; at most timeoutMs)     |
  |== {decision: "approve"} ====>|                                |
  |<-- approval.resolved (seq 6) |  -----> the tool runs          |
  |<-- tool.completed (seq 7) ---|                                |
  |<-- turn.completed (seq 8) ---|                                |
```

- The request carries what the terminal screen shows: the tool, the summary line, the paths, the command, the diff, the reason, `hazards` (hidden or
  control characters that were escaped), `nonAscii` and `previewIncomplete`. The texts are the agent loop's own: hidden and control
  characters are shown escaped, secrets are redacted, and the text is capped. A client must not escape them a second time, and it shows them as text (never as markup).
- `previewIncomplete: true` means the shown summary, command or diff is not everything the action will do. Such an action is always asked about, and a client says so on its screen.
- An approval is answered with exactly one of three words. There is no field that approves without asking, no "approve everything" and no default. A response with another member is -32602.
- `approve_always` takes effect only when the request said `canRemember: true`; otherwise it counts as one `approve`. A client that cannot show the whole action
  (its `summary`, `paths`, `command` and `diff`) must not offer "always".
- An approval that is not answered within `timeoutMs` (default `DEFAULT_APPROVAL_TIMEOUT_MS`) is rejected. A pending approval is also rejected, and `approval.cancelled` says why, when the turn is
  interrupted (`session.interrupt`), the session is closed, the server shuts down or the client disconnects. A late, a repeated or a forged answer (an id that is not pending, or belongs to another session) changes nothing.
  Every rejection is recorded in the session log.
- At most `MAX_PENDING_SERVER_REQUESTS` approvals wait at once.
- `session.setApproval` to `full-auto` (and `session.start` / `session.resume` with that mode) needs `confirmFullAuto: true` in the same request. Nothing else turns on `full-auto`.

### Undo

`session.undo` undoes the last turn's file changes, and it acts only on what the request names. What needs a person's agreement is never done on the strength of a flag; the request names the paths:

- A path that is special (`.env`, `.git`, a project file that runs code, a shell start-up file) is listed in `needsConfirmation` with its flags. It is restored only if the request names the paths it was
  shown, in `confirmPaths`; there is no "confirm all". Files outside the workspace are listed in `outside` and restored only if `restoreOutsidePaths` names the paths.
- `force: true` overwrites a file that was changed after the agent wrote it. It never overrides a path rule.
- `shellRan` says that a command ran in the turn: what it did is not undone. `fullyUndone` is true only when nothing is left changed.
- A list longer than `MAX_UNDO_PATHS` is cut and `truncated` is true; a path longer than `MAX_UNDO_PATH_CHARS` cannot be named, so it cannot be confirmed.

## Ordering, `seq` and merging

- `seq` counts the notifications of one session, `mcp.status` excepted (it carries the last number used and counts for nothing). A server may join consecutive `message.delta` of one session into one (up to `MAX_DELTA_CHUNK_BYTES`) when the client reads slowly. It never drops or joins any other notification.
- A client that does not read is cut off when the queue of unsent bytes passes `MAX_QUEUE_BYTES`: the server ends every turn, rejects every pending approval and exits.
- A request's answer and the notifications around it are not ordered against each other, except that `session.send` returns after `turn.started` has been queued.

## Termination

- End of the client's input (standard input closed), `shutdown`, SIGTERM and SIGHUP all end the server the same way: every turn is aborted, every pending approval is rejected, every shell command is killed
  with its process group, every session log is closed so that it can be resumed, and the process exits.
- A write error on standard output (the client went away) ends the server in the same way, without printing anything.
- Exit codes (implementation note, `frapto app-server`): a stop by EOF, `shutdown`, a signal or a closed output exits 0; a failure of standard input or an
  uncaught exception exits 1; a broken connection (too many protocol errors, stuck handlers, an overflowing outbox) exits 5. After SIGKILL of the server
  its shell commands are not stopped. When output is still queued as the server leaves, the last line may be cut: a reader treats an unterminated last line as lost.

## Errors

An error carries a code from this table, a fixed `message` that never contains input, a path or an exception text, and optional typed `data`
whose `code` is a short `snake_case` name (for example `unsupported_version`, `invalid_params` with `issues` naming places in the schema, never values).

| Code | Name | Meaning |
| --- | --- | --- |
| `-32700` | `parse` | the line is not JSON, is too long, or is not UTF-8 |
| `-32600` | `invalidRequest` | not a valid request: wrong envelope, a batch, a bad or duplicate id |
| `-32601` | `methodNotFound` | no such method for this sender; `trust.grant` is also -32601 with `data.code` `disabled` while the person has not switched it on |
| `-32602` | `invalidParams` | the params do not match the schema (an unknown key, a wrong type, a limit) |
| `-32603` | `internal` | the server failed; nothing about why leaves the process |
| `-32001` | `notInitialized` | `initialize` has not been done |
| `-32002` | `unsupportedVersion` | the protocol version is not spoken; `data.supported` lists the ones that are |
| `-32003` | `unknownSession` | no such session (also: a session of another process) |
| `-32004` | `turnInProgress` | the session is running a turn and the request needs it idle |
| `-32005` | `tooManySessions` | `MAX_SESSIONS` sessions are open |
| `-32006` | `sessionClosed` | the session was closed |
| `-32007` | `overloaded` | too many requests are in flight or waiting |
| `-32010` | `relayUnavailable` | the relay is not reachable or not set up |
| `-32011` | `configError` | the configuration is not valid |
| `-32012` | `sessionError` | the session log or the folder cannot be used |
| `-32013` | `shuttingDown` | `shutdown` was requested |
| `-32014` | `staleOffer` | `trust.grant` named a hash that is not what is on disk now |
| `-32015` | `unsupported` | the request asks for something this server does not do (for example attachments); `data.code` `not_implemented` for a method the protocol defines but this server version does not serve yet |

## Limits

One list, in `packages/app-server-protocol/src/limits.ts`; the client and the server import the same values.

| Name | Value | Meaning |
| --- | --- | --- |
| `DEFAULT_APPROVAL_TIMEOUT_MS` | 600_000 | How long an approval may wait for an answer before it is rejected, in milliseconds. |
| `DEFAULT_REQUEST_TIMEOUT_MS` | 30_000 | How long a client waits for the answer to one request, in milliseconds. |
| `MAX_ACTION_COMMAND_CHARS` | 64_000 | The command of an action, in characters. |
| `MAX_ACTION_DIFF_CHARS` | 200_000 | The diff of an action, in characters. |
| `MAX_ACTION_PATHS` | 50 | Paths an action may name; a server that has more shortens the list and sets `previewIncomplete`. |
| `MAX_ACTION_PATH_CHARS` | 1_024 | One path of an action, in characters. |
| `MAX_ACTION_SUMMARY_CHARS` | 2_000 | The text of an action as the approval screen shows it: the summary line, one path, the command, the diff. |
| `MAX_ARRAY_ITEMS` | 2_097_152 | The longest array `validate` accepts, in elements, whatever the schema says. An element takes 2 bytes ("0,") at least. |
| `MAX_CLIENT_NAME_CHARS` | 64 | Client name and version of `initialize`, in characters. |
| `MAX_CLIENT_VERSION_CHARS` | 32 | Client version of `initialize`, in characters. |
| `MAX_COMPACT_FOCUS_CHARS` | 500 | The focus text of `session.compact`, in characters. |
| `MAX_CONSECUTIVE_PROTOCOL_ERRORS` | 50 | Protocol errors in a row after which the connection is ended. |
| `MAX_CWD_CHARS` | 1_024 | The longest absolute path a client names (`cwd`), and a server reports, in characters. |
| `MAX_DELTA_CHUNK_BYTES` | 16_384 | The most bytes of text one coalesced `message.delta` notification carries. |
| `MAX_ERROR_DATA_CHARS` | 8_192 | The most characters of JSON an error's `data` may take; more is cut down to its `code`. |
| `MAX_ID_LENGTH` | 64 | The longest string request id, in characters. |
| `MAX_INFLIGHT_REQUESTS` | 32 | Requests from the client that may be in flight at the same time. |
| `MAX_JSON_DEPTH` | 32 | The deepest nesting of arrays and objects in one message. |
| `MAX_LINE_BYTES_IN` | 1_048_576 | The longest input line the server accepts (client to server), in bytes, without the newline. |
| `MAX_LINE_BYTES_OUT` | 4_194_304 | The longest output line the server writes (server to client), in bytes, without the newline. |
| `MAX_LISTED_SESSIONS` | 50 | Sessions `session.list` returns, and the preview of one, in characters. |
| `MAX_MESSAGE_TEXT_CHARS` | 400_000 | The whole text of one assistant message (`message.completed`); a longer one is cut and marked `truncated`. |
| `MAX_METHOD_NAME_CHARS` | 64 | The longest method name, in characters; a longer one is not a method (and is never looked up). |
| `MAX_PATTERN_INPUT_CHARS` | 1_024 | The longest string a schema with a `pattern` accepts, in characters: a pattern is only ever run on text this short. |
| `MAX_PATTERN_QUANTIFIERS` | 3 | The most quantifiers (`* + ? {n,m}`) a pattern may have; with no quantified group the match costs at most length^this. |
| `MAX_PENDING_SERVER_REQUESTS` | 8 | Requests from the server to the client (approvals) that may be waiting for an answer at the same time. |
| `MAX_PREVIEW_CHARS` | 500 | The result preview of a tool call, and the error / retry texts of a turn, in characters. |
| `MAX_QUEUE_BYTES` | 8_388_608 | The most bytes the outgoing queue may hold before the client is cut off. |
| `MAX_REASON_CHARS` | 2_000 | Why a person is asked, in characters. |
| `MAX_ROUTE_CHARS` | 100 | The longest route name, in characters (the same as `cli.toml`). |
| `MAX_SCHEMA_ISSUES` | 16 | The most issues one `validate` call reports; the walk stops when it has this many. |
| `MAX_SEND_TEXT_BYTES` | 524_288 | The longest `session.send` text, in bytes of the text itself, counted BEFORE JSON escaping. The line limit (MAX_LINE_BYTES_IN) still applies to the encoded message: quotes, backslashes and newlines take 2 bytes and other control characters 6, so a text of escape-heavy characters is refused at framing (line too long) before this limit is reached. A text of ordinary characters up to this size fits the line with room for the envelope. |
| `MAX_SESSIONS` | 8 | Sessions open in one server process. |
| `MAX_SESSION_PREVIEW_CHARS` | 200 | The preview of one listed session, in characters. |
| `MAX_STRING_CHARS` | 4_194_304 | The longest string `validate` accepts when the schema names no `max`, in characters (code points). |
| `MAX_TOOL_NAME_CHARS` | 128 | A tool name, in characters. |
| `MAX_TRANSCRIPT_ITEMS` | 100 | The transcript `session.resume` returns: the newest items, each cut to a length. |
| `MAX_TRANSCRIPT_ITEM_CHARS` | 4_000 | One transcript item, in characters. |
| `MAX_TRUST_TEXT_CHARS` | 2_000 | The text of a trust summary or preview, in characters. |
| `MAX_UNDO_CONFIRM_PATHS` | 50 | Paths one `session.undo` request may name for confirmation (a person agrees to each one); the request must fit a line. |
| `MAX_UNDO_PATHS` | 300 | Paths in the lists of `session.undo` (the journal holds at most 300 files a turn), and one path of them, in characters. |
| `MAX_UNDO_PATH_CHARS` | 400 | One path of a `session.undo` list, in characters. |
| `MAX_VALUE_NODES` | 2_097_152 | The most values (strings, numbers, arrays, objects ...) one `validate` call visits; a shared sub-tree counts every time. |
| `MAX_MCP_SERVERS` | 8 | The MCP servers `session.start` / `session.resume` and `mcp.status` list. |
| `MAX_WARNINGS` | 16 | Warnings `session.start` / `session.resume` return. |
| `MAX_WARNING_CHARS` | 500 | A warning of a session, a fixed sentence, in characters; and how many `session.start` may return. |

## Notes for client developers

These are not new rules; they are what the sections above mean for someone who writes a client.

- **Implement a `Transport`** (the TypeScript client's interface: write a line, read lines, close) for your pipe. The Node transport that starts `frapto app-server` as a child process is `@frapto/app-server-client/node`; a WebView or Tauri shell supplies its own. Nothing but lines of JSON may cross it.
- **An approval handler is required.** The client library has no default that approves; without a handler every `approval.request` is rejected. The server never approves by itself either: no answer, a late answer, an answer from another session, a duplicate, a disconnect and a shutdown are all a rejection. The client library has per-method timeouts: 30 s by default, 60 s for `session.undo`, 180 s for `session.compact` (a compaction may wait for the summariser; the server cuts a handler after 150 s).
- **`session.send` answers first.** Its response means "the turn started"; every notification of the turn (`turn.started` to `turn.completed`) is written after it. Wait for `turn.completed`, not for the response.
- **Warnings are text in the language of the CLI** (`session.start` `warnings`, chosen by the person's `language` setting), not translated or structured. A GUI that must act on a trust state reads `trust`, not the warnings.
- **Start the server with a clean `NODE_OPTIONS`.** A `--require` or `--import` preload runs before the server can guard standard output.
- **SIGKILL of the server can leave its shell commands running** (and stale lock files). The guarantee of Termination covers a graceful stop (EOF, `shutdown`, signals, `--parent-pid`) only. Shell commands run in their own session, so killing the server's process group does not reach them; there is no mitigation in v1.
- **The single-file `bun` binary is UNVERIFIED for `app-server`.** The protocol was exercised against the Node bundle only.

## Security and secret hygiene

- There is no token, key, password, environment variable or configuration path in any message, in either direction. No field of the protocol could carry one:
  the schema has no such member, and a test scans the generated schema for the names of such members. The relay token is read by the server from `relay.json` or the environment and never leaves the process.
- Texts that come from a model or a tool are data. They are sanitised for display and redacted by the server before they are sent, and a client shows them as text, never as markup: this covers `message.delta`, the `summary` and assistant items of the transcript, `warnings` and approval summaries alike.
- A flood from a client is memory-bounded but not CPU-bounded: the server keeps its queues within the limits, but a client can still make it spend CPU answering refusals.
- Known limitation: an interrupted compaction answers with status `failed`; a cancel cannot be told apart from a real failure.
- The server answers every refusal with the fixed text of the code. Nothing a client sent is echoed back in an error.
- Opening a session in a folder never trusts what is in it: project permissions and instructions are used only after `trust.grant` for the hash the person was shown, and only for new sessions.
- A `route` that is, or contains, a secret-shaped string is refused with -32602 `data.code` `bad_route` (the same check a configuration file's route gets), and a `cwd` that is `/` or inside Frapto's own folders with `bad_cwd`; neither is echoed.
- `trust.grant` is OFF by default and answers `-32601` with `data.code` `disabled`. The person turns it on with `[app_server] allow_trust_grant = true` in their own `cli.toml`; a project cannot. The reason: a grant needs nothing but the file's hash, which any local client can compute, so a client that was allowed to grant could trust a hostile project's allow rules (and so remove the approval prompts) without ever showing the person the file. A client that wants the person to decide shows `trust.get` and tells the person to edit their configuration.
- Standard output carries only protocol lines; everything else is standard error.

## Compatibility

- Adding is not a new major version: a method, a notification, an optional member of a result or a notification, a capability flag. A client ignores what it does not know. A server answers an unknown method with -32601 and a request with a member it does not know with -32602,
  so a client sends only what the server's `initialize` result says it can do.
- Removing, renaming, a changed meaning, a new required member in a request, a new value in a list of allowed values that a server sends (a code, a status, a reason) and a smaller limit are a new major version.
- A server that speaks more than one major version says so in `supported`; the client picks one in `initialize`.

## Examples

Each example below is a message as it appears in `params` or `result`; the tests validate every one against its schema.

### Client requests

#### `initialize`

<!-- example: request initialize params -->
```json
{
  "protocolVersion": 1,
  "clientInfo": {
    "name": "frapto-desktop",
    "version": "0.1.0"
  }
}
```

<!-- example: request initialize result -->
```json
{
  "protocolVersion": 1,
  "serverInfo": {
    "name": "frapto",
    "version": "0.0.0"
  },
  "capabilities": {
    "compaction": true,
    "undo": true,
    "approvalModes": [
      "suggest",
      "auto-edit",
      "full-auto"
    ],
    "toolOutputDelta": false,
    "attachments": false
  },
  "limits": {
    "maxLineBytes": 1048576,
    "maxSessions": 8,
    "approvalTimeoutMs": 600000,
    "maxSendTextBytes": 524288
  }
}
```


#### `shutdown`

<!-- example: request shutdown params -->
```json
{}
```

<!-- example: request shutdown result -->
```json
{}
```


#### `session.start`

<!-- example: request session.start params -->
```json
{
  "cwd": "/home/user/project",
  "approvalMode": "suggest",
  "route": "frapto/auto"
}
```

<!-- example: request session.start result -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "cwd": "/home/user/project",
  "approvalMode": "suggest",
  "route": "frapto/auto",
  "warnings": [
    "The folder is not under version control."
  ],
  "trust": {
    "permissions": "none",
    "instructions": "untrusted"
  },
  "sandbox": {
    "state": "active",
    "mode": "auto",
    "kind": "bubblewrap",
    "network": true,
    "unixSockets": false
  },
  "mcp": [
    {
      "name": "files",
      "state": "starting",
      "tools": 0,
      "sandbox": "active",
      "cwd": "private"
    }
  ]
}
```


#### `session.resume`

<!-- example: request session.resume params -->
```json
{
  "cwd": "/home/user/project",
  "sessionId": "latest",
  "approvalMode": "auto-edit"
}
```

<!-- example: request session.resume result -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "cwd": "/home/user/project",
  "approvalMode": "suggest",
  "route": "frapto/auto",
  "warnings": [
    "The folder is not under version control."
  ],
  "trust": {
    "permissions": "none",
    "instructions": "untrusted"
  },
  "transcript": [
    {
      "kind": "user",
      "turn": 1,
      "text": "Add a login page"
    },
    {
      "kind": "assistant",
      "turn": 1,
      "text": "I added src/Login.tsx."
    },
    {
      "kind": "tool",
      "turn": 1,
      "tool": "write_file",
      "isError": false,
      "text": "wrote src/Login.tsx"
    }
  ]
}
```


#### `session.list`

<!-- example: request session.list params -->
```json
{
  "cwd": "/home/user/project"
}
```

<!-- example: request session.list result -->
```json
{
  "sessions": [
    {
      "id": "s_abcdefghijklmnop",
      "createdAt": "2026-12-26T10:00:00.000Z",
      "preview": "Add a login page"
    }
  ]
}
```


#### `session.send`

<!-- example: request session.send params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "text": "Please add a login page."
}
```

<!-- example: request session.send result -->
```json
{
  "turn": 1
}
```


#### `session.interrupt`

<!-- example: request session.interrupt params -->
```json
{
  "sessionId": "s_abcdefghijklmnop"
}
```

<!-- example: request session.interrupt result -->
```json
{
  "interrupted": true
}
```


#### `session.undo`

<!-- example: request session.undo params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "confirmPaths": [
    ".env"
  ],
  "restoreOutsidePaths": []
}
```

<!-- example: request session.undo result -->
```json
{
  "status": "report",
  "turn": 1,
  "restored": [
    "src/Login.tsx"
  ],
  "removed": [],
  "conflicts": [
    {
      "path": "src/App.tsx",
      "reason": "modified_after"
    }
  ],
  "outside": [
    {
      "path": "/home/user/.bashrc",
      "status": "left",
      "copyKept": true
    }
  ],
  "needsConfirmation": [
    {
      "path": ".env",
      "flags": [
        "dotenv"
      ]
    }
  ],
  "shellRan": false,
  "fullyUndone": false,
  "truncated": false
}
```


#### `session.compact`

Compaction may wait for the summariser (up to 120 s by default), so a handler is cut only after 150 s (the server's handler limit) and the TypeScript client waits 180 s for this method (30 s for the others, 60 s for `session.undo`). A client-side timeout does not stop the work on the server.

<!-- example: request session.compact params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "focus": "keep the open TODOs"
}
```

<!-- example: request session.compact result -->
```json
{
  "status": "compacted",
  "beforeTokens": 90000,
  "afterTokens": 12000
}
```


#### `session.setApproval`

<!-- example: request session.setApproval params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "mode": "full-auto",
  "confirmFullAuto": true
}
```

<!-- example: request session.setApproval result -->
```json
{
  "mode": "full-auto"
}
```


#### `session.setRoute`

<!-- example: request session.setRoute params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "route": "frapto/fast"
}
```

<!-- example: request session.setRoute result -->
```json
{
  "route": "frapto/fast"
}
```


#### `session.close`

<!-- example: request session.close params -->
```json
{
  "sessionId": "s_abcdefghijklmnop"
}
```

<!-- example: request session.close result -->
```json
{}
```


#### `config.get`

<!-- example: request config.get params -->
```json
{
  "cwd": "/home/user/project"
}
```

<!-- example: request config.get result -->
```json
{
  "route": "frapto/auto",
  "approvalMode": "suggest",
  "language": "auto",
  "limits": {
    "maxToolCallsPerTurn": 50,
    "sessionTokenBudget": 2000000,
    "turnWallClockMs": 3600000,
    "toolAbortGraceMs": 2000,
    "maxReadBytes": 1048576,
    "readDefaultLines": 2000,
    "readMaxLineChars": 2000,
    "grepMaxMatches": 200,
    "grepMaxFilesScanned": 20000,
    "grepDeadlineMs": 10000,
    "globMaxResults": 1000,
    "maxToolResultChars": 30000,
    "shellDefaultTimeoutMs": 120000,
    "shellMaxTimeoutMs": 600000,
    "shellMaxCaptureBytes": 1048576,
    "streamRetryMax": 1
  },
  "context": {
    "windowTokens": 128000,
    "triggerRatio": 0.8,
    "hardRatio": 0.95,
    "keepRecentTokens": 32000,
    "summaryMaxTokens": 4000,
    "summarizerInputTokens": 64000,
    "summarizerRoute": null,
    "summarizerTimeoutMs": 60000,
    "minGrowthTokens": 12800,
    "maxAutoPerTurn": 3,
    "autoCompact": true
  },
  "relay": {
    "connected": true,
    "source": "file",
    "host": "127.0.0.1:8787"
  }
}
```


#### `trust.get`

<!-- example: request trust.get params -->
```json
{
  "cwd": "/home/user/project"
}
```

<!-- example: request trust.get result -->
```json
{
  "permissions": {
    "state": "untrusted",
    "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "allowRules": 2,
    "summary": "2 allow rules"
  },
  "instructions": {
    "state": "none"
  }
}
```


#### `trust.grant`

<!-- example: request trust.grant params -->
```json
{
  "cwd": "/home/user/project",
  "kind": "permissions",
  "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

<!-- example: request trust.grant result -->
```json
{
  "granted": true,
  "appliesTo": "new_sessions"
}
```


### Server requests

#### `approval.request`

<!-- example: server_request approval.request params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "approvalId": "a:0123456789abcdef:1",
  "toolCallId": "call_1",
  "turn": 1,
  "tool": "run_command",
  "summary": {
    "summary": "Run a command",
    "paths": [],
    "command": "npm install zod",
    "previewIncomplete": false
  },
  "reason": "This command changes the project.",
  "canRemember": true,
  "hazards": 0,
  "nonAscii": 0,
  "timeoutMs": 600000
}
```

<!-- example: server_request approval.request result -->
```json
{
  "decision": "approve"
}
```


### Notifications

#### `turn.started`

<!-- example: notification turn.started params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1
}
```


#### `relay.meta`

<!-- example: notification relay.meta params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "requestId": "req_1",
  "route": "frapto/auto",
  "target": "anthropic/claude",
  "attempts": 1
}
```


#### `message.delta`

<!-- example: notification message.delta params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "text": "Hello"
}
```


#### `message.completed`

<!-- example: notification message.completed params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "text": "Hello world",
  "partial": true
}
```


#### `turn.retrying`

<!-- example: notification turn.retrying params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "reason": "the stream broke"
}
```


#### `tool.proposed`

<!-- example: notification tool.proposed params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "toolCallId": "call_1",
  "tool": "write_file",
  "summary": {
    "summary": "Write src/Login.tsx",
    "paths": [
      "src/Login.tsx"
    ],
    "diff": "+export {}"
  }
}
```


#### `approval.resolved`

<!-- example: notification approval.resolved params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "toolCallId": "call_1",
  "approvalId": "a:0123456789abcdef:1",
  "decision": "approve"
}
```


#### `approval.cancelled`

<!-- example: notification approval.cancelled params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "approvalId": "a:0123456789abcdef:1",
  "reason": "timeout"
}
```


#### `tool.completed`

<!-- example: notification tool.completed params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "toolCallId": "call_1",
  "tool": "write_file",
  "isError": false,
  "preview": "wrote 12 bytes"
}
```


#### `compaction.started`

<!-- example: notification compaction.started params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "reason": "auto",
  "beforeTokens": 100000
}
```


#### `compaction.completed`

<!-- example: notification compaction.completed params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "reason": "auto",
  "method": "summary",
  "beforeTokens": 100000,
  "afterTokens": 20000,
  "replacedMessages": 40,
  "generation": 1,
  "usage": {
    "promptTokens": 50000,
    "completionTokens": 2000
  }
}
```


#### `compaction.failed`

<!-- example: notification compaction.failed params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "reason": "auto",
  "code": "summarizer_failed",
  "message": "The summary could not be made.",
  "fallback": "continued"
}
```


#### `turn.error`

<!-- example: notification turn.error params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "code": "relay_http",
  "message": "The relay refused the request.",
  "httpStatus": 429
}
```


#### `turn.completed`

<!-- example: notification turn.completed params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "turn": 1,
  "stopReason": "complete",
  "usage": {
    "promptTokens": 1200,
    "completionTokens": 300
  },
  "toolCalls": 2,
  "deniedCount": 0
}
```


#### `mcp.status`

<!-- example: notification mcp.status params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "servers": [
    {
      "name": "files",
      "state": "ready",
      "tools": 3,
      "dropped": 0,
      "blocked": 0,
      "sandbox": "active",
      "cwd": "private"
    },
    {
      "name": "web",
      "state": "failed",
      "tools": 0,
      "sandbox": "none",
      "cwd": "project",
      "failure": "crashed"
    }
  ]
}
```


#### `session.warning`

<!-- example: notification session.warning params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "text": "The session log is nearly full."
}
```


#### `session.closed`

<!-- example: notification session.closed params -->
```json
{
  "sessionId": "s_abcdefghijklmnop",
  "seq": 1,
  "reason": "closed"
}
```
