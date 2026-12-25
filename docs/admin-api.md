# Frapto Relay Admin API

Everything the Relay Desktop app does, you can do with `curl`: read and change the configuration, store keys, create providers and routes, test them, watch health and follow what the Relay does as it happens. This page walks through one complete flow, from an empty configuration to a chat request that falls back from a failing provider to a working one, using nothing but the Admin API. The machine-readable contract is `spec/admin-api.openapi.yaml` (the contract tests keep it and the code in step); this page is the guided tour and the list of things to know.

The Admin API lives under `/admin/v1` on the same loopback address as the OpenAI-compatible endpoints. It needs the Relay token (`Authorization: Bearer <token>`), exactly like `/v1/*`. The token is regenerated at every start and written to `relay.json`; read it with `jq` and never paste it into scripts or share it.

> **Check provider terms.** Make sure using each provider through a local relay, and any multi-key setup, is allowed by that provider's terms of service.

## 0. Start with an almost empty configuration

Save this as your `config.toml` and start `frapto-relay serve`. The flow below runs from the directory that holds `relay.json` (the Relay's run directory; `serve` writes it and removes it on exit). It uses the built-in `fake` provider type, which needs no account and no network, so you can run every command as is.

<!-- e2e:config -->

```toml
version = 1

[server]
listen = "127.0.0.1:0"
```

Set the base URL and the token once, and a few small helpers. The scripts on this page stop at the first failed command, so a wrong status shows up at once.

```bash
BASE=$(jq -r .base_url relay.json)
TOKEN=$(jq -r .token relay.json)
# api: any call with the token. json: the same with a JSON body type.
# code: print only the HTTP status (for the calls that are meant to fail).
api()  { curl -sS --fail-with-body -H "Authorization: Bearer $TOKEN" "$@"; }
json() { api -H 'Content-Type: application/json' "$@"; }
code() { curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$@"; }
# The cheap liveness check needs no token at all (only ?deep=true does).
curl -sS --fail-with-body "$BASE/admin/v1/health" | jq -c '{status, version}'
```

Rules that hold for every call:

- Send `Content-Type: application/json` on bodies (`application/toml` is also accepted by `PUT /config`). `curl -d` alone sends a form content type and gets `415 unsupported_media_type`.
- Errors look like `{"error":{"type":"...","message":"...", "problems":[{"path":"...","message":"..."}]}}`. `type` is stable and meant for programs; `message` is for people. Error messages never repeat what you sent (keys especially).
- Body limits: `/config*` 1 MiB, `/keys` 4 KiB, `/providers` and `/routes` 64 KiB (`413 request_too_large`).
- Status codes: 400 `invalid_request`, 401 `unauthorized`, 403 `insufficient_scope` / `forbidden_origin` / `forbidden_host`, 404 `not_found`, 409 `already_exists` / `in_use` / `config_locked` / `config_has_unknown_keys`, 412 `precondition_failed`, 413, 415, 422 `invalid_config` (with `problems`), 428 `precondition_required`, 429 `busy`, 503 `not_available`, 504 `keychain_timeout`.
- Provider ids and route names written through the API match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. Older names that a hand-written config already uses keep working and only produce warnings.

## 1. Store a key

`POST /admin/v1/keys` takes a `name` and the `value`. The value goes into the OS keychain (or, if there is none, `secrets.toml` with mode 0600 and the response says `"backend":"file"`). It is never returned, logged, stored in the database or sent in an event; the list shows only a mask of the last four characters (`…1234`; values shorter than 12 characters show `****`).

```bash
# A placeholder: use your real provider key. Read it from a prompt or a secret
# store instead of typing it into your shell history.
KEY_VALUE="paste-your-provider-key-1234"
KEY=$(jq -n --arg v "$KEY_VALUE" '{name:"demo", value:$v}' | json -X POST "$BASE/admin/v1/keys" --data @-)
echo "$KEY" | jq -c '{id, ref, masked, backend}'
KEY_ID=$(echo "$KEY" | jq -r .id)
test "$(echo "$KEY" | jq -r .masked)" = "…1234"
```

Providers refer to the key as `keychain:demo`. The `id` (`key_` plus 16 hex digits, derived from the reference) names the key in every later call. Posting the same name again is `409 already_exists`; send `"replace": true` to replace the value (answered with 200 instead of 201, and it clears an `invalid` or cooling state, but not a `disabled` one).

`GET /admin/v1/keys` lists keys with `state`, `disabled`, `available`, the providers that use them and `orphan` (no provider uses it). Keys that providers reference with `env:NAME` or `file:/path` are listed too (so you can test, disable and enable them); only keys stored by the Relay (`keychain:`) can be deleted.

## 2. Create providers

A provider is a type plus keys. Here two fake providers share the key: `bad` always answers 429 and `good` always succeeds, so the fallback is easy to see. Creation answers 201 with a `Location` header, the new provider, and the `etag` of the configuration.

```bash
json -X POST "$BASE/admin/v1/providers" --data '{"id":"bad","type":"fake","keys":["keychain:demo"],"fake":{"script":["429"],"models":["m"]}}' | jq -c '.provider.id'
json -X POST "$BASE/admin/v1/providers" --data '{"id":"good","type":"fake","keys":["keychain:demo"],"fake":{"script":["ok"],"models":["m"]}}' | jq -c '.provider.id'
test "$(code "$BASE/admin/v1/providers/nosuch")" = 404
```

Providers can only name keys by reference (`keychain:`, `env:`, `file:`). A plain key typed into `keys` is a `422` and the error does not repeat it. `GET /providers`, `GET /providers/{id}`, `PUT /providers/{id}` (replace) and `DELETE /providers/{id}` complete the set. Deleting a provider that a route or alias still uses is `409 in_use` with the routes and aliases listed at the top level of the error (`routes`, `aliases`).

Test a provider with `POST /providers/{id}:test`. It resolves every key and makes one cheap call to the provider (a model list, or for providers without one a minimal request). The answer is a class and a status only (`ok`, `auth`, `rate_limited`, `unreachable`, ...), never a provider response body. The probe does not touch the key or breaker state that real requests use, and keys you disabled are skipped.

```bash
json -X POST "$BASE/admin/v1/providers/good:test" | jq -e '.ok' > /dev/null
```

## 3. Create a route

A route is an ordered list of targets (`provider/model`). The Relay tries them in order and moves to the next on a retryable failure.

```bash
json -X POST "$BASE/admin/v1/routes" --data '{"name":"main","targets":[{"model":"bad/m"},{"model":"good/m"}]}' | jq -c '.route.name'
json -X POST "$BASE/admin/v1/routes/main:simulate" --data '{}' | jq -c '[.attempts[].target]'
```

`GET /routes`, `GET /routes/{name}`, `PUT /routes/{name}` (replace; renaming is refused) and `DELETE /routes/{name}` complete the set. Deleting a route that `defaults.*` or an alias still names is `409 in_use` with `error.references.defaults` and `error.references.aliases`. Route writes answer with `warnings` for the whole configuration (for example a chat route with `max_daily_usd`, which is not enforced for chat yet).

Provider and route writes are read-modify-write under the configuration lock. `If-Match` is optional on them (if present it is checked like below); two writers cannot overwrite each other.

## 4. Read and write the configuration

`GET /admin/v1/config` returns the configuration document, an `etag`, and the `valid` / `problems` / `warnings` of the file as it is on disk. The default view is the document **exactly as written** (defaults are not filled in). Key values are never part of it: `keys` only hold references, and a plain key someone typed into the file appears as the marker `(redacted: not a secret reference)`.

`PUT /admin/v1/config` replaces the whole document. **Always send `If-Match` with the ETag you read.** Without it the answer is `428 precondition_required` (so are `*` and weak `W/` tags); with an ETag that is not the file's current one it is `412 precondition_failed`, and nothing is written. That protects a person editing in the app from overwriting a hand edit, and the other way round. Invalid documents are `422 invalid_config` with `problems`, and nothing is written. On success you get the new `etag` (also in the `ETag` header) and `changed`; a PUT that changes nothing writes nothing.

```bash
CFG=$(api "$BASE/admin/v1/config")
ETAG=$(echo "$CFG" | jq -r .etag)
NEW=$(echo "$CFG" | jq -c '.config | .defaults = {"chat":"main"}')
json -X PUT -H "If-Match: $ETAG" --data "$NEW" "$BASE/admin/v1/config" | jq -c '{changed}'
# The tag you read is stale now, and a PUT without If-Match is refused.
test "$(code -X PUT -H 'Content-Type: application/json' -H "If-Match: $ETAG" --data "$NEW" "$BASE/admin/v1/config")" = 412
test "$(code -X PUT -H 'Content-Type: application/json' --data "$NEW" "$BASE/admin/v1/config")" = 428
```

### Comments in `config.toml`

A JSON write re-encodes the file, so **it drops TOML comments and the order of keys** (the previous version is kept as `config.toml.bak`, one generation). Writes that change nothing do not touch the file. If your file has comments you want to keep, write TOML instead: `GET` with `Accept: application/toml` returns the file's exact bytes, and `PUT` with `Content-Type: application/toml` stores the bytes you send as they are (after validating them), comments included. Hand edits keep comments, of course. **The CLI does not:** `frapto-relay provider add` and `route set` re-encode the file like a JSON write (they print a warning and keep the previous file as `config.toml.bak`), so they drop comments too.

```bash
ETAG=$(api "$BASE/admin/v1/config" | jq -r .etag)
{ echo "# edited through the admin API"; api -H 'Accept: application/toml' "$BASE/admin/v1/config"; } \
  | api -X PUT -H 'Content-Type: application/toml' -H "If-Match: $ETAG" --data-binary @- "$BASE/admin/v1/config" | jq -c '{changed}'
api -H 'Accept: application/toml' "$BASE/admin/v1/config" | grep -q '^# edited through the admin API'
```

### Validate and diff (proposals)

`POST /admin/v1/config:validate` and `POST /admin/v1/config:diff` evaluate a proposal against the file as it is now and write nothing. A proposal is either `{"config": {...whole document...}}` or `{"patch": [...RFC 6902 operations...]}` (paths are JSON Pointers into the configuration document; patching a section that is absent creates it). The answer is `valid`, `problems`, `warnings` and the `base_etag` it was computed against. `:diff` also returns the normalized `patch`, human-readable `changes` and the resulting `config`. An invalid proposal is a normal `200` with `valid: false`; only a malformed request is a 400.

```bash
PATCH='{"patch":[{"op":"add","path":"/routes/-","value":{"name":"backup","targets":[{"model":"good/m"}]}}]}'
json -X POST "$BASE/admin/v1/config:validate" --data "$PATCH" | jq -e '.valid' > /dev/null
json -X POST "$BASE/admin/v1/config:diff" --data "$PATCH" | jq -c '.changes'
BAD='{"patch":[{"op":"replace","path":"/defaults/chat","value":"nosuch"}]}'
json -X POST "$BASE/admin/v1/config:validate" --data "$BAD" | jq -e '.valid == false' > /dev/null
```

### Suggested use with an AI assistant

The Desktop app's assistant proposes changes as JSON Patch; the flow is **patch, validate, diff, a person approves, PUT**. The server side is only validate and diff; nothing an assistant sends is ever applied without the PUT a person triggers. What may be shown to an assistant:

- The configuration, **only** through `?view=assistant` (on `GET /config`, `:validate` and `:diff`). That view has every credential-shaped value redacted. The default view is for the app that will PUT the document back, and it can contain a header value or URL credential that someone wrote into the file by hand; never forward it.
- Key `name`s and `state`s from `/keys`. **Never the `masked` value, and never anything from `:test` responses of providers.** Provider responses are not forwarded to an assistant at all.

An assistant that proposes a plain key (`"keys":["sk-..."]`) gets a problem, not an echo: only `keychain:`, `env:` and `file:` references are accepted, and new header literals that look like credentials are refused too.

## 5. Send the test chat and see the fallback

`bad/m` answers 429, so the Relay puts that key into a short cooldown and falls back to `good/m`. The response tells you what happened: `X-Frapto-Request-Id` (the id in the log), `X-Frapto-Target`, `X-Frapto-Fallback-Reason`.

```bash
curl -sS --fail-with-body -D headers.txt -o chat.json -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data '{"model":"main","messages":[{"role":"user","content":"hi"}]}' "$BASE/v1/chat/completions"
RID=$(awk -F': ' 'tolower($1)=="x-frapto-request-id"{print $2}' headers.txt | tr -d '\r')
grep -qi '^x-frapto-fallback-reason: bad:rate_limited' headers.txt
jq -r '.choices[0].message.content' chat.json
api "$BASE/admin/v1/logs/$RID" | jq -c '[.attempts[] | {target, key_name, class}]'
api "$BASE/admin/v1/logs/$RID" | jq -e '.attempts | length == 2' > /dev/null
```

`GET /admin/v1/logs` (with `route`, `since`, `errors`, `limit`), `GET /usage` and `GET /models` (and `POST /models:sync`) read what the Relay recorded; see the contract for their shapes. Admin calls are not themselves recorded.

## 6. Disable and enable a key

A disabled key is never used, not even when every key is cooling and the Relay would otherwise try one anyway, and it stays disabled after a restart. Disabling is per key, across all providers that use it. Here the one key is shared by both providers, so with it disabled the route has nothing to try: the request fails with 503 and the log records a `key_disabled` attempt for each target.

```bash
api -X POST "$BASE/admin/v1/keys/$KEY_ID:disable" | jq -c '{disabled}'
test "$(code -X POST -H 'Content-Type: application/json' --data '{"model":"main","messages":[{"role":"user","content":"hi"}]}' "$BASE/v1/chat/completions")" = 503
api "$BASE/admin/v1/logs?limit=1" | jq -e '[.requests[0].attempts[].class] == ["key_disabled","key_disabled"]' > /dev/null
api -X POST "$BASE/admin/v1/keys/$KEY_ID:enable" | jq -c '{disabled}'
test "$(code -X POST -H 'Content-Type: application/json' --data '{"model":"main","messages":[{"role":"user","content":"hi"}]}' "$BASE/v1/chat/completions")" = 200
```

`POST /keys/{id}:test` checks one key (resolves it and calls each provider that uses it); unlike the bulk provider test it also works on a disabled key (the answer says `"disabled": true`). `:enable` clears `invalid` and cooldown state as well. `DELETE /keys/{id}` removes a stored key (`204`); a key that a provider's `keys` or a header secret still names is `409 in_use` with the provider ids, and one that the Relay did not store (`env:`, `file:`) is `409 not_stored_by_relay`.

```bash
test "$(code -X DELETE "$BASE/admin/v1/keys/$KEY_ID")" = 409
test "$(code -X DELETE "$BASE/admin/v1/providers/good")" = 409
```

## 7. Health

`GET /admin/v1/health` is the cheap liveness check and needs **no token**. `GET /admin/v1/health?deep=true` needs the admin token and adds what the app's status screen shows: per provider a `status` (`ok`, `degraded`, `down`) with each key's `id`, `name`, `state` (`ok`, `cooling`, `invalid`, `disabled`), `failures`, `until` and `last_error_class`; per route and target the breaker state and how many keys are available; the number of unfinished jobs; the number of event subscribers; and the configuration's `etag`, `active_etag` and `in_sync` (whether the running config is the file on disk). The older `targets` and `keys` maps are still there for existing clients.

```bash
api "$BASE/admin/v1/health?deep=true" | jq -c '[.providers[] | {id, status}]'
api "$BASE/admin/v1/health?deep=true" | jq -e '.config.in_sync' > /dev/null
```

## 8. Follow events over WebSocket

`GET /admin/v1/events` upgrades to a WebSocket and sends one JSON text frame per event: `{"seq":N,"type":"...","ts":"...","data":{...}}`. The first frame is `hello`. Types:

| Type                | When                                                      | `data`                                                                       |
| ------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `request.completed` | a request's log row was written                           | the same object as `GET /logs/{id}`                                          |
| `key.state_changed` | a key's state at one provider changed                     | `key_id`, `provider_id`, `name`, `from`, `to`, `until?`, `last_error_class?` |
| `breaker.changed`   | a target's circuit breaker changed                        | `target`, `from`, `to`, `open_until?`                                        |
| `config.reloaded`   | the active configuration was replaced, or a reload failed | `ok`, `source` (`api` or `file`), `etag`, `problems?`                        |
| `job.updated`       | a video job's state or progress changed                   | the same object as `GET /frapto/v1/jobs/{id}`                                |

Add `?types=request.completed,config.reloaded` to receive only some types.

**Authentication.** Browsers cannot set `Authorization` on a WebSocket, so offer two subprotocols: `frapto.v1` and `frapto.token.<token>`. The server selects `frapto.v1` and never echoes the token. Non-browser clients may send the `Authorization` header instead (and should still offer `frapto.v1`). **A token in the URL is refused** (`401`): URLs end up in proxy and server logs. A client must offer `frapto.v1`.

```sh
# websocat (https://github.com/vi/websocat). The token comes from relay.json.
websocat --protocol frapto.v1 --protocol "frapto.token.$(jq -r .token relay.json)" \
  "ws://$(jq -r .base_url relay.json | sed 's|^http://||')/admin/v1/events"
```

```js
// In a page or the Tauri WebView (the Origin must be allowed, see below).
const ws = new WebSocket(`ws://127.0.0.1:4141/admin/v1/events`, [
  'frapto.v1',
  `frapto.token.${token}`,
]);
ws.onmessage = (e) => {
  const ev = JSON.parse(e.data);
  console.log(ev.type, ev.data);
};
```

Behaviour to design for:

- Nothing is replayed. After a reconnect, read the current state over REST (`/keys`, `/health?deep=true`, `/logs`).
- The server pings every 25 s. The client must not send data frames (a data frame closes the connection with 1008). Each client has a bounded buffer; a client that cannot keep up is dropped with close code `1013` (`slow consumer`) so it can never slow the Relay down. Up to 16 clients can connect (`503 too_many_subscribers`).
- Rotating the token (`frapto-relay token rotate`) or shutting down closes every connection (`1008 token rotated` and `1001`). Reconnect with the new token from `relay.json`.
- `key.state_changed` and `breaker.changed` come from a once-per-second comparison of state, not from the request path. They can be up to a second late, and a state that flips and flips back within the second is not reported. A key that two providers use gives **two** events (same `key_id`, different `provider_id`). A key or target that a reload adds starts from `ok` / `closed`, so the state it is found in is announced.
- One configuration write through the API gives exactly one `config.reloaded` (`source: "api"`); the file watcher that notices the new file afterwards does nothing. A hand edit gives one with `source: "file"`; a hand edit that does not validate gives one `ok: false` (with scrubbed `problems`) and the old configuration keeps running.

## 9. Browsers, CORS and Host checks

Requests are accepted only for `Host: 127.0.0.1`, `localhost` and `[::1]` (with the port), which blocks DNS rebinding. A request that carries an `Origin` must come from an allowed origin; the defaults are `tauri://localhost` and `http://tauri.localhost` (the Desktop app). To develop a web UI, add its origin to the configuration (exact `scheme://host[:port]`, no path, no wildcard; origins other than loopback produce a lint warning):

