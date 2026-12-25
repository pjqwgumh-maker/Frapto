# Frapto Relay Phase 1b（本格化）実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Phase 1a の Relay に、Anthropic / Gemini のネイティブアダプター（ツール呼び出し変換を含む）、エラー分類の全表、サーキットブレーカー、SQLite のログ・利用量、モデル同期とカタログ、`/v1/messages`（Anthropic 互換）、残りの CLI コマンド（`doctor`、`service install` など）、GoReleaser によるリリース設定を加え、v0.1 プレビューとして公開できる状態にする。

**Architecture:** 既存の層構造（config → secrets → adapters → health → router → server → cli）に沿って追加する。新しいパッケージは `adapters/chat/anthropic`、`adapters/chat/gemini`、`health/breaker.go`、`store`（SQLite）、`catalog`、`server/messages.go`（Anthropic 互換の変換層）。ルーターは `Tracker` に加えて `Breaker` と `store.Recorder` を受け取る。

**Tech Stack:** Go 1.24（`go.mod` の go ディレクティブは上げない）、modernc.org/sqlite、既存の chi / cobra / testify / goleak、GoReleaser v2。

**Spec:** `docs/superpowers/specs/2026-12-18-frapto-design.md`（§4.7, §5.1〜§5.8, §5.10 の一部, §5.11, §13 の 1b, §16 D3）

**前段:** `docs/superpowers/plans/2026-12-18-relay-phase-1a.md`（完了）と、その判断・持ち越し事項 `docs/superpowers/plans/2026-12-18-relay-phase-1a-followups.md`

## Global Constraints

- Phase 1a の Global Constraints はすべて引き続き有効（モジュールパス、SPDX ヘッダー、0600、トークン形式、ポート、秘密情報の参照形式、32 MiB、テレメトリーなし、本文ログなし）。
- `go.mod` の `go` ディレクティブを 1.24.x より上げない。依存を追加するときは、これを満たすバージョンを選ぶ。
- 新しいプロバイダー type: `anthropic`、`gemini`。設定の検証で「not supported yet」になるのは、これ以外の未知の type だけにする。
- サーキットブレーカーの既定値（spec §4.5）: `breaker_failures = 5`、`breaker_window = 60s`、`breaker_open = 60s`。単位は「ターゲット（provider + model）」。
- エラー分類の全表（spec §5.6）: 1a の 6 分類に `quota_exhausted` と `content_filter` を加える。`on_content_filter = "fail" | "fallback"`（既定 `fail`）。`quota_exhausted` のキーは翌日 UTC 0 時までクールダウンする。
- SQLite: ドライバーは `modernc.org/sqlite`、WAL、書き込みは単一 goroutine。テーブルと保持期間は spec §4.7 の表どおり（`bodies` は作らない。本文ログは 1b でも実装しない）。DB ファイルは `Dirs.Data/relay.db`。
- レスポンスやログに、キーの値・プロンプト本文・上流 URL を出さない（1a の最終判断を継続）。
- Anthropic の `max_tokens` が無いリクエストには `4096` を補う【計画時の判断】。
- `/v1/messages` は Anthropic Messages API 互換の入口。内部では IR（OpenAI 形式）に変換してルーターを通し、応答を Anthropic 形式に戻す。ストリームは Anthropic の SSE イベント（`message_start`、`content_block_start`、`content_block_delta`、`content_block_stop`、`message_delta`、`message_stop`）で返す。

## Review Focus

1. **ツール呼び出しの往復**: OpenAI 形式の `tools` / `tool_calls` / `role:"tool"` → Anthropic / Gemini → OpenAI 形式に戻したとき、ID・名前・引数 JSON が一致する（Task 2, 3 のゴールデンテスト）。
2. **Gemini の関数呼び出しに ID が無い**: Relay が採番した ID と、後続ターンの `tool` メッセージの `tool_call_id` が正しく対応する（Task 3 `TestGeminiToolCallIDRoundTrip`）。
3. **サーキットが open のターゲットだけのルート**: 全部 open でも、末尾に回したうえで試す（完全には除外しない、spec §5.5）。half-open で成功すれば closed に戻る（Task 4）。
4. **SQLite への書き込みが詰まっても、リクエスト処理は止まらない**: 記録キューが満杯なら記録を捨てて警告し、リクエストは成功させる（Task 5 `TestRecorderDropsWhenFull`）。
5. **`/v1/messages` のストリームで、途中で上流が切れる**: Anthropic 形式の `error` イベントを送って終了し、`message_stop` は送らない（Task 7）。

---

## File Structure

```
relay/internal/
  adapters/chat/
    errclass.go                 # 共通: quota_exhausted / content_filter の判定ヘルパー
    anthropic/anthropic.go convert.go stream.go classify.go
    anthropic/testdata/*.json   # 往復ゴールデン
    gemini/gemini.go convert.go stream.go classify.go schema.go
    gemini/testdata/*.json
  adapters/builtin/builtin.go   # anthropic, gemini を登録
  health/breaker.go             # サーキットブレーカー
  store/store.go recorder.go migrate.go usage.go
  catalog/catalog.go catalog.json sync.go
  router/router.go plan.go      # Breaker と Recorder を使う（変更）
  server/messages.go messages_stream.go
  server/admin.go               # /admin/v1/health?deep, /logs, /usage, /models:sync（読み取り中心）
  cli/route.go models.go logs.go usage.go doctor.go service.go provider.go
.goreleaser.yaml
.github/workflows/release.yml
scripts/install.sh
```

