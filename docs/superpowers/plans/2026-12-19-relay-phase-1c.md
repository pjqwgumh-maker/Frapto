# Frapto Relay Phase 1c（ツール API）実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Phase 1b の Relay に、Search（Tavily / Brave / Serper）、画像生成（OpenAI / BFL / Stability / Imagen）、動画ジョブ（Luma / Veo）の各アダプター、カテゴリ別のルーティングとフォールバック、SQLite のジョブ永続化、コスト上限（ジョブ単位・日次）、`/frapto/v1/{search,videos,jobs,files}` と `/v1/images/generations`、対応する CLI コマンドを加え、「CLI から curl で、検索・画像・動画の各フローが完了する」（spec §13 の 1c）状態にする。

**Architecture:** チャットと同じ層構造（config → secrets → adapters → health → router → server → cli）に、カテゴリごとのアダプター IF（`adapters/tool`）を足す。ルーターには、チャット専用の `Do` とは別に、カテゴリ非依存の汎用試行ループ `router.Try` を切り出し、Tracker・Breaker・分類・Attempt 記録をチャットと共有する。動画は `jobs` パッケージのジョブマネージャーが、投入（ルーター経由・フォールバックあり）→ ポーリング（同じターゲット固定・再投入なし）→ ダウンロード → `media` 保存を担い、状態を SQLite の `jobs` テーブルに書く。

**Tech Stack:** Go 1.24（`go.mod` の go ディレクティブは上げない）、既存の chi / cobra / testify / goleak / modernc.org/sqlite / coder/websocket。新しい外部依存は追加しない（各プロバイダーは `net/http` で直接叩く）。

**Spec:** `docs/superpowers/specs/2026-12-18-frapto-design.md`（§4.5, §4.7 の `jobs`, §5.1, §5.2, §5.5, §5.6, §5.9, §5.10 の `job.updated`, §9 の「想定外のコスト」, §13 の 1c）

**前段:** `docs/superpowers/plans/2026-12-19-relay-phase-1b.md`（完了）と `docs/superpowers/plans/2026-12-19-relay-phase-1b-followups.md`

## Global Constraints

- Phase 1a / 1b の Global Constraints はすべて引き続き有効（モジュールパス、SPDX ヘッダー、0600、トークン形式、秘密情報の参照形式、32 MiB、テレメトリーなし、本文ログなし、`go` ディレクティブ 1.24.x）。
- **秘密情報の衛生（1b と同じ）**: レスポンス・ログ・SQLite・エラー本文に、キーの値・プロンプト本文・検索クエリ本文・上流 URL（署名付きダウンロード URL を含む）を出さない。アダプター由来でない（UpstreamError 以外の）エラーは固定文字列にする。上流のエラーメッセージは `chat.TruncateMessage` を通し、さらにキーの値と一致する部分文字列を `***` に置換する（Task 1 の `tool.Scrub`）。
- 新しいプロバイダー type と既定 `base_url`:
  - search: `tavily`（`https://api.tavily.com`）、`brave`（`https://api.search.brave.com`）、`serper`（`https://google.serper.dev`）
  - image: `openai-image`（`https://api.openai.com`）、`bfl`（`https://api.bfl.ai`）、`stability`（`https://api.stability.ai`）、`imagen`（`https://generativelanguage.googleapis.com`）
  - video: `luma`（`https://api.lumalabs.ai`）、`veo`（`https://generativelanguage.googleapis.com`）
  - fake: 既存の `fake` type を `category` で切り替える（`category = "search" | "image" | "video"` のとき、それぞれのフェイクとして振る舞う）。
- type とカテゴリの対応は固定表（Task 1 の `config.CategoryOf`）。`category` を省略したプロバイダーは type から決まる。type と矛盾する `category` は検証エラー（`fake` を除く）。ルートの `category` とターゲットのプロバイダーのカテゴリが異なれば検証エラー。
- 画像の同期待ちの上限は **120 秒**（spec §5.1）。動画のポーリングは指数バックオフ（初回 5s、×2、最大間隔 60s）で、全体の上限は **30 分**（spec §5.9）。超えたら `failed`（`error.class = "timeout"`）。
- **動画のフォールバックはジョブ投入時の失敗に限る**。投入成功後の失敗・タイムアウトでは、別ターゲットにも同じターゲットにも**自動で再投入しない**（spec §5.9）。
- コスト上限:
  - `[policy] max_cost_usd_per_job`（既定 `0` = 無制限）: 推定額がこれを超えるターゲットは候補から除外する。全ターゲットが除外されたら `402`、`error.type = "cost_cap_exceeded"`。リクエストの `max_cost_usd` でさらに下げられる（上げられない）。
  - ターゲットの `max_daily_usd`（spec §4.5 の例どおり、ターゲット単位）と、新設の `[policy] daily_budget_usd`（search / image / video の合計、既定 `0` = 無制限）。当日（UTC）の `usage_daily` 集計 + 推定額が超えるなら除外。全滅なら `402`、`error.type = "daily_budget_exceeded"`。
  - 推定額は同梱カタログの価格（Task 2）から計算する。価格不明のターゲットは、上限が設定されている場合に限り**除外する**（チャットの「能力不明は楽観的」とは逆。コストは安全側に倒す）。
- 生成メディアは `Dirs.Data/media/<id>.<ext>`（ディレクトリ 0700、ファイル 0600）。ID は `file_` + 26 文字の ULID 形式。`/frapto/v1/files/{id}` は Bearer トークン必須で、ID は `^file_[0-9A-HJKMNP-TV-Z]{26}$` 以外を 404 にする（パストラバーサル対策）。
- ジョブ ID は `job_` + ULID。`jobs` の保持期間は 7 日（spec §4.7）。期限切れのジョブ行と、その結果ファイルを一緒に削除する。
- 実キーは無い。すべての受け入れはフェイクアダプターと `httptest` のスタブで検証できること。実キーでの受け入れは末尾の「手動受け入れチェックリスト」に分ける。

