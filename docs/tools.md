# Frapto Relay tool API: search, images and video

Besides chat, Relay routes three kinds of tool requests through the same keys, routes, fallback and health tracking:

| What                                | Endpoint                                                                                                        | CLI                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Web search                          | `POST /frapto/v1/search`                                                                                        | `frapto-relay search`                    |
| Image generation                    | `POST /v1/images/generations` (OpenAI-compatible)                                                               | `frapto-relay image`                     |
| Video cost estimate (bills nothing) | `POST /frapto/v1/videos:estimate`                                                                               | `frapto-relay video --dry-run`           |
| Video generation (async job)        | `POST /frapto/v1/videos`, `GET /frapto/v1/jobs`, `GET /frapto/v1/jobs/{id}`, `POST /frapto/v1/jobs/{id}:cancel` | `frapto-relay video`, `frapto-relay job` |
| Generated files                     | `GET /frapto/v1/files/{id}`                                                                                     | (downloaded by the commands above)       |

Every endpoint needs the Relay token (`Authorization: Bearer <token>`). Nothing is sent anywhere but the provider you route to. Search queries, prompts and keys are never written to the log or the database, and upstream (signed) URLs never appear in a response.

Supported provider types and their default `base_url`:

| Category | Type           | Default base_url                            |
| -------- | -------------- | ------------------------------------------- |
| search   | `tavily`       | `https://api.tavily.com`                    |
| search   | `brave`        | `https://api.search.brave.com`              |
| search   | `serper`       | `https://google.serper.dev`                 |
| image    | `openai-image` | `https://api.openai.com`                    |
| image    | `bfl`          | `https://api.bfl.ai`                        |
| image    | `stability`    | `https://api.stability.ai`                  |
| image    | `imagen`       | `https://generativelanguage.googleapis.com` |
| video    | `luma`         | `https://api.lumalabs.ai`                   |
| video    | `veo`          | `https://generativelanguage.googleapis.com` |

The category follows from the type. A route has a `category` too, and its targets must be providers of that category.

> **Check provider terms.** Make sure using each provider through a local relay, and any multi-key setup, is allowed by that provider's terms of service.

## 1. Configure

Add providers from the command line (the category and `base_url` come from the type), or write them in `config.toml`:

```sh
frapto-relay key add tavily
frapto-relay provider add tavily --key tavily
frapto-relay provider add openai-image --key openai
frapto-relay provider add luma --key luma
```

```toml
version = 1

[[providers]]
id = "tavily"
type = "tavily"
keys = ["keychain:tavily"]

[[providers]]
id = "brave"
type = "brave"
keys = ["keychain:brave"]

[[providers]]
id = "openai-image"
type = "openai-image"
keys = ["keychain:openai"]

[[providers]]
id = "luma"
type = "luma"
keys = ["keychain:luma"]

# Search routes list providers; image and video routes list provider/model.
[[routes]]
name = "web"
category = "search"
targets = [{ provider = "tavily" }, { provider = "brave" }]

[[routes]]
name = "pictures"
category = "image"
targets = [{ model = "openai-image/gpt-image-1", max_daily_usd = 2.0 }]

[[routes]]
name = "clips"
category = "video"
targets = [{ model = "luma/ray-2" }]

[defaults]
search = "web"
image = "pictures"
video = "clips"

[policy]
max_cost_usd_per_job = 1.0   # refuse a request whose estimate is above this (0 = no limit)
daily_budget_usd = 5.0       # search + image + video, per UTC day (0 = no limit)
```

`frapto-relay doctor` checks that every tool provider's key resolves. It does not contact the provider (tool APIs bill per call).

## 2. Try it without API keys

The `fake` provider type can stand in for each category. This config is the one the test suite runs the commands below against, so they work exactly as written.

<!-- e2e:config -->

```toml
version = 1

[server]
listen = "127.0.0.1:0"

[[providers]]
id = "web"
type = "fake"
category = "search"

[[providers]]
id = "art"
type = "fake"
category = "image"

[[providers]]
id = "film"
type = "fake"
category = "video"
[providers.fake]
poll_script = ["succeeded"]

[[routes]]
name = "search"
category = "search"
targets = [{ provider = "web" }]

[[routes]]
name = "images"
category = "image"
targets = [{ model = "art/m" }]

[[routes]]
name = "videos"
category = "video"
targets = [{ model = "film/m" }]

[defaults]
search = "search"
image = "images"
video = "videos"
```