---

### Task 1: エラー分類の全表と設定の拡張

**Files:**

- Create: `relay/internal/adapters/chat/errclass.go`
- Modify: `relay/internal/adapters/chat/adapter.go`, `relay/internal/config/types.go`, `relay/internal/config/load.go`, `relay/internal/adapters/chat/openaicompat/classify.go`, `relay/internal/health/cooldown.go`, `spec/config.schema.json`
- Test: `relay/internal/adapters/chat/errclass_test.go`, 既存の classify / cooldown / config テストに追加

**Interfaces:**

- Produces:
  ```go
  const ClassQuotaExhausted ErrClass = "quota_exhausted"
  const ClassContentFilter  ErrClass = "content_filter"
  func IsQuotaMessage(msg string) bool        // "quota" かつ ("exceeded"|"exhausted"|"insufficient") 、または "billing" / "credit balance"
  func IsContentFilterMessage(msg string) bool // "content_filter" / "safety" / "blocked" / "content policy"
  // config
  type Policy struct { …既存…; BreakerFailures int; BreakerWindow, BreakerOpen Duration; OnContentFilter string }
  ```
- Policy の既定値: `BreakerFailures = 5`、`BreakerWindow = 60s`、`BreakerOpen = 60s`、`OnContentFilter = "fail"`。`OnContentFilter` は `fail` / `fallback` 以外なら検証エラー。
- config の type 検証で `anthropic` と `gemini` を受け付ける。`anthropic` の `base_url` は省略可（既定 `https://api.anthropic.com`）、`gemini` も省略可（既定 `https://generativelanguage.googleapis.com`）。
- openai-compat の分類: 429 で本文が `IsQuotaMessage` → `quota_exhausted`。400 / 403 で本文が `IsContentFilterMessage` → `content_filter`（上の 400 の context_length 判定より後）。
- Tracker: `quota_exhausted` → 次の UTC 0 時まで cooling（`CooldownMax` で頭打ちにしない）。`content_filter` → キーの状態は変えない。

- [ ] **Step 1: 失敗するテストを書く** — `TestIsQuotaMessage`、`TestIsContentFilterMessage`（それぞれ真・偽 3 例ずつ）、`TestClassifyQuotaAndContentFilter`（openai-compat）、`TestQuotaCoolsUntilUTCMidnight`（偽時計 2026-12-19T15:00Z → 終了時刻 2026-12-20T00:00Z）、`TestPolicyBreakerDefaults`、`TestValidateOnContentFilter`、`TestAcceptsAnthropicAndGemini`（base_url なしで通る）。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装し、スキーマを再生成する** — `go run ./internal/config/cmd/genschema > ../spec/config.schema.json`
- [ ] **Step 4: 成功を確認する** — `go test -race ./... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: full error class table, breaker policy, accept anthropic/gemini types`

---

### Task 2: Anthropic ネイティブアダプター

**Files:**

- Create: `relay/internal/adapters/chat/anthropic/{anthropic,convert,stream,classify}.go`, `testdata/*.json`
- Modify: `relay/internal/adapters/builtin/builtin.go`
- Test: `relay/internal/adapters/chat/anthropic/*_test.go`

**Interfaces:**

- Consumes: `ir.ChatRequest`、`ir.ChatResponse`、`ir.ChunkStream`、`chat.Adapter`、`chat.UpstreamError`、`config.Policy`
- Produces:
  ```go
  const ProviderType = "anthropic"
  func New(p config.Policy) *Adapter                       // chat.Adapter を満たす
  func ToAnthropic(req ir.ChatRequest, model string) ([]byte, error)   // OpenAI 形式 → Messages API 本文
  func FromAnthropic(body []byte, clientModel string) ([]byte, *ir.Usage, error) // Messages 応答 → OpenAI chat.completion
  ```
- 送信先: `BaseURL + "/v1/messages"`。ヘッダー `x-api-key: <key>`、`anthropic-version: 2023-06-01`、`content-type: application/json`。
- 変換規則（spec §5.4 の 2）:
  - `role:"system"` のメッセージはすべて連結して top-level `system` にする。
  - 連続する同じロールのメッセージは 1 つにまとめる（content ブロックを連結）。
  - `tool_calls` → assistant の `tool_use` ブロック（`id`, `name`, `input`=引数 JSON をパースしたオブジェクト）。
  - `role:"tool"` → user の `tool_result` ブロック（`tool_use_id`=`tool_call_id`、`content`=文字列）。
  - `image_url`（data URL）→ `{"type":"image","source":{"type":"base64","media_type":…,"data":…}}`。http(s) URL → `{"type":"image","source":{"type":"url","url":…}}`。
  - `tools` → `[{name, description, input_schema}]`。`tool_choice`: `"auto"`→`{"type":"auto"}`、`"required"`→`{"type":"any"}`、`{"type":"function","function":{"name":X}}`→`{"type":"tool","name":X}`、`"none"`→ tools を送らない。
  - `max_tokens` / `max_completion_tokens` → `max_tokens`。無ければ 4096。`temperature`、`top_p`、`stop`（→`stop_sequences`）を引き継ぐ。それ以外の未知フィールドは送らない。
  - 応答: `content` の `text` を連結 → `message.content`。`tool_use` → `tool_calls`（`arguments` は `input` を JSON 文字列化）。`thinking` → `message.reasoning`。`stop_reason`: `end_turn`/`stop_sequence`→`stop`、`max_tokens`→`length`、`tool_use`→`tool_calls`。`usage.input_tokens/output_tokens` → `Usage`。