```toml
[server]
allowed_origins = ["http://localhost:1420"]
```

Any other origin is refused with `403 forbidden_origin`, on REST and on the WebSocket handshake. Allowed methods are `GET, POST, PUT, DELETE, OPTIONS`; `If-Match` is an allowed header and `ETag` and `Location` are readable by the page. The preflight needs no token. Responses to requests that carry an `Origin` have `Vary: Origin`.

## 10. Scopes

Every `/admin/v1` route except the cheap, token-free `GET /admin/v1/health` (without `deep`) needs the `admin` scope (`?deep=true` does too). Today the Relay token is the only credential and holds every scope; the scope check is already in place (a principal without `admin` gets `403 insufficient_scope` on all of them), ready for client keys with narrower scopes.

## 11. Where secrets live: `FRAPTO_SECRETS_BACKEND`

By default the Relay uses the OS keychain and falls back to `secrets.toml` (mode 0600, plaintext) when there is none. `FRAPTO_SECRETS_BACKEND=file` makes `frapto-relay serve` use `secrets.toml` only (for tests and headless hosts). It affects `serve` only: keys added with the CLI (`frapto-relay key add`) still go to the OS keychain and are not visible to a relay running with `file`. `GET /keys` shows the backend of every stored key.

## Known limits and things to know