## Review Focus

1. **投入は成功したが、ポーリング中に上流が 5xx を返し続ける / ジョブが上流で失敗する**: ジョブは `failed` になり、別ターゲットへ再投入されない（上流への POST 回数が 1 回のまま）。ポーリングの一時的な 5xx はバックオフして続行し、`failed` にはしない（Task 7 `TestPollFailureDoesNotResubmit`、`TestTransientPollErrorKeepsPolling`）。
2. **Relay の再起動時に `running` のジョブが残っている**: 起動時に再開してポーリングを続ける（再投入しない）。上流ジョブ ID が無い `queued` のジョブは、投入済みか不明なので `failed`（`error.class = "interrupted"`）にする（Task 7 `TestResumeRunningJobsOnStart`、`TestQueuedJobWithoutUpstreamIDFailsOnStart`）。
3. **同時に投入された 2 つのジョブで日次予算を超える**: 予算の確認と「予約額」の加算をひとつのロック内で行い、両方が通ってしまわない（Task 4 `TestConcurrentReservationsRespectBudget`）。
4. **ダウンロード URL やエラーにキー・署名付き URL が入る**: `jobs` の行・`GET /jobs/{id}`・ログのどこにも上流 URL とキーの値が出ない（Task 7 `TestJobRecordHasNoUpstreamURL`、Task 1 `TestScrubRemovesKey`）。
5. **画像のサイズ・枚数が未対応値**: 最も近い対応値に丸め、`frapto.adjusted` で開示する。枚数を複数回の呼び出しで満たすプロバイダーでは、推定額も枚数倍で計算する（Task 6 `TestSizeRoundingDisclosed`、`TestCostScalesWithN`）。

---

## File Structure

```
relay/internal/
  adapters/tool/
    tool.go            # Search / Image / Video の IF、共通型、Scrub、HTTP ヘルパー
    registry.go        # type → アダプター（カテゴリ別）
    fake/search.go image.go video.go
    search/tavily/ brave/ serper/      # 各 1 ファイル + _test.go
    image/openai/ bfl/ stability/ imagen/
    video/luma/ veo/
  adapters/builtin/builtin.go          # ツールアダプターも登録（変更）
  config/types.go load.go              # 新 type、CategoryOf、コスト設定（変更）
  catalog/catalog.json catalog.go      # ツールの価格（変更）
  cost/cost.go                         # 推定額・日次予算・予約
  router/try.go                        # カテゴリ非依存の試行ループ（router.go から切り出し）
  router/tools.go                      # Search / Image / SubmitVideo
  media/media.go                       # data/media の保存・読み出し
  jobs/manager.go poll.go              # 動画ジョブ
  store/jobs.go migrate.go             # jobs テーブル（変更）
  server/search.go images.go videos.go jobs.go files.go
  cli/search.go image.go video.go job.go
relay/e2e/tools_test.go                # バイナリを起動して curl 相当の流れを確認
docs/tools.md                          # curl 例（docs サイト用、Task 10）
```

---

### Task 1: 設定の拡張とツールアダプターの共通 IF

**Files:**

- Create: `relay/internal/adapters/tool/tool.go`, `relay/internal/adapters/tool/registry.go`
- Modify: `relay/internal/config/types.go`, `relay/internal/config/load.go`, `spec/config.schema.json`
- Test: `relay/internal/adapters/tool/tool_test.go`, `relay/internal/config/load_test.go`

**Interfaces:**

- Produces:
  ```go
  // config
  func CategoryOf(providerType string) (string, bool) // 上の固定表。fake → ("", true)（category 欄で決まる）
  type Target struct { Model, Provider string; MaxDailyUSD float64 `toml:"max_daily_usd,omitempty"` }
  type Policy struct { …既存…; MaxCostUSDPerJob float64; DailyBudgetUSD float64; ImageWait Duration /*既定 120s*/; VideoPollMax Duration /*既定 30m*/ }

  // adapters/tool
  type SearchRequest struct { Query string; MaxResults int; RecencyDays int; IncludeContent bool }
  type SearchResult struct { Title, URL, Snippet string; Content *string; PublishedAt string }
  type ImageRequest struct { Prompt string; N int; Size string; Quality string }
  type Image struct { Data []byte; MIME string }
  type ImageResponse struct { Images []Image; Adjusted map[string]string } // 丸めた項目: "size": "1024x1024"
  type VideoRequest struct { Prompt string; DurationSec int; AspectRatio string; Resolution string }
  type VideoStatus struct { State string /*queued|running|succeeded|failed*/; Progress float64; DownloadURL string; Err *chat.UpstreamError }
  type SearchAdapter interface { Search(ctx, chat.Target, secrets.Secret, SearchRequest) ([]SearchResult, error) }
  type ImageAdapter  interface { Generate(ctx, chat.Target, secrets.Secret, ImageRequest) (*ImageResponse, error) }
  type VideoAdapter  interface {
      Submit(ctx, chat.Target, secrets.Secret, VideoRequest) (upstreamID string, err error)
      Poll(ctx, chat.Target, secrets.Secret, upstreamID string) (VideoStatus, error)
      Download(ctx, chat.Target, secrets.Secret, st VideoStatus) (io.ReadCloser, string /*mime*/, error)
  }
  type Registry struct{…}; func NewRegistry() *Registry
  func (r *Registry) RegisterSearch(typ string, a SearchAdapter); RegisterImage; RegisterVideo
  func (r *Registry) Search(typ string) (SearchAdapter, bool); Image; Video
  func Scrub(msg string, key secrets.Secret) string               // TruncateMessage + キー値を *** に
  func DoJSON(ctx, c *http.Client, req *http.Request, out any, classify func(*http.Response, []byte) *chat.UpstreamError) error
  ```
- エラーはチャットと同じ `*chat.UpstreamError` と `ErrClass` を使う（Tracker / Breaker をそのまま共有するため）。`DoJSON` は 32 MiB で本文を打ち切り、`Retry-After` を UpstreamError に入れ、上流 URL をエラーに含めない。
- `Download` が返す本文は最大 512 MiB で打ち切る【計画時の判断】。