- ストリーム: Anthropic の SSE を OpenAI の `chat.completion.chunk` に変換する。`content_block_delta` の `text_delta` → `delta.content`、`input_json_delta` → `delta.tool_calls[i].function.arguments`、`content_block_start` の `tool_use` → `delta.tool_calls[i]{id,type,function.name}`、`message_delta.stop_reason` → `finish_reason`。`ping` は無視、`error` イベントは `ChunkStream` のエラーにする。最初のチャンク・TTFT・アイドル・goleak の契約は openai-compat と同じ。
- 分類: 429 → rate_limited（本文 `IsQuotaMessage` なら quota_exhausted）、401/403 → auth、529/500/502/503/504 → server、400 で `prompt is too long` / `context` → context_length、それ以外の 400 → bad_request。

- [ ] **Step 1: 失敗するテストを書く**
  - `TestToAnthropicGolden`: `testdata/` の入力 5 件（テキストのみ、system 複数、ツール定義と tool_calls と tool 結果を含む 3 ターン、画像 data URL、tool_choice 4 種）→ 期待 JSON と一致。
  - `TestFromAnthropicGolden`: 応答 3 件（テキスト、tool_use 2 つ、thinking + text）→ 期待 OpenAI JSON と一致。
  - `TestToolRoundTrip`（Review Focus 1）: OpenAI の tool_calls → ToAnthropic → 擬似応答の tool_use → FromAnthropic で、`id`・`name`・`arguments` が一致。
  - `TestStreamConvertsTextAndToolDeltas`（httptest で Anthropic の SSE を流す）
  - `TestHeadersAndMaxTokensDefault`: `x-api-key`、`anthropic-version`、`max_tokens: 4096` が送られる。`Authorization` は送られない。
  - `TestClassify`（上の規則の表）、`TestStreamErrorEvent`、`TestStreamClientCancelNoLeak`（goleak）
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装し、`builtin.NewRegistry` に登録する** — HTTP クライアント、TTFT、アイドルの扱いは openaicompat と同じ方針。共通化できる部分は `adapters/chat/internal/streamutil` に切り出してよい（そのときは openaicompat も使うように変更し、既存テストが通ること）。
- [ ] **Step 4: 成功を確認する** — `go test -race -count=3 ./internal/adapters/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: anthropic native adapter with tool-call translation`

---

### Task 3: Gemini ネイティブアダプター

**Files:**

- Create: `relay/internal/adapters/chat/gemini/{gemini,convert,stream,classify,schema}.go`, `testdata/*.json`
- Modify: `relay/internal/adapters/builtin/builtin.go`
- Test: `relay/internal/adapters/chat/gemini/*_test.go`

**Interfaces:**

- Produces:
  ```go
  const ProviderType = "gemini"
  func New(p config.Policy) *Adapter
  func ToGemini(req ir.ChatRequest) ([]byte, error)
  func FromGemini(body []byte, clientModel string, ids *ToolIDs) ([]byte, *ir.Usage, error)
  func SanitizeSchema(s json.RawMessage) (json.RawMessage, error)   // Gemini が受け付けない JSON Schema キーワードを除去
  type ToolIDs struct{ /* 採番した ID ⇔ 関数名＋呼び出し順 */ }
  func NewToolIDs() *ToolIDs
  ```