Save it as your `config.toml` and start `frapto-relay serve`. The commands below run from the directory that holds `relay.json` (Relay's run directory; it is written by `serve` and holds `base_url`, the server root without `/v1`, and `token`).

## 3. curl

> Every `bash` block in this section is executed in order, in one shell, by `relay/test/e2e` (`TestE2EDocsCurlFlow`) against the fake config above. Keep them runnable.

Set the base URL and token once. The token is read from `relay.json`; do not paste it into scripts or share it.

```bash
BASE=$(jq -r .base_url relay.json)
TOKEN=$(jq -r .token relay.json)
```

### Search

```bash
curl -fsS "$BASE/frapto/v1/search" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"query": "golang generics", "max_results": 3, "recency_days": 30, "include_content": false}' | tee search.json | jq .
jq -e '.results | length == 3' search.json
```

Request fields: `query` (required, at most 2048 bytes), `max_results` (1-20, default 5), `recency_days` (0-3650, 0 = any), `include_content` (page text where the provider offers it), `route` (a search route or provider ID; default `[defaults].search`). The response has `results[]` (`title`, `url`, `snippet`, `content`, `published_at`) and `frapto` (`target`, `attempts`, `route`, `cost_usd`). Which provider answered is also in the `X-Frapto-Target` header; when a fallback happened, `X-Frapto-Fallback-Reason` names why (for example `tavily:auth`).

### Image: URL

By default the response holds a Relay-local file URL, which you fetch with the same token:

```bash
curl -fsS "$BASE/v1/images/generations" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"prompt": "a red square", "n": 1, "size": "1024x1024"}' | tee image.json | jq .
IMG_URL=$(jq -r '.data[0].url' image.json)
curl -fsS "$BASE$IMG_URL" -H "Authorization: Bearer $TOKEN" -o image.png
file image.png
```

### Image: base64

```bash
curl -fsS "$BASE/v1/images/generations" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"prompt": "a red square", "response_format": "b64_json"}' | jq -r '.data[0].b64_json' | base64 -d > image-b64.png
file image-b64.png
```

Request fields: `prompt` (required, at most 32 KiB), `model` (an image route or `provider/model`; default `[defaults].image`), `n` (1-10), `size` (`WxH`), `quality`, `response_format` (`url` or `b64_json`), `max_cost_usd`. A size or count the provider does not support is rounded to the nearest supported value, and `frapto.adjusted` says what was changed. Every result is also saved under the data directory and served from `/frapto/v1/files/{id}`.

### Video

Video is asynchronous: submit, then poll the job. First ask what a submit would cost. The estimate bills nothing and reserves nothing:

```bash
curl -fsS "$BASE/frapto/v1/videos:estimate" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"prompt": "a paper boat drifting down a stream", "duration_sec": 5}' | jq .
```

Submit (this one is billed by the provider). The reply is `202` with the job ID:

```bash
JOB=$(curl -fsS "$BASE/frapto/v1/videos" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"prompt": "a paper boat drifting down a stream", "duration_sec": 5, "aspect_ratio": "16:9", "max_cost_usd": 1.0}' | jq -r .job_id)
echo "$JOB"
```

Poll the job until it is no longer queued or running (Relay itself polls the provider with backoff: first after 5 s, then 10 s, doubling up to 60 s apart, for at most 30 minutes):

```bash
while STATE=$(curl -fsS "$BASE/frapto/v1/jobs/$JOB" -H "Authorization: Bearer $TOKEN" | tee job.json | jq -r .state); [ "$STATE" = queued ] || [ "$STATE" = running ]; do
  sleep 2
done
jq . job.json
jq -e '.state == "succeeded"' job.json
```

Fetch the finished video, and list recent jobs:

```bash
VIDEO_URL=$(jq -r .result.url job.json)
curl -fsS "$BASE$VIDEO_URL" -H "Authorization: Bearer $TOKEN" -o video.mp4
curl -fsS "$BASE/frapto/v1/jobs?state=succeeded" -H "Authorization: Bearer $TOKEN" | jq '.jobs[] | {id, state, target, est_cost_usd}'
```

A job has `id`, `kind`, `state` (`queued`, `running`, `succeeded`, `failed`, `canceled`), `progress`, `target`, `created_at`, `updated_at`, `result` (`url`, `mime`), `error` (`class`, `message`) and `est_cost_usd`. `GET /frapto/v1/jobs` returns the latest 50 newest first (`?state=a,b` filters, `?limit=N` lowers the count).

Cancel stops Relay from polling a job; the provider is not asked to cancel, and may still bill for it:

```bash
JOB2=$(curl -fsS "$BASE/frapto/v1/videos" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"prompt": "a second clip", "duration_sec": 5}' | jq -r .job_id)
curl -fsS -X POST "$BASE/frapto/v1/jobs/${JOB2}:cancel" -H "Authorization: Bearer $TOKEN" | jq -e '.state == "canceled"'
```

Submit fields: `prompt` (required), `model` or `route` (not both; default `[defaults].video`), `duration_sec` (1-300, default 5), `aspect_ratio` (default `16:9`), `resolution`, `max_cost_usd`.

## 4. The same from the CLI

The commands find the running relay and its token themselves and never print the token.

```sh
frapto-relay search "golang generics"                       # table of results
frapto-relay search -n 10 --recency-days 7 --content "query"
frapto-relay image -o ./pics "a red square"                  # saves ./pics/file_<ID>.png and prints the path
frapto-relay image -n 2 --size 1024x1024 --model pictures "a red square"
frapto-relay video --dry-run "a paper boat"                  # estimate only
frapto-relay video --yes --wait -o ./clips "a paper boat"    # submit, wait, download
frapto-relay job list --state running
frapto-relay job get job_...
frapto-relay job wait job_... -o ./clips
frapto-relay job cancel job_...
frapto-relay usage                                           # token usage, plus search/image/video spend in its own section
```

All of them take `--json`. Saved files are named after the file ID Relay returns (`file_<ULID>` plus an extension from the MIME type), created with mode 0600, never overwrite an existing file or follow a symbolic link, and `-o DIR` is created with mode 0700 when missing (a symlinked DIR is refused). Downloads go to Relay only, with the token, and redirects are not followed. Running `job wait <id> -o DIR` a second time for the same job fails with "already exists" instead of overwriting the first download.

`video` shows the estimate before it submits. On a terminal it then asks `[y/N]`; without a terminal it refuses unless you pass `--yes`, and in that case it sends no billing request at all.

### From the Frapto agent: `generate_image` and `generate_video`

The agent has two tools for these routes. They are **off by default**. Turn them on in your own `cli.toml` (a project file cannot):

```toml
[media]
enabled = true
output_dir = "generated"        # a directory inside the project; one new level is created when missing
image_model = "image"           # sent as `model` of the image request
video_route = "video"
image_max_cost_usd = 1.0        # sent as `max_cost_usd` with EVERY image request
video_max_cost_usd = 5.0        # sent as `max_cost_usd` with every video job
session_max_cost_usd = 10.0     # this session's total (see below)
video_max_wait_ms = 600000      # how long one call waits for a job (at most 30 minutes)
```

- **Every call asks you**, in every approval mode (`full-auto` included). "Always allow" is never offered and an allow rule does not skip the question; a deny rule for `generate_image` / `generate_video` still stops it. With no one to ask (`-p`, `exec`) or when a deny rule matches, nothing is sent: the approval text is built without any request to the relay. It shows the prompt in full (hidden characters shown as escapes; a prompt too long for the screen is marked as cut), the folder, the limit of this call and what the session has spent so far. The cost is "unknown before the call" and the limit is what binds: `max_cost_usd` makes the relay leave out any target it estimates above it (it is not a ceiling the provider guarantees). For a video, the relay's estimate (`videos:estimate`, not billed) is asked for only after you approve, and a call estimated above the limit is refused without submitting.
- **Money.** Relay's only running total is `daily_budget_usd`, which is off by default, so the CLI keeps its own: a call reserves its own limit in the session ledger before anything is sent and is refused when that would pass `session_max_cost_usd`. The ledger counts a call at its limit, not at its real price, and lives in memory for the running `frapto` process: it survives `/new`, `/resume` and `/trust`, and starts again at 0 when `frapto` is started again. A call that fails before the relay made anything is not counted. A call whose answer was lost (timeout, a dropped connection, an answer that cannot be read) or that failed with any 5xx, 408 or 52x stays counted (the relay raises some 5xx only after the provider was called and billed; only `media_not_configured`, `tools_not_configured`, `shutting_down`, `all_targets_failed` and `not_available` are known to come before any work) and is **never sent again**; the same holds for a video job after it was submitted, whatever happens to the wait. A folder that this call had to create is removed again when the request failed or its outcome is unknown (nothing will be saved there); a folder that was already there is never touched. A video whose estimate is above `video_max_cost_usd` is not submitted.
- **Files.** The agent chooses the prompt and a few options, never the folder or the file name. The name is `image-20261227T101500Z-ab12cd34.png` (kind, UTC time, 8 random hex digits); the extension comes from the first bytes of the file (PNG, JPEG, WebP, MP4, WebM: nothing else is kept), a file that is not what was asked for is deleted. The folder must be inside the project (no symbolic link out, not `.git`, `.env*`, `.frapto/` and the like). A file is written to a hidden temp file, then linked to its name: an existing file is never replaced. Limits: 20 MiB for an image, 200 MiB for a video. Downloads go only to the connected Relay (`/frapto/v1/files/<id>`); a URL in an answer is never fetched.
- **What the model sees.** The path and some numbers (`saved: generated/image-….png (image/png, 312 KB)`), never the bytes. Error texts from Relay are cleaned (escape sequences removed, secrets redacted, cut) before they are put in a result, and since they can carry a provider's words the tools count as external: the session is marked as having read external content (as for an MCP tool), also after a resume.
- The relay token is removed from every text the relay sends back by its exact value, with or without the `frl_` prefix, and an error type or an id in an answer that is the token is refused. The limits of these tools (estimates, the in-memory session ledger, the 120 s image request, one slow poll overrunning the wait, no media endpoints in the test relay) are listed in [the CLI's limits](cli.md#limits-of-the-sandbox-mcp-and-generated-media).
- A video job that is aborted gets one `jobs/{id}:cancel`; a wait that runs out leaves the job running at Relay and the result gives its id (use `frapto-relay job get`).

## 5. Cost limits and errors

- `[policy] max_cost_usd_per_job` and the request's `max_cost_usd` (the lower wins) exclude a target whose estimate is above it. `[policy] daily_budget_usd` (all tools together) and a target's `max_daily_usd` exclude targets once today's (UTC) spend plus the estimate would exceed them. A target with no known price is excluded whenever any limit is set. If every target is excluded the answer is `402` with `error.type` `cost_cap_exceeded` or `daily_budget_exceeded`, and nothing was sent to a provider.
- A route target's `max_daily_usd` also binds direct requests. A request with `model = "provider/model"` (or a bare tool provider ID) uses no route, but it takes the smallest positive `max_daily_usd` found on any route target of the same category with the same provider and model, so naming the model directly does not get around a cap. With no matching route target there is no per-target cap (the `[policy]` limits still apply).
- `max_daily_usd` is enforced for search, image and video routes only. On a chat route target it is accepted but has no effect yet (chat requests do not count against it), and `frapto-relay doctor` prints a warning for each chat target that sets it.
- Errors have the form `{"error": {"type": "...", "message": "...", "attempts": [{"target": "...", "class": "..."}]}}`. Common types: `invalid_request` (400), `bad_request` (400: the provider rejected the request itself), `request_too_large` (413: the request body is over 256 KiB), `category_mismatch` (400: the route or provider belongs to another category), `model_not_found` / `not_found` (404), `cost_cap_exceeded` / `daily_budget_exceeded` (402), `all_targets_failed` (503, with `attempts`), `tools_not_configured` / `shutting_down` / `media_not_configured` (503), `not_available` (503: video jobs are not enabled in this relay), `job_store_error` (500: a job could not be stored or read), `media_error` (500: a generated file could not be stored or read), `upstream_error` (502: the provider failed in a way that is not classified; 503 when it answered an image request with no image).
- Jobs and generated files are kept for 7 days, then deleted. A job that is still queued or running is never deleted.
- Relay restarts: a running job resumes polling without re-submitting. A job that was queued but never reached a provider is marked `failed` (`error.class` `interrupted`).

## 6. Known limits

Read these before trusting the numbers or the defaults.

- **The duration may be clamped silently.** Providers only make certain clip lengths, and Relay sends the nearest one: Luma makes 5 s or 9 s clips (so at most 9 s), Veo 4, 6 or 8 s (at most 8 s). A request for 300 s becomes 9 s on Luma, 8 s on Veo. The response does not yet say so (`frapto.adjusted.duration_sec` is not disclosed for video). `videos:estimate` and `frapto-relay video` do show the duration each target will bill, and the cost estimate uses that duration.
- **A `408` or `504` on video submit falls back, and could bill twice.** A video submit moves on to the next target only when it is certain the provider did not accept it: any HTTP error status, or a connection that was never made. A `408` or `504` is such a status, but it can come from a gateway in front of a provider that did start the job, so a clip may then be billed on two providers. A transport failure after the request was sent (a read timeout, a reset connection) is not certain, so it ends the submit with an error instead of falling back, which can also leave a job running at the provider that Relay does not know about. In both cases check the provider's dashboard after a submit that reported a timeout.
- **Veo through a gateway cannot download.** Veo results are fetched only from the provider's own host (`generativelanguage.googleapis.com`), and your key is sent only when `base_url` is on that host too. If you set the Veo `base_url` to a gateway or proxy, jobs can be submitted and polled, but the download is refused and the job ends `failed` (the clip was still billed). Use the default `base_url` for Veo.
- **BFL is host-restricted.** Black Forest Labs polling and result URLs are only followed on `bfl.ai` and its subdomains. If the real result host differs, BFL jobs fail until that is fixed.
- **Cost estimates are rough.** They come from a bundled price list with one number per model (no size, resolution or duration dimension), multiplied by a 1.25 safety margin, so they err high. The list's `as_of` date is 2025-09 and the prices were written from model knowledge, not fetched from the providers: they are unverified. Models without a price (for example Stability `core` and `ultra`) cannot be used when any cost limit is set. `usage` and the `cost_usd` in responses are these estimates, not the provider's invoice.
- **Provider request and response shapes are unverified.** The adapters were written against the providers' documentation and checked against stubs only; no live keys were used. Brave's bad-token status, Luma's moderation errors, Veo's block reasons and the exact BFL result host are examples of things to confirm. Use the [manual acceptance checklist](superpowers/plans/2026-12-19-relay-phase-1c.md#手動受け入れチェックリスト実キーが必要自動テストの対象外) with real keys before relying on a provider.
- **Several billed calls for one image request can be only partly counted.** Some providers cap how many images one call makes, so a larger `n` runs as several calls one after the other: more than 4 images on OpenAI (more than 1 on `dall-e-3`) and on Imagen, and more than 1 on Black Forest Labs and Stability. Each call is billed by the provider. If a later call fails, the calls before it may already be billed, but they are not counted toward usage or the budgets (`daily_budget_usd`, `max_daily_usd`), and the request returns an error without those images.
- **Unpriced requests record a cost of 0.** A search or image request to a model with no price in the bundled list, with no cost limit set, is allowed and recorded with a cost of 0, so it adds nothing to usage or the daily budget even though the provider may bill it. Set a cost limit (`max_cost_usd_per_job`, `daily_budget_usd` or `max_daily_usd`) to refuse such requests instead.
- **A video's cost is counted on the day it was submitted (UTC).** The whole estimated cost is added when the provider accepts the job, not when it finishes, so a job that runs past midnight UTC counts against the day of the submit.
- **Failed job rows can appear for requests that never reached a provider.** A submit that is refused before it reaches any provider (for example by a cost limit) leaves a `failed` job row with no job ID returned to the client. The row shows up in the job list as `failed` and is deleted with other jobs after 7 days.