Configuration and writes

- **JSON writes lose TOML comments and key order** (see section 4). Use `application/toml` to keep them; `config.toml.bak` keeps one previous generation only, and it is overwritten by every write.
- `PUT /config` always needs `If-Match`; send it every time. A JSON PUT over a file that cannot be decoded is refused (422); a TOML PUT over an unreadable file is checked against an empty base, so every name and literal in it counts as new. A file with keys the Relay does not know is `409 config_has_unknown_keys` for JSON writes (it would drop them); use TOML.
- Writes that change nothing do not write. Provider and route writes (`applyChange`) rewrite the file through the same JSON path, so they also lose comments.
- Route and provider write responses carry `warnings` for the whole configuration, not only for the object you changed.
- Patching into a section that does not exist yet works (the section is created), but a patch cannot add a plain key: only references are accepted.
- The scrubber that removes secrets from problems and previews recognizes credential-shaped text (known prefixes, bearer tokens, long mixed-case tokens). A secret typed into a free-text field such as `server.listen` could be echoed back in the problem list; do not do that.
- The default `GET /config` view is the exact document, so a header value or `base_url` credential that someone wrote into the file by hand appears in it once. The assistant view redacts them.
- Every write also lints the whole configuration; its warnings are returned with the result.
- Concurrent writers: one waits up to 5 seconds for the configuration lock and gets `409 config_locked` if another writer (the CLI or another call) still holds it.