- 送信先: 非ストリーム `BaseURL + "/v1beta/models/<model>:generateContent"`、ストリーム `…:streamGenerateContent?alt=sse`。キーはヘッダー `x-goog-api-key` で送る（URL のクエリには絶対に入れない）。
- 変換規則（spec §5.4 の 3）:
  - system → `systemInstruction`。`assistant` → `role:"model"`、それ以外 → `role:"user"`。
  - `tool_calls` → `functionCall{name, args}`。`role:"tool"` → `functionResponse{name, response:{content:…}}`。名前は、同じ会話内の `tool_call_id` → name の対応から引く。
  - `tools` → `[{functionDeclarations:[{name, description, parameters: SanitizeSchema(...)}]}]`。`SanitizeSchema` は `$schema`、`additionalProperties`、`$ref`、`$defs`、`default`、`examples`、`pattern` 以外の未対応キーワード（`exclusiveMinimum` 等）を再帰的に除去する。除去するキーワードの一覧は `schema.go` の定数にする。
  - `max_tokens` → `generationConfig.maxOutputTokens`、`temperature`、`top_p`→`topP`、`stop`→`stopSequences`、`response_format: json_object` → `responseMimeType: "application/json"`。
  - 応答: `candidates[0].content.parts` の `text` を連結。`thought: true` のパートは `reasoning` に入れる。`functionCall` → `tool_calls`（ID は Relay が `call_` + 連番の 24 文字で採番。後続ターンで同じ ID が来たら、対応表から名前を引く）。`finishReason`: `STOP`→`stop`、`MAX_TOKENS`→`length`、`SAFETY`/`RECITATION`/`PROHIBITED_CONTENT`→`content_filter`。関数呼び出しを含む場合は `tool_calls`。`usageMetadata.promptTokenCount/candidatesTokenCount` → `Usage`。
  - 応答が safety で空なら `UpstreamError{Class: content_filter}` を返す。
- ID の対応（Review Focus 2）: 会話の過去ターンにある `tool_calls[].id` と `function.name` は、リクエスト本文自体から対応を作れる（Relay 側に状態を持たない）。採番した ID は「`call_` + 呼び出し順とモデル応答の短いハッシュ」で決定的に生成する。
- 分類: 429 / `RESOURCE_EXHAUSTED` → rate_limited（本文に `quota` + 日次 / `PerDay` → quota_exhausted）、401/403 / `PERMISSION_DENIED` / `API_KEY_INVALID` → auth、500/503 / `UNAVAILABLE` / `INTERNAL` → server、400 の `exceeds the maximum number of tokens` → context_length、それ以外の 400 → bad_request。

- [ ] **Step 1: 失敗するテストを書く** — `TestToGeminiGolden`（4 件）、`TestFromGeminiGolden`（3 件: テキスト、functionCall 2 つ、thought + text）、`TestSanitizeSchemaRemovesUnsupported`、`TestGeminiToolCallIDRoundTrip`（応答の functionCall に採番 → 次のリクエストの tool メッセージがその ID で正しい名前の functionResponse になる）、`TestKeyInHeaderNotURL`（上流が受け取った URL にキーが含まれない）、`TestSafetyBlockIsContentFilter`、`TestStreamConverts`、`TestClassify`、`TestStreamClientCancelNoLeak`。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装し、`builtin.NewRegistry` に登録する**
- [ ] **Step 4: 成功を確認する** — `go test -race -count=3 ./internal/adapters/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: gemini native adapter with schema sanitizing and tool IDs`

---

### Task 4: サーキットブレーカーとルーターへの組み込み

**Files:**

- Create: `relay/internal/health/breaker.go`
- Modify: `relay/internal/router/router.go`, `relay/internal/router/plan.go`, `relay/internal/cli/serve.go`
- Test: `relay/internal/health/breaker_test.go`, `relay/internal/router/router_test.go`

**Interfaces:**

- Produces:
  ```go
  type BreakerState string   // "closed" | "open" | "half_open"
  type Breaker struct{ /* mutex, per-target sliding window */ }
  func NewBreaker(p config.Policy, now func() time.Time) *Breaker
  func (b *Breaker) Allow(target string) bool          // open なら false。open 期間が過ぎたら half_open にして 1 回だけ true
  func (b *Breaker) State(target string) BreakerState
  func (b *Breaker) Report(target string, class chat.ErrClass)   // "" は成功
  func (b *Breaker) SetPolicy(p config.Policy)
  func (b *Breaker) Snapshot() map[string]BreakerState
  ```
- 失敗として数える分類: `server`、`timeout`。それ以外は数えない（成功も含めて、half_open 中の成功で closed に戻る）。`BreakerWindow` 内に `BreakerFailures` 回で open。
- ルーター: `router.New` に `*health.Breaker` を追加する（引数の末尾に `br *health.Breaker`。nil なら無効）。試行順の組み立てで、`Allow` が false のターゲットは「使えるキーが無いターゲット」と同じく末尾に回す（spec §5.5）。末尾に回したターゲットは `Allow` を無視して試す。結果を `Report` する。
- `content_filter`: `OnContentFilter == "fallback"` なら次のターゲットへ、`fail` なら即エラー（`bad_request` と同じ扱いで、その上流メッセージを返す）。`quota_exhausted` は `rate_limited` と同じく次のキーへ。
- serve: Breaker を作り、設定の再読み込みで `SetPolicy` する。