- [ ] **Step 1: 失敗するテストを書く** — `TestCategoryOfTable`（10 type + fake + 未知）、`TestCategoryMismatchRejected`（`type="tavily", category="image"`）、`TestRouteCategoryMustMatchProviders`、`TestToolTypesDefaultBaseURL`、`TestPolicyToolDefaults`（120s, 30m, 0, 0）、`TestNegativeCostRejected`、`TestScrubRemovesKey`（`"bad key sk-abc123"`, key `sk-abc123` → `"bad key ***"`）、`TestDoJSONErrorHasNoURL`（httptest の URL がエラー文字列に含まれない）、`TestRegistryByCategory`。
- [ ] **Step 2: 失敗を確認する** — `go test ./internal/config/... ./internal/adapters/tool/...` → FAIL
- [ ] **Step 3: 実装し、スキーマを再生成する** — `go run ./internal/config/cmd/genschema > ../spec/config.schema.json`
- [ ] **Step 4: 成功を確認する** — `go test -race ./... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: tool provider types, categories, cost policy and tool adapter interfaces`

---

### Task 2: フェイクアダプター（全カテゴリ）とツール価格カタログ

**Files:**

- Create: `relay/internal/adapters/tool/fake/{search,image,video}.go`
- Modify: `relay/internal/adapters/builtin/builtin.go`（`NewToolRegistry(p config.Policy) *tool.Registry` を追加）, `relay/internal/catalog/catalog.json`, `relay/internal/catalog/catalog.go`, `relay/internal/config/types.go`（`FakeSpec`）
- Test: `relay/internal/adapters/tool/fake/*_test.go`, `relay/internal/catalog/catalog_test.go`

**Interfaces:**

- Consumes: Task 1 の IF。既存の `FakeSpec.Script` の書式と「最後の項目を繰り返す」規則。
- Produces:
  ```go
  // FakeSpec に追加: PollScript []string `toml:"poll_script,omitempty"`  // 動画のポーリング応答
  //   Script（投入・検索・画像）: 既存の "ok" / "429" / "429:<ra>" / "401" / "500" / "400" / "quota" / "content_filter" / "ttft:<d>"
  //   PollScript: "queued" / "running:<0..1>" / "succeeded" / "failed" / "500"（一時エラー）
  func fake.NewSearch() *SearchAdapter; NewImage() *ImageAdapter; NewVideo() *VideoAdapter
  func (a *VideoAdapter) Submits(providerID string) int   // 投入回数（再投入なしの検証用）
  // catalog
  type ToolPrice struct { PerRequest, PerImage, PerVideoSecond float64 }
  func (c *Catalog) ToolPrice(providerType, model string) (ToolPrice, bool)
  ```
- フェイク検索は `query` を含まない固定の 3 件を返す（`title = "fake result 1"` …、`url = "https://example.invalid/1"`）。フェイク画像は 1×1 の PNG（8 色固定）を N 枚。フェイク動画のダウンロードは 16 バイトの `video/mp4` 本文。
- フェイクの価格（カタログに `fake` 用の行を置く）: search `0.001`/回、image `0.01`/枚、video `0.10`/秒。
- 実プロバイダーの初期価格（spec §17 で実装者に任せる事項。調べた時点の公開価格を入れ、`catalog.json` に `"as_of"` を書く）: tavily, brave, serper, openai-image（gpt-image-1）, bfl（flux-pro-1.1 など）, stability（sd3.5-large など）, imagen（imagen-4.0-generate-001）, luma（ray-2）, veo（veo-3.0-generate-001）。

- [ ] **Step 1: 失敗するテストを書く** — `TestFakeSearchScript`（`["429","ok"]` で 1 回目 rate_limited、2 回目 3 件）、`TestFakeImageN`（N=3 → 3 枚、PNG マジック）、`TestFakeVideoPollScript`（`["queued","running:0.5","succeeded"]` の順）、`TestFakeVideoCountsSubmits`、`TestToolPriceLookup`（fake / 未知モデル → false）、`TestCatalogHasToolPricesForEveryToolType`。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装し、`NewToolRegistry` に fake の 3 種を `fake` type で登録する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./internal/adapters/... ./internal/catalog/...`
- [ ] **Step 5: コミット** — `relay: fake search/image/video adapters and tool price catalog`

---

### Task 3: SQLite の `jobs` テーブルと media ストア

**Files:**

- Create: `relay/internal/store/jobs.go`, `relay/internal/media/media.go`
- Modify: `relay/internal/store/migrate.go`, `relay/internal/store/recorder.go`
- Test: `relay/internal/store/jobs_test.go`, `relay/internal/media/media_test.go`

**Interfaces:**

- Produces:
  ```go
  type JobRecord struct {
      ID, Kind /*"video"*/, State, Route, Target, ProviderID, KeyName, UpstreamID string
      Progress float64; EstCostUSD float64; FileID, ErrClass, ErrMessage string
      CreatedAt, UpdatedAt time.Time; FinishedAt *time.Time
  }
  func (s *Store) PutJob(ctx, JobRecord) error                // upsert（同期書き込み。ジョブの状態遷移は捨てない）
  func (s *Store) GetJob(ctx, id string) (JobRecord, bool, error)
  func (s *Store) ListJobs(ctx, states []string, limit int) ([]JobRecord, error)
  func (s *Store) PruneJobs(ctx, keep time.Duration) ([]string /*削除した FileID*/, error)
  func (s *Store) AddToolUsage(ctx, day time.Time, provider, model string, costUSD float64) error
  func (s *Store) SpentToday(ctx, day time.Time, provider, model string /*空なら全ツール*/) (float64, error)
  // media
  type Store struct{…}; func Open(dir string) (*Store, error)   // dir を 0700 で作る
  func (m *Store) Save(r io.Reader, mime string, max int64) (fileID string, err error) // 0600、一時ファイル → rename
  func (m *Store) Open(fileID string) (io.ReadSeekCloser, string /*mime*/, error)      // 不正 ID は ErrNotFound
  func (m *Store) Remove(fileID string) error
  ```
- `jobs` の列は `JobRecord` と同じ。プロンプト本文と上流 URL の列は**作らない**。`usage_daily` にツール分を加算する（`tokens = 0`、`model` は search なら provider 名）。ツールの requests 記録は既存の `RequestRecord`（Recorder 経由、キューが満杯なら捨てる）を使い、ジョブ行だけは同期で書く【計画時の判断: ジョブ状態は課金と直結するので失えない】。
- 拡張子は MIME から: `image/png`→`.png`, `image/jpeg`→`.jpg`, `image/webp`→`.webp`, `video/mp4`→`.mp4`。それ以外は `.bin`。

- [ ] **Step 1: 失敗するテストを書く** — `TestMigrateAddsJobsTable`（既存 1b DB から移行）、`TestPutGetJobRoundTrip`、`TestListJobsByState`、`TestPruneJobsReturnsFileIDs`（8 日前の行が消える、6 日前は残る）、`TestSpentTodayUTC`（UTC 日付境界）、`TestMediaSavePerms`（0600 / 0700。Windows ではスキップ）、`TestMediaRejectsBadID`（`../etc/passwd`, `file_short`）、`TestMediaMaxSize`。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./internal/store/... ./internal/media/...`
- [ ] **Step 5: コミット** — `relay: jobs table, tool usage accounting and media store`