Keys

- Key `id` is `key_` plus the first 16 hex digits of the SHA-256 of the reference as written. Two spellings of one reference are two keys.
- `file:` references appear by base name only in key and probe responses (`file:token.txt` as `token.txt`); the `id` is the unique identifier.
- Create is `201`, replace is `200`. A `POST /keys` that ends in `504 keychain_timeout` (the keychain did not answer in 15 seconds) may still complete in the background; `GET /keys` tells you.
- `GET /keys` also lists references used only by a header secret and references that have a stale `disabled` flag but no longer exist anywhere, so they can be enabled or cleaned up.
- Disabling a key does not stop a video job that is already running from polling with it; cancel the job if you need it to stop. Bulk provider tests and `doctor` skip disabled keys; the explicit key test does not.
- Disabled state is persisted in `relay.db`. SQLite runs in WAL mode with `synchronous=NORMAL`: a disable is safe against a process crash, but the last write can be lost if the whole machine loses power. Cooldown and `invalid` states live in memory only and are gone after a restart.
- `frapto-relay doctor` opens `relay.db` read-only.
- `GET /keys` reads the keychain twice per stored key (once for the value's presence, once for the backend), which may prompt on macOS each time the keychain is locked.
- A key that was marked `invalid` is retried after any configuration write: every reload clears invalid marks (ResetInvalid), so editing an unrelated route gives a bad key another chance.
- Health state for keys that were removed from the configuration is not pruned from memory; it is bounded by how often you add and remove keys and is gone at restart.
- CLI and API differ in small ways. `frapto-relay key add` applies the same validation as `POST /keys` (name charset, no credential-shaped name, 1-2048 characters, no control characters) and `key list` shows the same last-4 mask (`****` below 12 characters). `key rm` refuses while a provider in the config uses the key (like `409 in_use`; `--force` overrides) and clears the key's disabled flag in `relay.db` if that database exists. The CLI always uses the OS keychain (it ignores `FRAPTO_SECRETS_BACKEND`). `secrets.toml` changes by the CLI and by a running relay are serialized with a lock file (`secrets.toml.lock`), so neither loses the other's write.
- A check-then-act race exists between `in_use` checks and a provider created at the same moment; it is accepted.

Authentication and scopes

- Scope enforcement for `/v1/*` (`chat` / `tools`) is not implemented: the Relay token is the only credential, so every holder has every scope. The `admin` check on `/admin/v1` is in place.
- A holder of the admin token can edit `server.listen`, `server.allowed_hosts` and `server.allowed_origins` through `PUT /config` (they take effect at the next restart; `Lint` warns about non-loopback values, wildcard hosts and non-loopback origins). Treat the token like the keys it protects.
- If a program embeds the Relay and supplies its own `Options.Authenticate` hook, the hook replaces the Relay-token check on every route (admin, tool, `/v1/messages`, deep health) and must compare in constant time.

Health

- Deep health reads `config.toml` for each request. If it cannot be read, `config.in_sync` is `false` and the `etag` is empty. `in_sync` is also briefly `false` between the moment a write reaches the disk and the moment it is applied.
- The legacy `keys` map in the health response is keyed by base name for `file:` references and shows `until` only for cooling keys; the new `providers[].keys[]` is the one to use.
- `jobs.unfinished` is `0` when the database cannot be read.
- Keys and targets can also report the state `disabled` and the attempt class `key_disabled`.

Events

- See section 8: updates are at most one second late, short flickers are missed, a shared key gives two events, nothing is replayed.
- Closing: handler goroutines of the WebSocket connections are not awaited at shutdown; they end promptly once the hub closes.
- A reload of a bad file reports an `etag` that is the hash of the bad file.
- `:enable` may very rarely emit one transient state between the flag and the reset.
- Jobs: `job.updated` events are coalesced per job (the newest state wins, a finished job is never overwritten). A failed job's event carries `error.message` like `GET /frapto/v1/jobs/{id}` does (URLs replaced, at most 200 bytes), never an upstream URL or id.

Not here yet

- Client keys (`frk_`) and `chat` / `tools` scopes, the CLI going through the API while the Relay runs, replay of missed events, more than one backup generation.