- [ ] **Step 1: 失敗するテストを書く** — `TestBreakerOpensAfterFailures`、`TestBreakerHalfOpenSingleProbe`（open 期間後に Allow が 1 回だけ true、2 回目は false）、`TestBreakerHalfOpenSuccessCloses`、`TestBreakerHalfOpenFailureReopens`、`TestBreakerWindowSlides`（窓外の失敗は数えない）、`TestRouterSkipsOpenTargetFirst`、`TestRouterTriesOpenTargetsWhenAllOpen`（Review Focus 3）、`TestContentFilterFailDefault`、`TestContentFilterFallback`、`TestQuotaExhaustedNextKey`。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: circuit breaker per target, content_filter and quota handling`

---

### Task 5: SQLite ストアと記録

**Files:**

- Create: `relay/internal/store/{store,migrate,recorder,usage}.go`
- Modify: `relay/internal/router/router.go`（Result に記録用の情報を足す場合のみ）, `relay/internal/server/chat.go`, `relay/internal/cli/serve.go`
- Test: `relay/internal/store/*_test.go`

**Interfaces:**

- Produces:
  ```go
  func Open(path string) (*Store, error)     // WAL、busy_timeout 5000、マイグレーション適用
  func (s *Store) Close() error
  type RequestRecord struct {
      ID string; ReceivedAt time.Time; Client string; Route, Target string
      Status int; Class string; Latency, TTFT time.Duration
      PromptTokens, CompletionTokens int; UsageEstimated bool; CostUSD float64
      Attempts []AttemptRecord
  }
  type AttemptRecord struct{ Seq int; Target, KeyName, Class string; Duration time.Duration }
  type Recorder struct{ /* buffered chan 1024, single writer goroutine */ }
  func NewRecorder(s *Store, log *slog.Logger) *Recorder
  func (r *Recorder) Record(rec RequestRecord)  // ノンブロッキング。満杯なら捨てて slog.Warn（1 分に 1 回まで）
  func (r *Recorder) Close() error              // キューを流し切ってから終了
  func (s *Store) ListRequests(ctx context.Context, f RequestFilter) ([]RequestRecord, error)
  type RequestFilter struct{ Since time.Time; Route string; ErrorsOnly bool; Limit int }
  func (s *Store) UsageDaily(ctx context.Context, since time.Time) ([]UsageRow, error)
  type UsageRow struct{ Day string; Provider, Model string; PromptTokens, CompletionTokens int; CostUSD float64 }
  func (s *Store) Prune(ctx context.Context, keep time.Duration) error   // requests / attempts を 30 日で削除
  ```
- テーブル: spec §4.7 の `requests`、`attempts`、`usage_daily`（`key_state`、`models`、`jobs` は後続タスク / フェーズ。`models` は Task 6 で追加）。マイグレーションは `schema_version` テーブルで番号管理する。
- server: 各リクエストの完了時（ストリームは終了時）に `Recorder.Record` を呼ぶ。`Client` は `User-Agent` の先頭 64 文字。プロンプト本文・キーの値は記録しない。ストリームの usage が上流から来なければ、出力文字数から推定して `UsageEstimated = true`。
- serve: `Dirs.Data/relay.db` を開き、起動時と 24 時間ごとに `Prune(30*24h)`。終了時に Recorder → Store の順に Close。

- [ ] **Step 1: 失敗するテストを書く** — `TestMigrateIdempotent`、`TestRecordAndList`（attempts も読める）、`TestUsageDailyAggregates`、`TestPrune`、`TestRecorderDropsWhenFull`（Review Focus 4: writer を止めた状態で 2000 件 Record してもブロックしない）、`TestRecorderCloseFlushes`、`TestServerRecordsRequest`（server パッケージ側。fake プロバイダーで 1 リクエスト → Store に 1 件、Target と Attempts が一致、本文が含まれない）。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: sqlite store, async recorder, usage aggregation`

---

### Task 6: モデルカタログ、同期、能力フィルター

**Files:**

- Create: `relay/internal/catalog/{catalog.go,catalog.json,sync.go}`
- Modify: `relay/internal/adapters/chat/adapter.go`（`ModelLister` インターフェースの追加）, 各アダプター（`ListModels` の実装）, `relay/internal/router/plan.go`, `relay/internal/store/migrate.go`, `relay/internal/server/models.go`, `relay/internal/cli/serve.go`
- Test: `relay/internal/catalog/*_test.go`, `relay/internal/router/plan_test.go`

**Interfaces:**

- Produces:
  ```go
  type ModelInfo struct {
      ID string; ContextWindow int; InputUSDPerMTok, OutputUSDPerMTok float64
      Tools string   // "yes" | "partial" | "no" | ""（不明）
      Vision bool; JSONSchema bool
  }
  type Catalog struct{ /* provider type → model ID（前方一致可）→ ModelInfo */ }
  func Embedded() *Catalog                                  // catalog.json を embed
  func (c *Catalog) Lookup(providerType, model string) (ModelInfo, bool)
  type ModelLister interface{ ListModels(ctx context.Context, p *config.Provider, key secrets.Secret) ([]string, error) }
  type Syncer struct{}
  func NewSyncer(st *store.Store, reg *chat.Registry, res *secrets.Resolver, cat *Catalog, log *slog.Logger) *Syncer
  func (s *Syncer) SyncAll(ctx context.Context, c *config.Config) error   // 全プロバイダーの /models を取得して store の models テーブルへ
  func (s *Syncer) Models(ctx context.Context) ([]SyncedModel, error)
  type SyncedModel struct{ Provider, Model string; SyncedAt time.Time; Info ModelInfo; Known bool }
  func EstimateTokens(req ir.ChatRequest) int   // 文字数ベースの保守的推定（日本語 1 文字≈1、ASCII 4 文字≈1）+ max_tokens
  func CostUSD(info ModelInfo, in, out int) float64
  ```