---

### Task 4: コスト推定・日次予算・予約

**Files:**

- Create: `relay/internal/cost/cost.go`
- Test: `relay/internal/cost/cost_test.go`

**Interfaces:**

- Consumes: Task 2 `Catalog.ToolPrice`、Task 3 `Store.SpentToday` / `AddToolUsage`
- Produces:
  ```go
  type Estimate struct { USD float64; Known bool }
  func EstimateSearch(p catalog.ToolPrice) Estimate
  func EstimateImage(p catalog.ToolPrice, n int) Estimate
  func EstimateVideo(p catalog.ToolPrice, durationSec int) Estimate
  type Spend interface { SpentToday(ctx, day time.Time, provider, model string) (float64, error) }
  type Ledger struct{…}
  func NewLedger(s Spend, now func() time.Time) *Ledger
  type Reason string // "" | "cost_cap_exceeded" | "daily_budget_exceeded" | "price_unknown"
  func (l *Ledger) Check(ctx, pol config.Policy, t config.Target, provider, model string, e Estimate, reqCap float64) Reason
  func (l *Ledger) Reserve(ctx, pol config.Policy, t config.Target, provider, model string, e Estimate, reqCap float64) (*Reservation, Reason)
  func (r *Reservation) Commit(actualUSD float64) // usage_daily に加算して予約を解く
  func (r *Reservation) Release()                 // 失敗時。加算せず予約を解く
  ```
- 判定順: (1) 上限が 1 つでもあり `!e.Known` → `price_unknown`。(2) 実効の上限 = `min(pol.MaxCostUSDPerJob, reqCap)`（0 は無制限として扱う）を `e.USD` が超える → `cost_cap_exceeded`。(3) `t.MaxDailyUSD` または `pol.DailyBudgetUSD` に対し、`SpentToday + 予約中 + e.USD` が超える → `daily_budget_exceeded`。
- `Check` と `Reserve` は同じミューテックスの中で集計 + 予約を行う（Review Focus 3）。
- 動画の課金は「投入成功時」に `Commit(est)` する（上流で失敗しても返金されない前提で安全側に計上）【計画時の判断】。検索・画像は成功時に `Commit`、失敗時に `Release`。

- [ ] **Step 1: 失敗するテストを書く** — `TestEstimates`（fake 価格で search 0.001、image n=4 → 0.04、video 5s → 0.50）、`TestCheckPerJobCap`（cap 0.30、video 5s → `cost_cap_exceeded`）、`TestRequestCapOnlyLowers`（policy 1.0 / req 2.0 → 実効 1.0）、`TestPriceUnknownExcludedOnlyWhenCapped`、`TestDailyBudgetPerTargetAndGlobal`、`TestConcurrentReservationsRespectBudget`（予算 1.0、0.6 の予約を 20 goroutine → 成功は 1 件）、`TestReleaseFreesReservation`、`TestBudgetResetsAtUTCMidnight`（偽時計）。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `go test -race -count=3 ./internal/cost/...`
- [ ] **Step 5: コミット** — `relay: tool cost estimation, per-job cap and daily budget ledger`

---

### Task 5: ルーターの汎用試行ループとツールのルーティング

**Files:**

- Create: `relay/internal/router/try.go`, `relay/internal/router/tools.go`
- Modify: `relay/internal/router/router.go`（`Do` の試行部分を `try` に寄せる。挙動は変えない）, `relay/internal/router/resolve.go`
- Test: `relay/internal/router/tools_test.go`、既存の router テストはすべて無変更で通ること

**Interfaces:**

- Consumes: Task 1 `tool.Registry`、Task 4 `cost.Ledger`、既存 `Tracker` / `Breaker` / `buildPlan` / `Attempt` / `AllFailedError`
- Produces:
  ```go
  func ResolveTool(c *config.Config, category, spec string) (Resolution, error)
  //  spec 空 / "frapto/auto" → [defaults].<category>。ルート名・"route:x"・"provider/model"・"provider"（search 用）。
  //  カテゴリが違うルートを指したら ErrCategoryMismatch（server で 400）。
  func (r *Router) SetTools(reg *tool.Registry, l *cost.Ledger)
  type ToolResult[T any] struct { Value T; Route, Target string; Attempts []Attempt; Reservation *cost.Reservation; Key KeyUse }
  type KeyUse struct { ProviderID, KeyName string; Secret secrets.Secret } // 動画のポーリング用（記録には KeyName だけ）
  func (r *Router) Search(ctx, spec string, req tool.SearchRequest) (*ToolResult[[]tool.SearchResult], error)
  func (r *Router) Image(ctx, spec string, req tool.ImageRequest, reqCap float64) (*ToolResult[*tool.ImageResponse], error)
  func (r *Router) SubmitVideo(ctx, spec string, req tool.VideoRequest, reqCap float64) (*ToolResult[string /*upstreamID*/], error)
  type CostRefusedError struct { Reason cost.Reason; Attempts []Attempt } // 全ターゲットがコストで除外された
  ```