- `catalog.json` の初期データ: OpenAI、Anthropic、Gemini、Groq の主要モデル各 3〜5 件（コンテキスト長、価格、tools / vision）。値は各社の公開価格表から取り、ファイル先頭のコメント欄（`"_source"` キー）に取得日を書く。
- 能力フィルター（spec §5.5）: リクエストに `tools` がある → `Tools == "no"` または `"partial"` のターゲットを除外。画像パートがある → `Vision == false` かつ既知のモデルを除外。`EstimateTokens > ContextWindow` を除外。不明なモデルは通す（楽観的）。フィルターで候補が 0 になったら、フィルター前の順序で全部試す。
- コスト: 記録時に `CostUSD` を計算して `RequestRecord.CostUSD` に入れる。
- 同期: serve 起動時と 6 時間ごとに `SyncAll`。openai-compat は `GET /models`、anthropic は `GET /v1/models`、gemini は `GET /v1beta/models`。キーが無い / 失敗したプロバイダーはスキップして警告。
- `/v1/models`: 同期済みモデルも含める（重複除去）。

- [ ] **Step 1: 失敗するテストを書く** — `TestEmbeddedCatalogParses`、`TestLookupPrefix`、`TestEstimateTokens`（日本語 10 文字＋max_tokens 100 → 110、英語 40 文字 → 10）、`TestCostUSD`、`TestSyncAllStoresModels`（httptest の /models）、`TestFilterToolsExcludesNoTools`、`TestFilterVision`、`TestFilterContextWindow`、`TestFilterFallsBackWhenEmpty`、`TestModelsEndpointIncludesSynced`。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: model catalog, sync, capability filter, cost`

---

### Task 7: `/v1/messages`（Anthropic 互換の入口）

**Files:**

- Create: `relay/internal/server/messages.go`, `relay/internal/server/messages_stream.go`
- Modify: `relay/internal/server/server.go`
- Test: `relay/internal/server/messages_test.go`

**Interfaces:**

- Consumes: Task 2 の `anthropic.ToAnthropic` / `FromAnthropic` の逆変換が必要になる。`anthropic` パッケージに次を追加する:
  ```go
  func RequestToIR(body []byte) (ir.ChatRequest, error)          // Messages API 本文 → OpenAI 形式
  func ResponseFromIR(openaiBody []byte, model string) ([]byte, error)  // OpenAI chat.completion → Messages 応答
  type StreamEncoder struct{}   // OpenAI chunk を受け取り、Anthropic の SSE イベント列を書き出す
  func NewStreamEncoder(w io.Writer, flush func(), model string) *StreamEncoder
  func (e *StreamEncoder) Chunk(data []byte) error
  func (e *StreamEncoder) Finish(usage *ir.Usage) error
  func (e *StreamEncoder) Error(kind, msg string) error
  ```
- 認証: 既存の Bearer に加えて、`/v1/messages` だけは `x-api-key: <token>` でも受け付ける（Claude Code などが `ANTHROPIC_API_KEY` をこのヘッダーで送るため）。比較は定数時間。
- `model` の解決はチャットと同じ（ルート名・エイリアス・`provider/model`）。応答の `model` はクライアントが指定した値。
- エラー形式: `{"type":"error","error":{"type":"<invalid_request_error|authentication_error|rate_limit_error|api_error|overloaded_error>","message":…}}`。対応: 401 → authentication_error、404 → not_found_error、400 → invalid_request_error、503（全滅）→ overloaded_error。
- ストリーム途中の失敗（Review Focus 5）: `event: error` + `data: {"type":"error","error":{"type":"api_error","message":"upstream stream interrupted"}}` を送って終了。`message_stop` は送らない。
- `X-Frapto-*` ヘッダーは `/v1/chat/completions` と同じものを付ける。

- [ ] **Step 1: 失敗するテストを書く** — `TestRequestToIRGolden`（system、tool_use、tool_result、画像）、`TestResponseFromIRGolden`、`TestMessagesNonStream`（fake → Anthropic 形式の応答、`content[0].text`、`stop_reason: end_turn`）、`TestMessagesStreamEventOrder`（`message_start` → `content_block_start` → `content_block_delta`×3 → `content_block_stop` → `message_delta` → `message_stop`）、`TestMessagesStreamMidError`、`TestMessagesAcceptsXAPIKey`、`TestMessagesErrorShape`（未知モデル → 404 `not_found_error`）、`TestMessagesFallbackHeaders`。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: anthropic-compatible /v1/messages endpoint`

---

### Task 8: Admin API（読み取り中心）

**Files:**

- Create: `relay/internal/server/admin.go`
- Modify: `relay/internal/server/server.go`, `relay/internal/server/health.go`
- Test: `relay/internal/server/admin_test.go`

**Interfaces:**

- `Options` に `Store *store.Store`、`Breaker *health.Breaker`、`Tracker *health.Tracker`、`Syncer *catalog.Syncer` を追加（nil 可。nil のエンドポイントは 503 `not_available`）。
- エンドポイント（すべて Bearer 必須。`GET /admin/v1/health` の無認証版は 1a のまま）:
  - `GET /admin/v1/health?deep=true`（認証あり）: `{"status","version","targets":{"<target>":"closed|open|half_open"},"keys":{"<provider>/<keyName>":{"state","until"}}}`。キーの値は含めない。
  - `GET /admin/v1/logs?since=&route=&errors=true&limit=`（既定 limit 100、最大 1000）
  - `GET /admin/v1/logs/{id}`
  - `GET /admin/v1/usage?since=7d`
  - `GET /admin/v1/models`、`POST /admin/v1/models:sync`
  - `POST /admin/v1/routes/{name}:simulate`: 現在のヘルス状態を踏まえた試行順（target, key name, 末尾送りの理由）を返す。router に `func (r *Router) Simulate(c *config.Config, model string) ([]PlannedAttempt, error)` を追加する。
- 認証が無い deep health は 401。

- [ ] **Step 1: 失敗するテストを書く** — `TestDeepHealthRequiresAuth`、`TestDeepHealthShowsBreakerAndKeys`（値が含まれないことも確認）、`TestLogsList`、`TestLogsByID`、`TestUsage`、`TestModelsSync`、`TestSimulateOrder`（クールダウン中のキーを持つターゲットが末尾）。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する**
- [ ] **Step 5: コミット** — `relay: read-only admin API (deep health, logs, usage, models, simulate)`

---

### Task 9: 残りの CLI コマンド

**Files:**

- Create: `relay/internal/cli/{route,models,logs,usage,provider,doctor,service,lifecycle}.go`
- Test: `relay/internal/cli/*_test.go`

**Interfaces:**（spec §5.11。すべて `--json` 対応。起動中の Relay がある場合は Admin API、ない場合は設定ファイル・DB を直接読む）

- `provider add <type> [--id ID] [--base-url URL] [--key NAME]` / `provider list` / `provider rm <id>`: Relay が停止中なら `config.lock` を取って `config.toml` を書き換える。起動中なら書き換え後にホットリロードされる（同じくファイルを書く。Relay は唯一の書き手という原則は、1b では「CLI はロックを取って書き、Relay は監視して読む」と解釈する【計画時の判断】）。書き込みは一時ファイル → rename。書いた後に `config.Load` で検証し、失敗したら元に戻す。
- `route list` / `route show <name>` / `route set <name> <model>...`（ターゲットを置き換え。ルートが無ければ作る）/ `route simulate <name>`（Admin API が必要。停止中ならエラー）
- `models sync`（Admin API）/ `models list [--provider P] [--capability tools|vision]`
- `logs [-f] [--route R] [--status error] [--limit N]`（`-f` は 2 秒ごとにポーリング）
- `usage [--since 7d]`
- `start` / `stop` / `restart`: `start` は自分自身を `serve` で子プロセスとして起動し（標準出力・エラーは `Dirs.Data/logs/relay.log` へ）、`relay.json` が現れるまで最大 5 秒待つ。`stop` は `relay.json` の pid に SIGTERM（Windows は `os.Process.Kill`）を送り、消えるまで最大 10 秒待つ。
- `service install` / `service uninstall`: Linux は `~/.config/systemd/user/frapto-relay.service` を書いて `systemctl --user daemon-reload && enable --now`、macOS は `~/Library/LaunchAgents/dev.frapto.relay.plist` を書いて `launchctl load`、Windows は「未対応、`start` を使ってください」と表示して終了コード 1。ユニットファイルの中身は Go のテンプレートで生成し、`--dry-run` でファイルを書かずに内容だけ表示できる。
- `doctor`: 次を順に確認して、✔ / ✖ / ! で表示する。設定ファイルの検証、ディレクトリのパーミッション、キーチェーンの利用可否、Relay の起動状態、ポート 4141 の空き、各プロバイダーのキーの疎通（`ListModels` を 1 回）、時刻のずれ（Relay 起動中なら deep health の応答時刻と比較）。1 つでも ✖ があれば終了コード 1。
- `token rotate`: 新しいトークンを生成して `relay.json` を書き換える（起動中の Relay は SIGHUP で再読み込みするようにする。serve 側にも SIGHUP ハンドラを追加し、`relay.json` のトークンを読み直す）。

- [ ] **Step 1: 失敗するテストを書く** — `TestProviderAddWritesConfig`（検証失敗時に元に戻ることも）、`TestRouteSetCreatesRoute`、`TestRouteSimulateNeedsRelay`、`TestModelsList`、`TestLogsJSON`、`TestUsageJSON`、`TestStartStop`（実バイナリは使わず、`RunServe` を goroutine で動かす経路でよい。`start` のプロセス起動部分は関数を差し替えてテストする）、`TestServiceInstallDryRunLinux` と `TestServiceInstallDryRunDarwin`（テンプレートの出力に実行ファイルのパスと `serve` が含まれる）、`TestDoctorReportsFailures`（壊れた設定 → ✖ と終了コード 1）、`TestTokenRotate`。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する**
- [ ] **Step 5: コミット** — `relay: provider/route/models/logs/usage/start/stop/service/doctor/token commands`