- 試行の規則はチャット（spec §5.5, §5.6）と同じ: キーのラウンドロビン、`rate_limited`/`quota_exhausted`/`auth` は次のキー、`server`/`timeout` は次のターゲット、`bad_request` は即エラー、`content_filter` は `on_content_filter` に従う。`context_length` はツールでは `bad_request` と同じ扱い。直接指定（`provider/model`）はフォールバックなし（spec §5.2）。
- コストで除外したターゲットは Attempt（`Class = "cost_cap_exceeded"` などの router-local class）として記録し、Tracker / Breaker には報告しない。
- `SubmitVideo` のフォールバックは `Submit` の失敗に限る。返り値の `KeyUse` を Task 7 がポーリングに使う。

- [ ] **Step 1: 失敗するテストを書く** — `TestResolveToolDefaultsAndCategoryMismatch`、`TestSearchFallsBackOn429`（fake `["429"]` → 次のターゲット、`Attempts` 2 件）、`TestSearchBadRequestDoesNotFallBack`、`TestImageServerErrorNextTarget`、`TestDirectToolTargetNoFallback`、`TestCostExcludedTargetSkipped`（1 番目が cap 超え → 2 番目で成功、Breaker に報告なし）、`TestAllCostExcludedReturnsCostRefused`、`TestSubmitVideoFallsBackOnlyOnSubmit`、`TestToolBreakerSharedWithChatSemantics`（5 回の 500 で open）。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する** — `try` は「plan を順に、キーを選び、`func(ctx, Target, Secret) error` を呼び、分類で次を決める」ジェネリックでない関数にし、型ごとの差は呼び出し側のクロージャで吸収する。
- [ ] **Step 4: 成功を確認する** — `go test -race -count=3 ./internal/router/...`（既存テスト含む）
- [ ] **Step 5: コミット** — `relay: category-agnostic router loop with tool routing and cost exclusion`

---

### Task 6: `/frapto/v1/search`・`/v1/images/generations`・`/frapto/v1/files/{id}`

**Files:**

- Create: `relay/internal/server/search.go`, `relay/internal/server/images.go`, `relay/internal/server/files.go`
- Modify: `relay/internal/server/server.go`（`Options` に `Tools`, `Media *media.Store`, `Jobs` を追加）, `relay/internal/server/record.go`, `relay/cmd/frapto-relay/main.go` / `relay/internal/cli/serve.go`（配線）
- Test: `relay/internal/server/search_test.go`, `images_test.go`, `files_test.go`

**Interfaces:**

- Consumes: Task 5 `Router.Search` / `Router.Image` / `CostRefusedError`、Task 3 `media.Store`
- 検索のリクエスト・レスポンスは spec §5.9 のとおり。`max_results` 既定 5、1〜20 に制限。`query` 空は 400。`include_content=false` のとき `content` は `null`。`frapto` に `{ "target", "attempts", "route", "cost_usd" }`。
- 画像（OpenAI 互換）: 入力 `model`, `prompt`, `n`（既定 1、1〜10）, `size`, `quality`, `response_format`（`url` 既定 / `b64_json`）, 拡張 `max_cost_usd`。応答 `{ "created", "data": [{ "url": "/frapto/v1/files/file_…" } | { "b64_json": … }], "frapto": { "target", "attempts", "adjusted", "cost_usd" } }`。`url` でも `b64_json` でも media に保存する。全体のデッドラインは `Policy.ImageWait`。
- ステータスの対応: コスト除外 → 402（`cost_cap_exceeded` / `daily_budget_exceeded` / `price_unknown`）、全滅 → 503（既存の attempts 一覧形式）、`bad_request` → 400、カテゴリ不一致 → 400。ヘッダー `X-Frapto-Request-Id` / `-Route` / `-Target` / `-Attempts` / `-Fallback-Reason` をチャットと同じく付ける。
- `GET /frapto/v1/files/{id}`: `requireToken` の内側。`Content-Type` は保存時の MIME、`X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store`。`http.ServeContent` で Range に対応。
- 記録: `RequestRecord` の `Route`/`Target`/`CostUSD`/`Attempts` を埋める。クエリ・プロンプトは記録しない。