---

### Task 10: リリース設定（GoReleaser）とインストーラー

**Files:**

- Create: `.goreleaser.yaml`, `.github/workflows/release.yml`, `scripts/install.sh`
- Modify: `README.md`, `docs/quickstart.md`
- Test: `scripts/install_test.sh`（シェルの簡易テスト）、`goreleaser check`

**Interfaces:**

- GoReleaser v2: `builds` は `relay/cmd/frapto-relay`、`CGO_ENABLED=0`、linux / darwin / windows × amd64 / arm64、`-ldflags "-s -w -X github.com/pjqwgumh-maker/frapto/relay/internal/version.Version={{.Version}}"`。`archives` は tar.gz（Windows は zip）、`checksum` は `checksums.txt`（SHA256）。`signs` は cosign の keyless 署名（`cosign sign-blob`、GitHub Actions の OIDC を使う）。`brews`（tap リポジトリ `pjqwgumh-maker/homebrew-tap`）と `scoops`（`pjqwgumh-maker/scoop-bucket`）は定義するが、`skip_upload: auto`（タップのリポジトリが無い間は失敗しないように）。`nfpms` で `.deb` / `.rpm`。
- release.yml: `v*` タグの push で起動。`permissions: contents: write, id-token: write`。`goreleaser release --clean`。
- `scripts/install.sh`: OS / アーキテクチャを判定し、GitHub Releases の最新版をダウンロードして、`checksums.txt` で SHA256 を検証してから `~/.local/bin`（または `$FRAPTO_INSTALL_DIR`）に置く。検証に失敗したら何も置かずに終了コード 1。`curl -fsSL` を使う。
- README / quickstart: インストール方法（Homebrew / Scoop / curl スクリプト / `go install`）、署名の検証方法（`cosign verify-blob`）、Claude Code を Relay に向ける方法（`ANTHROPIC_BASE_URL=http://127.0.0.1:4141`、`ANTHROPIC_API_KEY=<relay.json の token>`）。

- [ ] **Step 1: テストを書く** — `scripts/install_test.sh`: ダミーの tar.gz と checksums.txt をローカルに置き、`FRAPTO_RELEASE_BASE=file://…` で install.sh を実行 → 配置される。checksums を壊す → 配置されず終了コード 1。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する** — goreleaser がインストールされていなければ `go run github.com/goreleaser/goreleaser/v2@<go 1.24 対応版> check` で検証する。それもできない場合は YAML の構文検証だけ行い、そのことを報告する。
- [ ] **Step 4: 成功を確認する** — `bash scripts/install_test.sh && goreleaser check`（または代替）、`goreleaser build --snapshot --clean --single-target` が可能なら実行
- [ ] **Step 5: コミット** — `release: goreleaser config, signed checksums, install script`

---

### Task 11: Phase 1a 持ち越し事項の整理と E2E の拡充

**Files:**

- Modify: 持ち越し事項（`docs/superpowers/plans/2026-12-18-relay-phase-1a-followups.md`）で、本計画の対象とした項目に対応するファイル
- Modify: `relay/test/e2e/e2e_test.go`
- Modify: `docs/superpowers/plans/2026-12-18-relay-phase-1a-followups.md`（対応済みに印を付ける）

**対象とする持ち越し事項**（それ以外は残す）:

1. Bearer の大文字小文字を区別しない（RFC 7235）。
2. `allowed_hosts` にポートなしのホスト名を書いた場合も一致させる。
3. ストリームの 429 で本文が遅れた場合も `Retry-After` を保持する。
4. リクエスト全体のデッドライン超過では、キーを失敗として報告しない。
5. キーの解決失敗・アダプター不在も Attempt として記録する（0 件の AllFailedError をなくす）。
6. `config.Validate` のエラー順序を決定的にする（map の反復をやめる）。
7. スキーマの `keys` の説明がカンマで切れている問題。
8. `Provider.Headers` の値にも `keychain:` / `env:` / `file:` の参照を使えるようにし、`Authorization` / `x-api-key` / `x-goog-api-key` を平文で書いたら検証エラーにする。
9. watch テストの「登録前の書き込み」による不安定さを、準備完了の通知で解消する。
10. 非ストリームの `transportError` のメッセージに上流 URL が入る問題（クライアントへは汎用メッセージにする）。

**E2E の追加:**

- `TestE2EAnthropicMessages`: 公式の `github.com/anthropics/anthropic-sdk-go`（go 1.24 対応版）で `/v1/messages` にストリームで送り、fake プロバイダー経由で応答を受け取る。
- `TestE2EAdminDeepHealth`: deep health にキーの値が含まれない。

- [ ] **Step 1: 各項目の失敗するテストを書く**（項目ごとに 1 つ以上）
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `cd relay && gofmt -l . && go vet ./... && golangci-lint run && go test -race ./... && go test -tags e2e ./test/e2e/`
- [ ] **Step 5: コミット** — `relay: resolve phase 1a follow-ups, extend e2e`