- [ ] **Step 1: 失敗するテストを書く** — `TestSearchHappyPath`（fake、3 件、ヘッダー）、`TestSearchFallbackHeader`（`X-Frapto-Fallback-Reason: s1:rate_limited`）、`TestSearchValidation`（空 query / max_results 0, 21）、`TestSearchNotLoggedQuery`（記録とログにクエリ文字列が無い）、`TestImagesURLThenFetchFile`、`TestImagesB64JSON`、`TestSizeRoundingDisclosed`（fake は `1024x1024` のみ対応 → `1000x1000` を丸めて `adjusted.size`）、`TestCostScalesWithN`、`TestImagesCostCap402`、`TestImagesTimeoutUsesImageWait`、`TestFilesRequireToken`、`TestFilesBadIDIs404`、`TestFilesNoSniff`。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装し、serve で media と tool registry を配線する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./internal/server/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: search, image generation and media file endpoints`

---

### Task 7: 動画ジョブマネージャーと `/frapto/v1/videos`・`/frapto/v1/jobs/{id}`

**Files:**

- Create: `relay/internal/jobs/manager.go`, `relay/internal/jobs/poll.go`, `relay/internal/server/videos.go`, `relay/internal/server/jobs.go`
- Modify: `relay/internal/server/server.go`, `relay/internal/server/admin.go`（`/events` に `job.updated`）, `relay/internal/cli/serve.go`
- Test: `relay/internal/jobs/manager_test.go`, `relay/internal/server/videos_test.go`

**Interfaces:**

- Consumes: Task 5 `Router.SubmitVideo` / `KeyUse`、Task 3 `PutJob` / `ListJobs` / `PruneJobs`、`media.Store`、Task 4 `Reservation`
- Produces:
  ```go
  type Manager struct{…}
  func NewManager(o Options) *Manager // Options{ Router, Store, Media, Tools *tool.Registry, Secrets *secrets.Resolver, Policy func() config.Policy, Now func() time.Time, Sleep func(ctx, time.Duration) error, Log, OnUpdate func(store.JobRecord) }
  func (m *Manager) Start(ctx context.Context) error  // 起動時の再開（Review Focus 2）+ 1 時間ごとの PruneJobs(7d)
  func (m *Manager) Submit(ctx, spec string, req tool.VideoRequest, reqCap float64) (store.JobRecord, error)
  func (m *Manager) Get(ctx, id string) (store.JobRecord, bool, error)
  func (m *Manager) Cancel(ctx, id string) (store.JobRecord, error) // Relay 側のポーリングを止めて canceled。上流のキャンセル API は呼ばない
  func (m *Manager) Close() error                    // 全ポーラーを止める（goleak）
  ```
- 流れ: `Submit` は行を `queued` で書く → `Router.SubmitVideo`（失敗ならジョブは `failed`、HTTP はルーターの結果に応じて 402 / 503 / 400 を返し、ジョブ ID は返さない）→ 成功で `UpstreamID` / `Target` / `KeyName` を書き、`Reservation.Commit(est)`、202 を返す → goroutine でポーリング。`Poll` の結果 `running` は `Progress` を更新、`succeeded` は `Download` → `media.Save` → `FileID` を書いて `succeeded`、`failed` は `ErrClass`/`ErrMessage`（Scrub 済み）で `failed`。
- ポーリングの一時エラー（`server`/`timeout`/`rate_limited`）はバックオフして続ける。`auth` は `failed`。`VideoPollMax` を超えたら `failed`（`timeout`）。再起動後のポーリングでは、キーを `KeyName` から secrets で解決し直す（秘密の値は DB に書かない）。
- `POST /frapto/v1/videos`: 入力 `{ "prompt", "model"|"route", "duration_sec"（既定 5）, "aspect_ratio"（既定 "16:9"）, "resolution", "max_cost_usd" }` → `202 { "job_id", "state": "queued"|"running", "frapto": { "target", "attempts", "est_cost_usd" } }`。
- `GET /frapto/v1/jobs/{id}` → `{ "id", "kind", "state", "progress", "target", "created_at", "updated_at", "result": { "url": "/frapto/v1/files/…", "mime" } | null, "error": { "class", "message" } | null, "est_cost_usd" }`。`POST /frapto/v1/jobs/{id}:cancel` を追加【計画時の判断: spec の状態 `canceled` に入る手段が必要】。
- `OnUpdate` は WebSocket `/admin/v1/events` に `job.updated` を流す（ペイロードは上の JSON と同じ形）。

- [ ] **Step 1: 失敗するテストを書く**（すべて偽時計・偽 Sleep・fake 動画アダプター）
  - `TestVideoLifecycle`（`queued` → `running:0.5` → `succeeded`、ファイルが取れる）
  - `TestSubmitFallbackOnSubmitFailure`（1 番目 `500` → 2 番目で投入）
  - `TestPollFailureDoesNotResubmit`（Poll `failed` → `failed`、`Submits` の合計が 1）
  - `TestTransientPollErrorKeepsPolling`（`["500","500","succeeded"]`）
  - `TestPollTimeoutAfterVideoPollMax`
  - `TestResumeRunningJobsOnStart` / `TestQueuedJobWithoutUpstreamIDFailsOnStart`
  - `TestCancelStopsPolling`、`TestManagerCloseNoLeak`（goleak）
  - `TestJobRecordHasNoUpstreamURL`（フェイクの DownloadURL に `?sig=SECRET` を入れ、DB 行・API 応答・ログに `SECRET` が無い）
  - `TestVideosEndpoint202AndJobGet`、`TestVideosCostCap402NoJob`、`TestJobNotFound404`、`TestJobUpdatedEvent`
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装し、serve で `Manager.Start` / `Close` を配線する**
- [ ] **Step 4: 成功を確認する** — `go test -race -count=3 ./internal/jobs/... ./internal/server/...`
- [ ] **Step 5: コミット** — `relay: async video jobs with persistence, no-resubmit polling and job API`

---

### Task 8: Search アダプター（Tavily / Brave / Serper）

**Files:**

- Create: `relay/internal/adapters/tool/search/{tavily,brave,serper}/{adapter.go,adapter_test.go,testdata/*.json}`
- Modify: `relay/internal/adapters/builtin/builtin.go`
- Test: 各 `adapter_test.go`（httptest スタブ + 録画したレスポンス形式のゴールデン）

**Interfaces:**

- Consumes: Task 1 `SearchAdapter`, `DoJSON`, `Scrub`
- 変換（各社の公開 API ドキュメントで実装時に確認すること。形がずれていたらゴールデンを直して判断をコミットに残す）:
  - Tavily: `POST /search`、`Authorization: Bearer <key>`、本文 `{query, max_results, include_raw_content, days(recency_days), topic:"news" (recency_days>0 のとき) }` → `results[].{title,url,content→snippet,raw_content→content,published_date}`。
  - Brave: `GET /res/v1/web/search?q=&count=&freshness=`、ヘッダー `X-Subscription-Token: <key>`。`recency_days` → `pd`(≤1) / `pw`(≤7) / `pm`(≤31) / `py`。`web.results[].{title,url,description→snippet,page_age→published_at}`。`include_content` は非対応（`content = null`）。
  - Serper: `POST /search`、ヘッダー `X-API-KEY: <key>`、本文 `{q, num, tbs: "qdr:d|w|m|y"}` → `organic[].{title,link→url,snippet,date→published_at}`。
- 分類（共通）: 429 → rate_limited（`IsQuotaMessage` なら quota_exhausted）、401/403 → auth、5xx → server、400/422 → bad_request。Tavily の 432/433（プラン上限）→ quota_exhausted。

- [ ] **Step 1: 失敗するテストを書く**（各社）— `TestRequestShape`（パス・ヘッダー・本文、キーが URL クエリに入らない）、`TestResponseGolden`、`TestRecencyMapping`、`TestClassify`（表）、`TestMaxResultsTruncated`。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装し、`NewToolRegistry` に登録する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./internal/adapters/tool/search/...`
- [ ] **Step 5: コミット** — `relay: tavily, brave and serper search adapters`

---

### Task 9: 画像アダプター（OpenAI / BFL / Stability / Imagen）

**Files:**

- Create: `relay/internal/adapters/tool/image/{openai,bfl,stability,imagen}/{adapter.go,adapter_test.go,testdata/*}`
- Modify: `relay/internal/adapters/builtin/builtin.go`
- Test: 各 `adapter_test.go`

**Interfaces:**

- Consumes: Task 1 `ImageAdapter`, `DoJSON`, `Scrub`
- 共通: サイズは各社の対応表の中で、要求面積とアスペクト比が最も近い値に丸め、`Adjusted["size"]` に入れる。`n` を一度に出せない社は `n` 回呼ぶ（途中で失敗したら、成功分を捨ててエラーを返す。部分課金はログに `warn` で出す）。
  - OpenAI: `POST /v1/images/generations`、`Authorization: Bearer`、`{model, prompt, n, size, quality}` → `data[].b64_json`。サイズ `1024x1024|1536x1024|1024x1536`。
  - BFL: `POST /v1/<model>`（ヘッダー `x-key`）→ `{id, polling_url}`。`polling_url` を GET して `status == "Ready"` で `result.sample` を取得し、ダウンロード。ポーリング間隔 1s、上限は ctx（= `ImageWait` 120s）。`polling_url` のホストは `*.bfl.ai` 以外なら拒否【計画時の判断: SSRF 対策】。`Content Moderated` / `Request Moderated` → content_filter。
  - Stability: `POST /v2beta/stable-image/generate/<sd3|core|ultra>`、`Authorization: Bearer`、`Accept: image/*`、multipart（`prompt`, `aspect_ratio`, `output_format=png`）。サイズはアスペクト比に丸める。403 + content moderation → content_filter。
  - Imagen: `POST /v1beta/models/<model>:predict`、`x-goog-api-key`、`{instances:[{prompt}], parameters:{sampleCount:n, aspectRatio}}` → `predictions[].bytesBase64Encoded`。ブロックで画像 0 件 → content_filter。
- ダウンロード（BFL）の URL はエラー・ログに出さない。

- [ ] **Step 1: 失敗するテストを書く**（各社）— `TestRequestShape`、`TestResponseDecodes`（PNG バイトが一致）、`TestSizeRounding`（表）、`TestClassify`、BFL のみ `TestBFLPollsUntilReady`・`TestBFLRejectsForeignPollingHost`・`TestBFLModeratedIsContentFilter`、Imagen のみ `TestImagenEmptyPredictionsIsContentFilter`。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装し、`NewToolRegistry` に登録する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./internal/adapters/tool/image/...`
- [ ] **Step 5: コミット** — `relay: openai, bfl, stability and imagen image adapters`

---

### Task 10: 動画アダプター（Luma / Veo）

**Files:**

- Create: `relay/internal/adapters/tool/video/{luma,veo}/{adapter.go,adapter_test.go,testdata/*.json}`
- Modify: `relay/internal/adapters/builtin/builtin.go`
- Test: 各 `adapter_test.go`

**Interfaces:**

- Consumes: Task 1 `VideoAdapter`
- **選定理由（Runway / Kling ではなく Luma と Veo）**:
  - Veo は Gemini API 経由なので、1b で既にある `gemini` のキー・`x-goog-api-key`・分類の知見（`RESOURCE_EXHAUSTED` 等）をそのまま使え、利用者が新しい契約をせずに試せる可能性が最も高い。上流は Google の長時間オペレーション（LRO）形式。
  - Luma（Dream Machine API）は Bearer キー 1 本、テキストのみで動画を作れる単純な REST（投入 → `GET /generations/{id}` でポーリング）で、Veo の LRO 形式と形が異なるため、2 つで「異なるポーリング形式を持つ IF」の検証になる。
  - Runway はテキストから動画を作る際に入力画像が必要なモデルが多く（image_to_video 中心）、Relay の `VideoRequest`（プロンプトのみ）に合わせにくい。Kling は API キーから JWT を自前で署名する方式で、秘密情報の扱いが他と異なり 1c の範囲を広げる。どちらも Phase 2 以降の追加候補として残す。
- 変換:
  - Luma: `POST /dream-machine/v1/generations`（`Authorization: Bearer`）`{prompt, model, duration:"5s", aspect_ratio, resolution}` → `id`。`GET /dream-machine/v1/generations/{id}` の `state`: `queued`/`dreaming` → queued/running、`completed` → succeeded（`assets.video` = DownloadURL）、`failed` → failed（`failure_reason`）。
  - Veo: `POST /v1beta/models/<model>:predictLongRunning`（`x-goog-api-key`）`{instances:[{prompt}], parameters:{aspectRatio, durationSeconds, resolution}}` → `name`（operation 名を UpstreamID にする）。`GET /v1beta/<name>`: `done=false` → running、`done=true` + `response.generateVideoResponse.generatedSamples[0].video.uri` → succeeded、`error` → failed。ダウンロードは `x-goog-api-key` を付けて GET（URL にキーをクエリで付けない）。
  - ダウンロード URL のホストは、Luma は https のみ、Veo は `generativelanguage.googleapis.com` のみ許可する【計画時の判断: SSRF とキー送出の対策】。
  - `duration_sec` は各社の対応値（Luma 5/9、Veo 4/6/8）に丸め、推定額の計算にも丸めた値を使う（ジョブの `est_cost_usd` と一致させる）。
- 分類: 共通規則 + Veo の `RESOURCE_EXHAUSTED` → rate_limited、`SAFETY` 系 → content_filter。

- [ ] **Step 1: 失敗するテストを書く**（各社）— `TestSubmitShape`、`TestPollStateMapping`（表）、`TestDownloadSendsKeyInHeaderNotURL`（Veo）、`TestDownloadRejectsForeignHost`、`TestDurationRounding`、`TestClassify`、`TestFailureReasonScrubbed`。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装し、`NewToolRegistry` に登録する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./internal/adapters/tool/video/...`
- [ ] **Step 5: コミット** — `relay: luma and veo video adapters`

---

### Task 11: CLI コマンド・E2E・curl ドキュメント

**Files:**

- Create: `relay/internal/cli/{search,image,video,job}.go`, `relay/e2e/tools_test.go`, `docs/tools.md`
- Modify: `relay/internal/cli/root.go`, `relay/internal/cli/provider.go`（新 type の `provider add`）, `relay/internal/cli/usage.go`（ツールの利用額）, `relay/internal/cli/doctor.go`（ツールプロバイダーのキー解決だけ確認。上流は叩かない）
- Test: `relay/internal/cli/commands_test.go`, `relay/e2e/tools_test.go`

**Interfaces:**

- Consumes: Task 6 / 7 の HTTP API（CLI はディスカバリファイルのトークンで Relay を叩く既存の方式）
- コマンド:
  ```
  frapto-relay search [--route R] [-n 5] [--recency-days D] [--content] "query"
  frapto-relay image [--model M] [-n 1] [--size WxH] [-o DIR] "prompt"     # ファイルを DIR（既定 .）に保存し、パスを表示
  frapto-relay video [--model M] [--duration 5] [--aspect 16:9] [--max-cost USD] [--wait] [-o DIR] "prompt"
  frapto-relay job get <id> | list [--state running] | cancel <id> | wait <id> [-o DIR]
  ```
  すべて `--json` に対応。`video` は投入前に推定額を表示する（`--yes` が無ければ TTY で確認、非 TTY なら `--yes` 必須）【計画時の判断: spec §7.5 の「確認（コストを表示）」に合わせる】。
- `GET /frapto/v1/jobs`（一覧）を `job list` のために追加する（状態フィルタ、最新 50 件）。
- E2E: バイナリを `--ephemeral` で起動し、fake の search / image / video だけの設定で、`net/http` で curl と同じリクエストを送る。

- [ ] **Step 1: 失敗するテストを書く** — `TestSearchCommandTable`、`TestImageCommandSavesFile`、`TestVideoRequiresYesWhenNotTTY`、`TestJobWaitDownloads`、`TestProviderAddToolTypes`、`TestUsageIncludesTools`、E2E `TestE2ESearchImageVideoFlows`（検索 3 件 → 画像の url を GET → 動画 202 → ジョブが succeeded → ファイル取得）、`TestE2EVideoBudgetRefused`（`daily_budget_usd = 0.2`、5 秒動画 → 402）。
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装し、`docs/tools.md` に curl 例を書く**（検索・画像〔url / b64_json〕・動画投入・ジョブ照会・ファイル取得・キャンセル。トークンは `$(jq -r .token relay.json)` のように参照し、値を例に書かない）
- [ ] **Step 4: 成功を確認する** — `go test -race ./... && go test -tags e2e ./e2e/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: search/image/video/job CLI, e2e tool flows and curl docs`

---

## 完了条件（Phase 1c、フェイクとスタブで自動検証）

- [ ] `go test -race ./...` と E2E がすべて通る。`golangci-lint run` が通る。
- [ ] fake だけの設定で、`docs/tools.md` の curl 例が上から順にすべて成功する（Task 11 の E2E がこれを機械的に確認する）。
- [ ] Review Focus の 5 項目それぞれに、対応するテストが存在して通る。
- [ ] `spec/config.schema.json` が再生成済みで、CI の契約テストが通る。
- [ ] 1b の性能ハーネス（§12）が劣化していない（チャット経路の `Do` の切り出しによる回帰がない）。

## 手動受け入れチェックリスト（実キーが必要。自動テストの対象外）

実キーを `env:` 参照で設定し、各 1 回ずつ実施して結果をこのファイルに追記する。

- [ ] Tavily / Brave / Serper: 同じクエリで 3 件以上返る。`recency_days = 7` が効く。Tavily のキーを無効値にすると Brave へフォールバックし、`X-Frapto-Fallback-Reason` に `tavily:auth` が出る。
- [ ] OpenAI / BFL / Stability / Imagen: `1024x1024` で 1 枚生成でき、`/frapto/v1/files/{id}` で開ける。BFL のポーリングが 120 秒以内に終わる。未対応サイズで `frapto.adjusted` が出る。
- [ ] Luma / Veo: 5 秒前後の動画ジョブが `succeeded` になり、mp4 が再生できる。途中で Relay を再起動しても、再投入せずに完了する（各社の管理画面で生成が 1 件だけであることを確認）。
- [ ] `max_cost_usd_per_job` を実価格より低く設定すると 402 で拒否され、上流の管理画面に生成が残らない。
- [ ] `usage` コマンドの当日額が、各社の管理画面の請求と大きく乖離しない（カタログ価格の妥当性確認）。
- [ ] `relay.log`・`relay.db`・すべての応答に、キーの値と上流の署名付き URL が含まれない（`grep` で確認）。
- [ ] 各社の利用規約で、ローカル中継での利用が許可されていることを確認した（spec §15、§16 公開版の作業）。
