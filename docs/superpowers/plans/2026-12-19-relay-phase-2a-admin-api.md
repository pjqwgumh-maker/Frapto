# Frapto Relay Phase 2a-1（Admin API 完成）実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Phase 1c の Relay に、Relay Desktop（Phase 2、Tauri + React）が必要とする残りの Admin API（spec §5.10）を足す。具体的には、`/config`（GET + ETag / PUT + 必須 If-Match / `:validate` / `:diff`）、`/providers` の CRUD と `:test`、`/keys`（キーチェーンへの保存・マスク一覧・削除・`:test`・`:enable` / `:disable`）、`/routes` の CRUD、ターゲット・キー単位の `/health`、WebSocket `/events`（`request.completed` / `key.state_changed` / `breaker.changed` / `config.reloaded` / `job.updated`）、Tauri オリジンの CORS、AI アシスタント用の JSON Patch（RFC 6902）提案フローのサーバー側（validate + diff のみ）である。あわせて OpenAPI 契約（`spec/admin-api.openapi.yaml`）とその契約テスト、`docs/admin-api.md`（curl 例）を整える。完了条件は spec §13 Phase 2 の「ターミナルを開かずにキー登録 → ルート作成 → テストチャット → フォールバックの確認」を、**GUI なしで Admin API だけで**実行できること（Task 12 の E2E）。

**Architecture:** 既存の層構造（config → secrets → health → router → server）は変えず、次の 4 つを足す。(1) `config.Manager`: 設定ファイルの唯一の書き手。ETag（内容ハッシュ）・flock・検証してから原子的に書く・内容ハッシュによる重複リロードの排除を持ち、CLI の `editConfig` と Admin API が同じ実装を使う。(2) `internal/jsonpatch` + `config.Evaluate`: 提案（完全な設定 or JSON Patch）を現行のファイル文書に適用し、検証と差分（RFC 6902 + 人間向けの `changes`）を返すだけの純関数群。(3) `internal/events`: 非ブロッキングのイベントハブ。request.completed は Recorder が行を書いた**後**に、job.updated は `jobs.Options.OnUpdate` から（per-job に合流）、key / breaker は 1 秒周期の差分モニターから、config.reloaded は Manager のフックから流す。リクエストの経路（router / Tracker / Breaker）にはフックを足さない。(4) キーの操作面: `disabled` の永続化（SQLite `key_state`）と、Tracker / ルーターが無効化されたキーを（強制フォールバック経路でも）絶対に使わないこと。Admin のハンドラーは `server/admin_*.go` に分け、すべて `adminGroup`（Bearer + `admin` スコープ）の下に置く。

**Tech Stack:** Go 1.24（`go.mod` の go ディレクティブは 1.24.7 のまま上げない。`go mod tidy` 後に差分が出たら戻す）、既存の chi / cobra / BurntSushi/toml / fsnotify / gofrs/flock / testify / goleak / modernc.org/sqlite / zalando/go-keyring。**新しい依存は 1 つだけ**: `github.com/coder/websocket`（spec §5.12 が指定。サーバー側 WebSocket は標準ライブラリに無く、RFC 6455 の手書きは脆弱性の温床になる。外部依存ゼロ・Go 1.19+。`v1.8.13` を固定し、`go.mod` の go ディレクティブが変わらないことを確認する）。【計画時の注意】1c の計画書は coder/websocket を「既存」と書いたが、現在の `relay/go.mod` には無い。ネットワークが使えず取得できない場合は実装者は止まって報告する（手書きで代替しない）。もう 1 つ、`go.yaml.in/yaml/v3` は既に間接依存として go.sum / go.mod にあり、契約テスト（Task 11）のために直接依存へ昇格するだけで、新しいモジュールではない。JSON Patch は自前実装（`internal/jsonpatch`、約 250 行）とし、`evanphx/json-patch` は入れない【計画時の判断: 対象は RFC 6902 の 6 操作だけで、パスの扱いは安全面で重要なため、依存より小さく読める自前実装を選ぶ。RFC 付録 A のテストベクターで検証する】。

**Spec:** `docs/superpowers/specs/2026-12-18-frapto-design.md`（§3 の `spec/admin-api.openapi.yaml`、§4.4 認証・CORS・Host 検証・スコープ、§4.5 設定ファイルと唯一の書き手とホットリロード、§4.6 秘密情報、§4.7 `key_state`、§5.10 Admin API、§5.12 coder/websocket、§6.1〜6.3 GUI と AI アシスタント、§9 セキュリティ、§11 契約テスト、§13 Phase 2）

**前段:** `docs/superpowers/plans/2026-12-19-relay-phase-1c.md`（完了）、`docs/superpowers/plans/2026-12-19-relay-phase-1c-followups.md` の「4. Phase 2 carry-over」（`job.updated` の配線、`jobJSON` の再利用、非ブロッキングな消費者、`updated_at` の比較）と「2. Accepted trade-offs」（チャットの `max_daily_usd` は未実施で doctor が警告する → ルート API の `warnings` にも出す）、`docs/superpowers/plans/2026-12-19-relay-phase-1b-followups.md`（`.bak` が編集のたびに上書きされる件、ListRequests の N+1）。UI の見た目は `docs/superpowers/specs/2026-12-19-relay-desktop-ui-design.md`（GUI 側の計画。本計画の対象外）。

**見積（目安）:** 実装 12 タスク × 平均 2.5 時間 ≒ 30 時間（Task 1・2・9 が最も重く各 3 時間前後、Task 7・8 が最も軽く各 2 時間前後）。サブエージェント駆動でのレビュー波（タスクごとの spec / test / security レビューと、最後の全体レビュー + 修正ウェーブ）を含めると 45〜50 時間程度。Phase 2a-2（Tauri の殻）には本計画の完了後に進む。

## Global Constraints

- Phase 1a / 1b / 1c の Global Constraints はすべて引き続き有効（モジュールパス、SPDX ヘッダー、0600 / 0700、トークン形式、秘密情報の参照形式、32 MiB、テレメトリーなし、本文ログなし、`go` ディレクティブ 1.24.x）。
- **秘密情報の衛生（最重要）**:
  - キーの値は、どのレスポンス・ログ（slog、標準エラー）・SQLite・WebSocket イベント・エラー本文・`GET /config` / `:validate` / `:diff` の出力・診断（`/health`）にも出さない。`POST /keys` の `value` は、キーチェーン（なければ `secrets.toml` 0600 のフォールバック。spec §4.6）にだけ保存する。リクエスト本文は 4 KiB で打ち切り、`value` は 1 文字以上 2048 文字以下、デコード失敗のエラーに本文を含めない。ハンドラーは本文を一切ログに書かない。
  - 設定に入れてよいキーは `keychain:` / `env:` / `file:` の参照だけ（既存の検証を、API 経由の PUT・POST・JSON Patch 提案でも必ず通す）。検証エラーは入力値をエコーしない（`TestEvaluatePlaintextKeyRejectedWithoutEcho`）。
  - `/keys` の `masked` は末尾 4 文字だけ（`…abcd`）。12 文字未満の値は `****`（既存の `Secret.Masked()` は 9 文字の値で 8 文字を出すので API では使わない）。GUI は AI アシスタントに `masked` を渡してはならない（`docs/admin-api.md` に明記。AI へ渡す設定は `GET /config` の文書とキーの `name` / `state` のみ）。
  - プロンプト本文・検索クエリ本文をログに出さない。管理 API の操作は `requests` ログに記録しない。クライアントのキャンセルを失敗として数えない（`:test` のプローブは Tracker / Breaker を一切更新しない）。
- **設定ファイルの書き込み**: 唯一の書き手は `config.Manager`（実体は `config.EditFile` / `WriteRawFile`）。順序は「`config.lock` を flock（5 秒、CLI と同じファイル）→ 読む → If-Match を確認 → 変更 → **検証してから**書く（無効なら 1 バイトも書かない）→ 旧版を `config.toml.bak`（0600）に残す → 一時ファイル（同じディレクトリ、0600）に書いて `fsync` → `rename` → ディレクトリを `fsync`（Unix）」。書き込み直後に Manager が**同じバイト列**で設定を差し替える（ホットリロードの既存の経路: Store.Swap + onReload フック）。続いて fsnotify が発火しても、内容ハッシュが適用済みと同じなら**何もしない**（二重リロード・`config.reloaded` の二重通知なし）。fsnotify が無効でも API の書き込みは反映される。
- **ETag / If-Match**: ETag はファイルのバイト列の SHA-256 の先頭 32 桁を 16 進にして二重引用符で囲んだ強い ETag。`PUT /config` の If-Match は必須（無ければ 428 `precondition_required`、不一致は 412 `precondition_failed`、`*` と弱い ETag（`W/`）は受け付けない = 428 扱い）。`/providers` `/routes` の変更系は、サーバー側で read-modify-write を flock 下で直列化するため If-Match は任意（付いていれば同じ規則で検証する）。応答は常に新しい `ETag` ヘッダーを返す。
- **JSON 設定文書**: `config` の型に `json` タグを足す（名前は `toml` タグと完全に同じ。テストで強制する）。構造体と `Duration` のフィールドには Go 1.24 の `omitzero` を使い、`Duration` に `IsZero()` を持たせる。`spec/config.schema.json` は変わらない（`TestSchemaUnchangedByJSONTags`）。JSON でのデコードは未知フィールドを拒否する（TOML の `Undecoded` と同じ扱い）。**JSON 経由の書き込みはコメントを失う**（`BurntSushi/toml` は再エンコード時にコメントとキー順を保持できない）【計画時の判断: コメント保持の TOML ライブラリ（`pelletier/go-toml/v2` の unstable AST など）は不安定で依存が増えるため採らない。代わりに (a) 内容が変わらない PUT は書かない（コメントが消えない・ETag も変わらない）、(b) 書く前の版を `config.toml.bak` に 1 世代残す、(c) `PUT /config` は `Content-Type: application/toml` で**生の TOML をそのまま**書ける（検証後にバイト列をそのまま保存するのでコメントも保たれる）、(d) 損失の事実を `docs/admin-api.md` に明記する。`.bak` の多世代化は持ち越し】。
- **スコープと認証**: `/admin/v1/*`（`GET /admin/v1/health`（deep なし）を除く）はすべて `adminGroup` の下に置き、Bearer トークン + `admin` スコープを要求する。今のトークンは Relay の一時トークン 1 種類（= 全スコープ、spec §4.4）で、クライアントキー（`frk_`）は未実装。そこで `Principal{Scopes}` と `Options.Authenticate` の差し込み口だけを作り、「`admin` を持たない主体は全ルートで 403 `insufficient_scope`」をルート一覧の走査で機械的に検証する（新しいルートが `adminGroup` の外に置かれたら失敗する。Task 3）。WebSocket だけは、ブラウザが `Authorization` ヘッダーを付けられないため、`Sec-WebSocket-Protocol` で `frapto.v1, frapto.token.<token>` を受け取る（`Authorization` ヘッダーも可）。**トークンを URL（クエリ）で受け取らない**（URL はプロキシやログに残る）。応答の `Sec-WebSocket-Protocol` は `frapto.v1` だけで、トークンをエコーしない。
- **Origin / CORS / Host**: Host 検証と Origin 検証は既存の `checkHost` / `checkOrigin` を唯一の入口にする（WebSocket のハンドシェイクも同じ。`coder/websocket` の自前 Origin 検証は `InsecureSkipVerify: true` で無効にし、その理由をコメントに書く。ミドルウェアが先に拒否する）。許可する Origin は既定で `tauri://localhost` と `http://tauri.localhost` のみ。開発用に `[server] allowed_origins = ["http://localhost:1420"]` を足せる（完全一致のみ・ワイルドカード不可・`scheme://host[:port]` 形式・パスなし。ループバック以外は `Lint` の警告）。許可メソッドは `GET, POST, PUT, DELETE, OPTIONS`、許可ヘッダーに `If-Match` を足し、`ETag` と `Location` を公開する。
- **WebSocket のバックプレッシャー**: `Hub.Publish` は決して呼び出し元をブロックしない（購読者ごとの有界バッファ 256、満杯なら**その購読者を切り落とす**: WebSocket を close code 1013 `slow consumer` で閉じる。再接続したクライアントは REST で状態を取り直す。イベントの再送はしない）。購読者は最大 16。Publish はリクエスト経路の goroutine から呼ばない（Recorder の書き込み goroutine、モニター、ジョブのポンプ、Manager のリロード goroutine から呼ぶ）。トークンのローテーション（SIGHUP の再読み込み）と終了時は全接続を閉じる（goleak で漏れを検証）。
- **並行性（1a / 1b から継続）**: SQLite の書き込みは単一 writer の Recorder に載せる。例外は 1c の `PutJob` と同じ理由での同期書き込みのみで、本計画ではオペレーターの操作である `key_state`（`disabled` の保存）だけを同期書き込みにする（接続は 1 本なので writer の裏に並ぶ）。`*sql.Rows` を開いたまま別のクエリを発行しない（接続 1 本でデッドロックする。いったんスライスへ読み切る）。ハンドラー内でキーチェーンやファイルを触る処理（`POST /keys` / `DELETE /keys` / `:test`）は 15 秒でタイムアウトし、504 `keychain_timeout` を返す（裏の goroutine は完了すれば終わる有界のもの）。`:test` は同時 4 本まで、同じプロバイダーは single-flight、1 回 10 秒（超過は 429 `busy`）。
- **Admin API の共通ルール**: エラー形式は既存の `{"error":{"type","message", ...}}` に `problems:[{path,message}]` を足したもの。ステータス: 400 `invalid_request`、401 `unauthorized`、403 `insufficient_scope` / `forbidden_origin` / `forbidden_host`、404 `not_found`、409 `already_exists` / `in_use` / `config_locked` / `config_has_unknown_keys`、412 `precondition_failed`、413 `request_too_large`、415 `unsupported_media_type`、422 `invalid_config`（`problems` 付き）、428 `precondition_required`、429 `busy`、503 `not_available`、504 `keychain_timeout`。ボディ上限: `/config*` は 1 MiB、`/keys` は 4 KiB、`/providers` `/routes` は 64 KiB。ID の形式: キーは `key_` + `sha256(ref)` の先頭 16 桁（16 進）、プロバイダー ID と経路名は API で `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`（`config.ValidateStrict` で API 書き込み時のみ強制し、手書きの設定のロードは緩いまま）。
- 実キーは無い。すべての受け入れはフェイクアダプターと `httptest`、`keyring.MockInit()`、E2E ではバイナリ + `FRAPTO_SECRETS_BACKEND=file` で検証できること。実キー・実キーチェーン・実ブラウザでの確認は末尾の「手動受け入れチェックリスト」に分ける。

## Review Focus

1. **古い画面からの上書き / 手編集との競合**: GUI が GET してから、別の GUI または手編集が書いた後に PUT した場合、412 を返して**1 バイトも書かず**、`config.toml` と `.bak` が変わらない。If-Match なしは 428、`If-Match: *` も拒否する。flock の取得に失敗したら 409 `config_locked`。同時 PUT 2 本の片方だけが成功する（Task 1 `TestEditFileIfMatchMismatch`、`TestEditFileConcurrentWritersSerialized`、Task 3 `TestPutConfigStaleIfMatch412NoWrite`、`TestPutConfigRequiresIfMatch428`、`TestPutConfigWildcardIfMatchRejected`）。
2. **キーの値の漏えい経路**: `POST /keys` の値が、成功・失敗（不正 JSON、巨大本文、重複、キーチェーン失敗）のどのレスポンスにも、slog にも、`relay.db` にも、WebSocket にも、`GET /config` / `:diff` / `:validate` にも出ない。AI の提案（JSON Patch / 完全な設定）に平文のキーを入れても、拒否され、エラーにも値が出ない（Task 6 `TestKeyValueNeverInResponseOrLog`、`TestKeyPostErrorsDoNotEchoValue`、Task 2 `TestEvaluatePlaintextKeyRejectedWithoutEcho`、Task 3 `TestConfigNeverContainsSecretValues`、Task 12 `TestE2ENoKeyValueAnywhere`）。
3. **二重リロード / リロード漏れ**: API の書き込み 1 回で `config.reloaded` が**ちょうど 1 回**、Store.Swap も 1 回（fsnotify が後から発火してもスキップ）。手編集で無効な設定を書くと旧設定のまま `config.reloaded {ok:false}` が 1 回だけ出る（同じ無効ファイルでの再通知なし）。fsnotify が使えなくても API の書き込みは反映される（Task 1 `TestManagerApplyThenWatcherDoesNotReloadTwice`、`TestManagerReloadInvalidKeepsOld`、`TestManagerAppliesWithoutWatcher`、Task 9 `TestConfigReloadedEventOnceForAPIWrite`）。
4. **WebSocket の遅い消費者・認証・Origin**: 読まないクライアントがいても `Publish` と HTTP リクエスト経路が止まらず、その接続は 1013 で閉じられ、goroutine が漏れない。トークンは URL では受け付けず、サブプロトコルでエコーされない。外部 Origin は 403。トークンのローテーションで既存の接続が閉じられる（Task 9 `TestHubPublishNeverBlocks`、`TestSlowWebSocketClientClosedWith1013`、`TestEventsRejectsQueryToken`、`TestEventsSubprotocolDoesNotEchoToken`、`TestEventsRejectsForeignOrigin`、`TestTokenRotationClosesSockets`、`TestEventsNoGoroutineLeak`）。
5. **無効化したキーが使われる / `admin` スコープの抜け**: `:disable` したキーが、全キー cooling / invalid 時の「強制フォールバック経路」でも使われない（全キーが無効化されたターゲットは `key_disabled` の試行として記録されて次へ進む）。無効化は再起動後も保たれる。新しい `/admin/v1` ルートが `adminGroup` の外にあると、`admin` を持たない主体が通ってしまう（Task 5 `TestDisabledKeyNeverUsedEvenWhenForced`、`TestAllKeysDisabledRecordsKeyDisabledAttempt`、`TestDisabledSurvivesRestart`、Task 3 `TestAdminRoutesRequireAdminScope`、Task 11 `TestEveryOperationRequiresAdminScope`）。

---

## File Structure

```
relay/internal/
  config/
    types.go load.go            # json タグ、Server.AllowedOrigins、ValidateStrict（変更）
    manager.go edit.go          # Manager、EditFile / WriteRawFile、ETagOf、LoadWithETag（新規）
    propose.go diff.go lint.go  # Evaluate、Diff、Lint、SplitErrors（新規）
    watch.go                    # watch がリロード関数を受け取る（変更）
  jsonpatch/jsonpatch.go        # RFC 6902（新規）
  probe/probe.go                # プロバイダー・キーの疎通確認（doctor と共有。新規）
  secrets/secrets.go            # Has / Backend / APIMask / ForceFile（変更）
  store/migrate.go keystate.go  # key_state テーブル（新規 + 変更）
  store/recorder.go             # SetObserver（変更）
  health/cooldown.go breaker.go # disabled / LastError / ResetKey / Detail（変更）
  router/plan.go try.go simulate.go  # 無効なキーを使わない（変更）
  events/hub.go                 # 非ブロッキングのハブ（新規）
  server/
    server.go middleware.go     # adminGroup、Principal、CORS（変更）
    admin_config.go admin_providers.go admin_keys.go admin_routes.go
    admin_health.go admin_events.go events_bridge.go health_monitor.go   # 新規
    admin.go jobs.go            # 既存ハンドラーの整理、jobJSON を関数化（変更）
  cli/serve.go provider.go doctor.go  # Manager / probe / hub の配線（変更）
relay/test/e2e/admin_test.go           # Admin API だけの通しフロー（新規）
spec/admin-api.openapi.yaml            # 契約（新規）
docs/admin-api.md                      # curl 例（新規）
```

---

### Task 1: 設定文書層（JSON タグ・`config.Manager`・原子的な書き込み・重複リロードの排除）

**Files:**

- Create: `relay/internal/config/manager.go`, `relay/internal/config/edit.go`
- Modify: `relay/internal/config/types.go`（`json` タグ、`Duration.IsZero`、`Server.AllowedOrigins`）, `relay/internal/config/load.go`（`AllowedOrigins` の検証）, `relay/internal/config/watch.go`（`watch` がリロード関数を受け取る。公開の `Watch` はそのまま残す）, `relay/internal/cli/provider.go`（`editConfig` を `config.EditFile` に移す）, `relay/internal/cli/serve.go`（`config.Watch` → `Manager.Run`）, `spec/config.schema.json`（`allowed_origins` が増えるので再生成）
- Test: `relay/internal/config/{types,edit,manager}_test.go`, 既存の `relay/internal/cli/*_test.go`（CLI の挙動は変えない）

**Interfaces:**

- Consumes: 既存の `config.Parse` / `Load` / `ApplyDefaults` / `Validate` / `Store`、`gofrs/flock`、CLI の `editConfig` の仕様（flock 5 秒、`config.toml.bak`、拒否時のメッセージ `change rejected, config left unchanged:`）
- Produces:
  ```go
  // types.go
  // 全フィールドに json タグ（名前は toml と同一）。struct / Duration は `json:"…,omitzero"`。
  func (d Duration) IsZero() bool
  // Server に追加: AllowedOrigins []string `toml:"allowed_origins,omitempty" json:"allowed_origins,omitempty"`
  // Validate: 各要素は scheme://host[:port]（scheme は http / https / tauri、パス・クエリ・ワイルドカードなし）

  // edit.go（Store を知らない。CLI からも使う）
  func ETagOf(raw []byte) string                      // `"` + hex(sha256(raw))[:32] + `"`
  type EditResult struct { Before, After []byte; ETag string; Changed bool }
  var (
      ErrPreconditionFailed = errors.New("config changed since it was read")
      ErrLocked             = errors.New("another process holds config.lock")
      ErrUnknownKeys        = errors.New("config has keys this version does not know; a rewrite would drop them")
  )
  type ValidationError struct{ Err error }            // errors.Join された検証エラーを包む。Error() は値をエコーしない
  func EditFile(ctx context.Context, path, ifMatch string, fn func(doc *Config) error) (EditResult, error)
  //   toml.Decode（既定値なし）→ Undecoded があれば ErrUnknownKeys → fn → doc が変わらなければ書かず Changed=false
  //   → 再エンコード → Parse で検証（ValidationError）→ .bak → 原子的に書く。ifMatch=="" は無条件（CLI 用）
  func WriteRawFile(ctx context.Context, path, ifMatch string, raw []byte) (EditResult, error)   // 検証後にバイト列をそのまま保存
  func LoadWithETag(path string) (*Config, string, error)
  func atomicWrite(path string, data []byte) error    // temp(0600) → write → fsync → rename → dir fsync（Windows は dir fsync を省く）

  // manager.go
  type ReloadEvent struct { Config *Config; Err error; ETag, Source string /* "file" | "api" */ }
  type Manager struct{ /* path, store, log, applyMu, lastApplied, lastBadHash, hooks */ }
  func NewManager(path string, s *Store, etag string, log *slog.Logger) *Manager   // etag: LoadWithETag で得た起動時の値
  func (m *Manager) Path() string
  type Snapshot struct { Raw []byte; ETag string; Doc *Config; ParseErr error }  // Doc は既定値なし。ParseErr 時は Doc==nil
  func (m *Manager) Read() (Snapshot, error)
  func (m *Manager) ActiveETag() string                // いまメモリに載っている設定の ETag
  func (m *Manager) Update(ctx context.Context, ifMatch string, fn func(doc *Config) error) (EditResult, error)  // EditFile + 同じバイト列で apply（Source "api"）
  func (m *Manager) ReplaceRaw(ctx context.Context, ifMatch string, raw []byte) (EditResult, error)
  func (m *Manager) Reload() (c *Config, changed bool, err error)   // ファイルを読み、ハッシュが lastApplied / lastBadHash と同じなら何もしない
  func (m *Manager) OnReload(func(ReloadEvent))        // 複数登録可。Update / Reload の両方から、changed のときだけ呼ばれる
  func (m *Manager) Run(ctx context.Context) error     // fsnotify（既存の watch）→ Reload
  ```
- 重複排除: `apply(raw, source)` は `applyMu` の下で「ハッシュが lastApplied と同じなら何もしない → Parse → Swap → lastApplied 更新 → フック」を行う。`Update` は書き込み後に `apply(After, "api")`、fsnotify 経由の `Reload` は `apply(read, "file")`。後から来た方がハッシュ一致でスキップされる。無効なファイルは lastBadHash に覚え、同じバイト列では再通知しない。

- [ ] **Step 1: 失敗するテストを書く**
  - types: `TestJSONTagsMatchTOMLTags`（reflect で Config 配下の全フィールドを走査し、json 名 == toml 名）、`TestDocumentJSONRoundTrip`（testdata の設定 → JSON → Config が DeepEqual、TOML 再エンコードも安定）、`TestJSONOmitsZeroStructs`（空の Policy / Server が出ない）、`TestSchemaUnchangedByJSONTags`（`config.Schema()` が `allowed_origins` 以外で変わらない）、`TestAllowedOriginsValidation`（`*`、`http://a/b`、`ftp://x`、末尾スラッシュは拒否）
  - edit: `TestETagIsContentHash`、`TestEditFileAtomicAndPerm0600`、`TestEditFileIfMatchMismatch`（不一致で `ErrPreconditionFailed`・ファイルと `.bak` が不変）、`TestEditFileValidatesBeforeWrite`（無効な変更でファイルが 1 バイトも変わらない）、`TestEditFileNoopDoesNotWrite`（コメント付きファイルで fn が何も変えない → Changed=false・バイト列不変）、`TestEditFileRefusesToDropUnknownKeys`、`TestEditFileConcurrentWritersSerialized`（20 goroutine が「providers を 1 つ足す」→ 全部入る、race で通る）、`TestEditFileLockTimeout`（別の flock 保持で `ErrLocked`）、`TestWriteRawFilePreservesBytes`（コメントがそのまま残る）、`TestWriteRawFileRejectsPlaintextKey`、`TestConfigErrorsNeverEchoValues`（`keys = ["sk-PLAINTEXT"]` のエラー文に値が出ない）
  - manager: `TestManagerApplyThenWatcherDoesNotReloadTwice`（`Update` → fsnotify を待っても `OnReload` が 1 回・Swap が 1 回）、`TestManagerReloadSkipsSameHash`、`TestManagerReloadInvalidKeepsOld`（無効な手編集 → 旧設定のまま、`Err` 付きで 1 回、同じバイト列では再通知なし）、`TestManagerAppliesWithoutWatcher`（Run を呼ばなくても `Update` が反映される）、`TestManagerExternalEditThenUpdateNeedsFreshETag`
  - CLI: 既存の `provider add` / `rm`、`route set` のテストが無修正で通る（回帰）
- [ ] **Step 2: 失敗を確認する** — `go test ./internal/config/... ./internal/cli/...` → FAIL
- [ ] **Step 3: 実装する** — CLI の `editConfig` は `config.EditFile(ctx, path, "", fn)` の薄いラッパーにし（`.bak` の注意書きの出力は CLI 側に残す）、`serve.go` の `config.Watch(...)` を `mgr.Run(watchCtx)` に置き換える（onReload の中身 `SetPolicy` / `ResetInvalid` は `mgr.OnReload` に移す）。`LoadWithETag` で起動時の ETag を得る。`go run ./internal/config/cmd/genschema > ../spec/config.schema.json` を実行する。
- [ ] **Step 4: 成功を確認する** — `go test -race -count=3 ./internal/config/... ./internal/cli/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: config manager with ETag, atomic validated writes and deduplicated reloads`

---

### Task 2: JSON Patch・設定の差分・提案の評価（純関数）

**Files:**

- Create: `relay/internal/jsonpatch/jsonpatch.go`, `relay/internal/config/propose.go`, `relay/internal/config/diff.go`, `relay/internal/config/lint.go`
- Modify: `relay/internal/config/load.go`（`ValidateStrict`）
- Test: `relay/internal/jsonpatch/jsonpatch_test.go`, `relay/internal/config/{propose,diff,lint}_test.go`

**Interfaces:**

- Consumes: Task 1 の JSON タグ付き `Config`、`config.Parse` / `Validate`
- Produces:
  ```go
  // jsonpatch（RFC 6902 + RFC 6901）
  type Op struct { Op string `json:"op"`; Path string `json:"path"`; From string `json:"from,omitempty"`; Value json.RawMessage `json:"value,omitempty"` }
  type Error struct { Index int; Op, Path, Reason string }   // Error() に値を含めない
  const (MaxOps = 200; MaxDocBytes = 1 << 20)
  func Parse(b []byte) ([]Op, error)
  func Apply(doc []byte, ops []Op) ([]byte, error)   // 原子的: 1 つでも失敗したら doc を返さない。add / remove / replace / move / copy / test
  func Diff(before, after []byte) ([]Op, error)      // Apply(before, Diff(before, after)) == after（JSON として等価）

  // config
  type Problem struct { Path string `json:"path,omitempty"`; Message string `json:"message"` }
  type Proposal struct { Config json.RawMessage `json:"config,omitempty"`; Patch []jsonpatch.Op `json:"patch,omitempty"` }   // どちらか一方だけ
  type Change struct { Path, Op string; Before, After any }   // Path は providers[id=groq].keys[0] のように identity で書く（providers は id、routes は name、targets は添字）
  type Verdict struct { Valid bool; Problems, Warnings []Problem; Doc *Config /* 結果の文書（既定値なし）*/; Patch []jsonpatch.Op; Changes []Change }
  func Evaluate(base *Config, p Proposal) (*Verdict, error)   // error は提案の形が不正（400）のときだけ。適用失敗・検証失敗は Verdict の Problems（200 で返す。AI が直せるように）
  func Diff(before, after *Config) []Change
  func Lint(c *Config) []Problem                               // 警告のみ（下記）
  func SplitErrors(err error) []Problem                        // "providers[0].keys[1]: msg" を path / message に分解（できなければ path 空）
  func ValidateStrict(c *Config) error                         // API 書き込み専用: provider id / route 名の文字種、route 名に ':' '/' 空白を許さない
  ```
- `Evaluate` の手順: base を JSON 化 → `Config` なら**完全な置き換え案**、`Patch` なら `jsonpatch.Apply` → 結果を `DisallowUnknownFields` でデコード（未知フィールドは Problem）→ コピーに `ApplyDefaults` + `Validate` + `ValidateStrict` → `Diff` と `jsonpatch.Diff` を計算。base は**ディスク上の文書**（既定値なし）で、`ApplyDefaults` はコピーにだけ掛ける（保存する文書に既定値を焼き込まない）。
- `Lint` の警告: `max_daily_usd` を持つ chat ターゲット（未実施。doctor と同じ文言）、`Authorization` 以外でも名前が `key|token|secret|cookie|auth` に当たるヘッダーが参照ではなく平文リテラル、`server.listen` / `allowed_origins` がループバック以外、`allowed_hosts` が空でない（情報）、参照先のプロバイダーを持たない alias。

- [ ] **Step 1: 失敗するテストを書く**
  - jsonpatch: `TestRFC6902AppendixA`（A.1〜A.16 のテストベクター。表形式で全部）、`TestPointerEscapes`（`~0` `~1`）、`TestApplyIsAtomic`（3 つ目が失敗 → 元の doc 不変）、`TestTestOpFailure`、`TestAddDashAppendsToArray`、`TestRejectsDashOnNonArrayAdd`、`TestMoveIntoOwnChildRejected`、`TestPatchLimits`（201 操作、1 MiB 超）、`TestErrorHasNoValue`（Reason に値が出ない）、`TestDiffApplyRoundTrip`（固定の文書 20 組 + 乱数 200 組）
  - propose: `TestEvaluateConfigProposal`、`TestEvaluatePatchAddProvider`、`TestEvaluatePatchReplaceRouteTargets`、`TestEvaluatePatchUnknownFieldRejected`、`TestEvaluatePlaintextKeyRejectedWithoutEcho`（patch で `keys/-` に `sk-PLAINTEXT` → Problem が出て、結果の文字列化にも `sk-PLAINTEXT` が無い）、`TestEvaluateBothConfigAndPatchIsError`、`TestEvaluatePatchOnBaseNotDefaults`（`Doc` に既定値が焼き込まれない）、`TestEvaluatePatchFailureIsProblemNotError`、`TestEvaluateInvalidStillReturnsDiff`、`TestSplitErrorsPaths`
  - diff / lint: `TestDiffChangesUseIdentityPaths`、`TestDiffProviderAddedRemoved`、`TestDiffRouteTargetsReordered`、`TestDiffNoChangeEmpty`、`TestLintSecretishHeaderLiteral`、`TestLintChatMaxDailyUSD`、`TestLintNonLoopbackListen`、`TestValidateStrictNames`
- [ ] **Step 2: 失敗を確認する** — `go test ./internal/jsonpatch/... ./internal/config/...` → FAIL
- [ ] **Step 3: 実装する**（配列のパッチ生成は添字ベースの再帰。完全に最小ではなくてよいが、`Apply` で必ず after に戻ること）
- [ ] **Step 4: 成功を確認する** — `go test -race ./internal/jsonpatch/... ./internal/config/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: RFC 6902 JSON Patch, config diff and proposal evaluation`

---

### Task 3: Admin の土台（スコープ・CORS・共通ヘルパー）と `/config` の 4 エンドポイント

**Files:**

- Create: `relay/internal/server/admin_config.go`
- Modify: `relay/internal/server/server.go`（`Options` に `Config *config.Manager`・`Authenticate`・`StartedAt`・`Mode`、`adminGroup`、`Principal`）, `relay/internal/server/middleware.go`（Origin の設定追加、CORS ヘッダー）, `relay/internal/server/admin.go`（既存ハンドラーを `adminGroup` に移す。`adminRoutes` は group を受け取る）, `relay/internal/cli/serve.go`（Options に Manager を渡す）
- Test: `relay/internal/server/admin_config_test.go`, `relay/internal/server/middleware_test.go`

**Interfaces:**

- Consumes: Task 1 `config.Manager`（`Read` / `Update` / `ReplaceRaw` / `ActiveETag`）、Task 2 `config.Evaluate` / `Lint` / `SplitErrors` / `ValidateStrict`
- Produces:
  ```go
  type Scope string
  const (ScopeAdmin Scope = "admin"; ScopeChat Scope = "chat"; ScopeTools Scope = "tools")
  type Principal struct{ Scopes map[Scope]bool }
  // Options: Authenticate func(token string) (Principal, bool) // nil: 一時トークンと一致したら全スコープ
  func (s *server) adminGroup(r chi.Router, fn func(chi.Router))      // requireToken → requireScope(ScopeAdmin) → fn。/admin/v1 の新ルートは必ずここ
  func (s *server) requireScope(sc Scope) func(http.Handler) http.Handler   // 無ければ 403 insufficient_scope
  func ifMatchOf(r *http.Request) (etag string, present bool, err error)     // "*" と W/ は err
  func decodeJSON(w http.ResponseWriter, r *http.Request, max int64, v any) bool  // 413 / 400 / 415 を書いて false。未知フィールド拒否。エラーに本文を含めない
  func writeProblems(w http.ResponseWriter, status int, typ string, ps []config.Problem)
  func setETag(w http.ResponseWriter, etag string)
  // apiError に Problems []config.Problem `json:"problems,omitempty"` を追加
  ```
  - `GET /admin/v1/config` → `200 {"etag", "active_etag", "config": <文書 JSON、既定値なし>, "valid": bool, "problems": [], "warnings": []}` + `ETag`。`?view=effective` は適用後の設定（`Store.Current()`、読み取り専用の表示用）。`Accept: application/toml` は生のファイル（`ETag` 付き）。ファイルが TOML として壊れていれば `config: null, valid: false, problems`（200。GUI が直せるように）。
  - `PUT /admin/v1/config`: `Content-Type: application/json`（文書 JSON）または `application/toml`（生）。If-Match 必須。`200 {"etag","changed","warnings"}` + `ETag`。無効は 422 `invalid_config` + `problems`、`ErrUnknownKeys` は 409 `config_has_unknown_keys`（JSON 経路のみ）、`ErrLocked` は 409 `config_locked`。
  - `POST /admin/v1/config:validate` と `POST /admin/v1/config:diff`: ボディ `{"config": {...}}` または `{"patch": [...]}`（Task 2 の `Proposal`）。どちらも `200`。validate → `{"valid","problems","warnings","base_etag"}`、diff → それに `{"patch","changes","config"}`（`config` は結果の文書。GUI はそのまま `PUT` する）。保存はしない。提案の形が不正（両方 / どちらも無い）は 400。
- `checkOrigin`: `allowedOrigins`（Tauri の 2 つ）に加えて `Store.Current().Server.AllowedOrigins`。プリフライトの `Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS`、`Allow-Headers` に `If-Match`、`Expose-Headers` に `ETag, Location` を追加、`Access-Control-Max-Age: 600`。許可されない Origin は従来どおり 403（プリフライトも）。

- [ ] **Step 1: 失敗するテストを書く**
  - `TestAdminRoutesRequireAdminScope`（`chi.Walk` で `/admin/v1` の全ルートを列挙し、`Authenticate` が `admin` なしの主体を返すとき、`GET /admin/v1/health`（deep なし）以外はすべて 403 `insufficient_scope`。`admin` ありなら 401/403 にならない）、`TestAdminRoutesRequireToken`
  - `TestGetConfigHasETagAndNoDefaults`、`TestGetConfigEffectiveView`、`TestGetConfigTOMLAccept`、`TestGetConfigBrokenFileIsReported`
  - `TestPutConfigRequiresIfMatch428`、`TestPutConfigStaleIfMatch412NoWrite`、`TestPutConfigWildcardIfMatchRejected`、`TestPutConfigWeakETagRejected`、`TestPutConfigInvalid422FileUnchanged`、`TestPutConfigNoopKeepsCommentsAndETag`、`TestPutConfigTOMLKeepsComments`、`TestPutConfigWritesBakAnd0600`、`TestPutConfigUnknownFieldRejected`、`TestPutConfigUnsupportedMediaType415`、`TestPutConfigTooLarge413`、`TestConfigLockedReturns409`、`TestPutConfigSwapsActiveConfig`（PUT 直後の `Store.Current()` が新しい）
  - `TestConfigValidateEndpointPatch`、`TestConfigValidateInvalidIs200WithProblems`、`TestConfigDiffEndpoint`（返った `config` を `PUT` すると `changes` どおりになる）、`TestConfigProposalBadShape400`、`TestConfigNeverContainsSecretValues`（env に秘密を置き、providers の key 参照があっても、レスポンスと slog に値が出ない）
  - CORS: `TestCORSPreflightAllowsPutAndIfMatch`、`TestCORSExposesETag`、`TestAllowedOriginsFromConfig`（リロードで反映）、`TestForeignOriginStillRejectedOnPut`、`TestOptionsNeedsNoToken`（プリフライトはトークン不要で、許可 Origin のみ 204）
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**（既存の `/admin/v1/{logs,usage,models,routes:simulate,health?deep}` は挙動を変えずに `adminGroup` の下へ移す。`Config == nil` なら 503 `not_available`）
- [ ] **Step 4: 成功を確認する** — `go test -race -count=3 ./internal/server/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: admin scope group, CORS for Tauri and /config with ETag, validate and diff`

---

### Task 4: プロバイダー CRUD と疎通テスト（`internal/probe`）

**Files:**

- Create: `relay/internal/probe/probe.go`, `relay/internal/server/admin_providers.go`
- Modify: `relay/internal/secrets/secrets.go`（`Has`）, `relay/internal/cli/doctor.go`（`checkProviderKeys` を probe に移す。出力文言は変えない）, `relay/internal/server/server.go`（`Options.Probe`, `Options.Secrets`）, `relay/internal/cli/serve.go`
- Test: `relay/internal/probe/probe_test.go`, `relay/internal/server/admin_providers_test.go`, `relay/internal/cli/doctor_test.go`（回帰）

**Interfaces:**

- Consumes: Task 3 の `adminGroup` / `decodeJSON` / `config.Manager.Update`、`chat.Registry`（`ModelLister`）、`chat.ResolveHeaders`、`builtin.NewRegistry`、既存の doctor の判定（chat は `ListModels`、tool は鍵の解決のみで上流を叩かない）
- Produces:

  ```go
  // secrets
  func (r *Resolver) Has(ref Ref) bool        // keychain: 索引（List）に名前がある / env: 空でない / file: 読める。キーチェーン本体は叩かない
  // probe
  type KeyResult struct { Ref, Name string; OK bool; Class string; Status int }   // Class は chat.ErrClass か "key_unavailable"。メッセージ・本文なし
  type Result struct { OK bool; Kind string /* "list_models" | "resolve_only" */; Models int; LatencyMS int64; Keys []KeyResult }
  type Prober struct{ /* chat registry, resolver, 同時 4、provider ごと single-flight、timeout 10s */ }
  func NewProber(reg *chat.Registry, res *secrets.Resolver) *Prober
  var ErrBusy = errors.New("probe capacity reached")
  func (p *Prober) Provider(ctx context.Context, prov *config.Provider) (Result, error)       // すべてのキーを試す（キー無しのプロバイダーは 1 回）
  func (p *Prober) Key(ctx context.Context, ref string, uses []*config.Provider) (Result, error) // そのキーを使う各プロバイダーで試す
  ```
  - プローブは Tracker / Breaker / `requests` ログ / `usage_daily` に**触らない**。tool カテゴリは上流を叩かない（課金のため）。
  - `GET /admin/v1/providers` → `{"providers":[providerJSON]}`、`GET /admin/v1/providers/{id}`。`providerJSON` = `config.Provider`（文書の値）+ `"effective": {"category","base_url"}`（既定値適用後）。キー参照・ヘッダー（参照のまま）は出るが値は出ない。
  - `POST /admin/v1/providers`（`config.Provider` の JSON）→ `201` + `Location` + `ETag` + `{"provider","etag","warnings"}`。重複は 409 `already_exists`、検証エラーは 422。警告: 参照した `keychain:` / `env:` / `file:` がまだ解決できない（`Resolver.Has` が false）。
  - `PUT /admin/v1/providers/{id}`（id の変更は 400）、`DELETE /admin/v1/providers/{id}`（ルートのターゲットが参照していれば 409 `in_use` + `routes: [名前]`）。いずれも `If-Match` は任意（付いていれば検証）。
  - `POST /admin/v1/providers/{id}:test` → `200` の `Result`。同時実行超過は 429 `busy`、タイムアウトは `Result.OK=false` の `class: "timeout"`。存在しない id は 404。上流のエラー本文は返さない（class と status だけ）。

- [ ] **Step 1: 失敗するテストを書く**
  - probe: `TestProbeChatProviderListsModels`（fake の `ListModels`）、`TestProbeTestsEveryKey`、`TestProbeAuthFailureClassOnly`（本文・URL を含まない）、`TestProbeToolProviderResolveOnly`（上流の呼び出し回数 0）、`TestProbeDoesNotTouchTrackerOrBreaker`、`TestProbeConcurrencyCapReturnsBusy`、`TestProbeSingleFlightPerProvider`、`TestProbeTimeoutIs10s`（偽時計）、`TestProbeClientCancelIsNotFailure`
  - server: `TestProvidersListHasNoSecrets`、`TestCreateProviderThenGet`、`TestCreateProviderDuplicate409`、`TestCreateProviderInvalid422Problems`、`TestCreateProviderPlaintextKeyRejected`、`TestCreateProviderWarnsUnresolvedKeyRef`、`TestUpdateProviderIDChange400`、`TestDeleteProviderInUse409`、`TestDeleteProviderRemovesIt`、`TestProviderMutationIfMatchOptional`、`TestProviderMutationStaleIfMatch412`、`TestProviderTestEndpoint`、`TestProviderTestUnknown404`、`TestProviderIDCharsetEnforcedOnCreateOnly`
  - doctor 回帰: 既存の doctor テストが無修正で通る
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./internal/probe/... ./internal/server/... ./internal/cli/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: provider admin API with shared connectivity probe`

---

### Task 5: キーの操作面（無効化の永続化・Tracker・ルーターの強制経路・secrets の補助）

**Files:**

- Create: `relay/internal/store/keystate.go`
- Modify: `relay/internal/store/migrate.go`（migration 4）, `relay/internal/secrets/secrets.go`（`Backend` / `APIMask` / `ForceFile`）, `relay/internal/health/cooldown.go`（disabled / LastError / ResetKey / Detail）, `relay/internal/health/breaker.go`（`Detail`）, `relay/internal/router/plan.go`・`try.go`・`simulate.go`, `relay/internal/cli/serve.go`（起動時に `ListDisabledKeys` を Tracker に流し込む、`FRAPTO_SECRETS_BACKEND`）
- Test: `relay/internal/{store,secrets,health,router}/*_test.go`, `relay/internal/cli/serve_*_test.go`

**Interfaces:**

- Consumes: 既存の `Tracker`（`KeyID = providerID + "/" + ref`、`providerID` に `/` は無い）、`buildPlan` / `tryLoop`、`secrets.Resolver`
- Produces:
  ```go
  // store: migration 4
  //   CREATE TABLE key_state (key_ref TEXT PRIMARY KEY, disabled INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  func (s *Store) SetKeyDisabled(ctx context.Context, ref string, disabled bool) error   // 同期書き込み。false で行を消す
  func (s *Store) ListDisabledKeys(ctx context.Context) ([]string, error)                // 読み切ってから返す
  // secrets
  type Backend string   // "keychain" | "file" | "none"
  func (r *Resolver) Backend(name string) Backend            // 保存先（keychain 本体は 1 回だけ参照。値は返さない）
  func (s Secret) APIMask() string                           // 12 文字以上: "…" + 末尾 4 文字。未満: "****"
  // Resolver.ForceFile bool: true ならキーチェーンを使わず secrets.toml に保存・解決する（テスト・ヘッドレス用）。serve は環境変数 FRAPTO_SECRETS_BACKEND=file で有効にする（未設定 / "auto" / "keychain" は従来どおり）
  // health
  const StateDisabled State = "disabled"
  func (t *Tracker) SetDisabled(ref string, disabled bool)       // ref は "keychain:x" など。全プロバイダー共通
  func (t *Tracker) SetDisabledAll(refs []string)
  func (t *Tracker) Disabled(ref string) bool
  func (t *Tracker) ResetKey(k KeyID)                            // invalid・cooldown・失敗回数を消す（:enable 用。disabled は変えない）
  type KeyDetail struct { State State; Until time.Time; Failures int; LastClass chat.ErrClass; LastAt time.Time }
  func (t *Tracker) Detail(k KeyID) KeyDetail                    // State は disabled を最優先。LastClass はクラスのみ（メッセージなし）
  type BreakerDetail struct { State BreakerState; Failures int; OpenUntil time.Time }
  func (b *Breaker) Detail(target string) BreakerDetail
  // router
  const (ReasonKeysDisabled = "all_keys_disabled"; ClassKeyDisabled chat.ErrClass = "key_disabled")
  ```
- ルーター: `buildPlan` は `rotated` から無効なキーを**先に**取り除く（利用可能な鍵の判定にも「強制的に冷却中のキーも試す」経路にも無効なキーを含めない）。プロバイダーにキーが設定されているのに全部無効なターゲットは、`keys` が空の `forced`（`reason = ReasonKeysDisabled`）として末尾に置き、`tryLoop` は上流を呼ばずに `Attempt{Class: ClassKeyDisabled}` を記録して次へ進む（Tracker / Breaker には報告しない。`Last` が必ず入る）。`Simulate` は `{Target, KeyName:"", Reason:"all_keys_disabled"}` を返す。キー無し（`keys = []`）のプロバイダーは今までどおり。

- [ ] **Step 1: 失敗するテストを書く**
  - store: `TestKeyStateMigrationAppliesToExistingDB`、`TestSetKeyDisabledRoundTrip`、`TestDisabledSurvivesRestart`（Close → Open で残る）、`TestSetKeyDisabledFalseRemovesRow`
  - secrets: `TestAPIMaskShowsLast4Only`、`TestAPIMaskShortValueHidden`（9 文字の値で 8 文字が出ない）、`TestBackendReportsKeychainThenFile`（`keyring.MockInit` / `MockInitWithError`）、`TestForceFileNeverTouchesKeychain`
  - health: `TestTrackerDisabledIsUnavailable`、`TestTrackerDisabledBeatsOtherStates`、`TestTrackerResetKeyKeepsDisabled`、`TestTrackerLastClassRecorded`、`TestBreakerDetail`
  - router: `TestDisabledKeyNeverUsedEvenWhenForced`（全キー cooling + 1 つ disabled → disabled は呼ばれない）、`TestAllKeysDisabledRecordsKeyDisabledAttempt`（上流呼び出し 0 回・次のターゲットへ・AllFailed の Last が入る）、`TestKeylessProviderUnaffected`、`TestSimulateShowsDisabled`、`TestDisabledKeyAppliesAcrossProviders`
  - serve: `TestServeLoadsDisabledKeysAtStart`
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**（Tracker の `Available` / `State` は同じ mutex の中で disabled を見る。ホットパスに追加するのは map 参照 1 回だけ）
- [ ] **Step 4: 成功を確認する** — `go test -race -count=3 ./internal/store/... ./internal/secrets/... ./internal/health/... ./internal/router/... ./internal/cli/... && golangci-lint run`。性能: `go test -tags perf -count=1 -v ./test/perf/` でチャット経路が劣化していない（`docs/perf.md` の表と比較）。
- [ ] **Step 5: コミット** — `relay: persistent key disable, tracker detail and routing that never uses disabled keys`

---

### Task 6: `/keys` エンドポイント

**Files:**

- Create: `relay/internal/server/admin_keys.go`
- Modify: `relay/internal/server/server.go`（`Options` を使う）
- Test: `relay/internal/server/admin_keys_test.go`

**Interfaces:**

- Consumes: Task 3 の `adminGroup` / `decodeJSON`、Task 4 の `probe.Prober.Key` / `Resolver.Has`、Task 5 の `Tracker`（`Detail` / `SetDisabled` / `ResetKey`）・`store.SetKeyDisabled`・`Resolver.Backend` / `APIMask`、`secrets.Resolver.Store` / `Delete` / `List` / `Resolve`
- Produces:

  ```go
  // ID: "key_" + hex(sha256(ref))[:16]。ref は keychain:name / env:VAR / file:/path。一覧は「保存済みの keychain 名」∪「設定のプロバイダーが参照している全 ref」
  type keyUse struct { ProviderID, State string; Until *time.Time; LastErrorClass string }   // State: ok | cooling | invalid | disabled
  type keyJSON struct {
      ID, Ref, Name, Scheme string
      Backend   string `json:"backend,omitempty"`   // keychain スキームのみ: "keychain" | "file"（file は平文の secrets.toml なので GUI が警告できる）
      Masked    string `json:"masked,omitempty"`    // APIMask。解決できなければ空
      Available, Disabled, Orphan bool              // Orphan: 保存されているがどのプロバイダーも参照していない
      Providers []keyUse
  }
  ```
  - `GET /admin/v1/keys` → `{"keys":[keyJSON]}`。`POST /admin/v1/keys` ボディ `{"name","value","replace"?}` → `201` + `Location` の `keyJSON`（値は含まない）。`name` は `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`（違反は 400）、`value` は 1〜2048 文字、既存の名前は `replace:true` が無ければ 409 `already_exists`。
  - `DELETE /admin/v1/keys/{id}` → 204。保存されている `keychain:` のキーだけ削除できる（env / file は 409 `not_stored_by_relay`）。どれかのプロバイダーが参照していれば 409 `in_use` + `providers`。
  - `POST /admin/v1/keys/{id}:test` → `probe.Result`（そのキーを使う各プロバイダーで試す）。`:disable` → `SetDisabled(ref, true)` + `store.SetKeyDisabled`（失敗したら Tracker を戻して 500）→ `keyJSON`。`:enable` → disabled を外し、そのキーの全 `KeyID` に `ResetKey`。env / file のキーにも `:test` `:enable` `:disable` は効く。
  - キーチェーン操作は 15 秒で 504 `keychain_timeout`。本文は 4 KiB。`value` を持つ構造体は `String()` / `MarshalJSON` / `LogValue` をマスクにする（誤ってログに入れても出ない）。

- [ ] **Step 1: 失敗するテストを書く**（`keyring.MockInit()`）
  - `TestKeyPostStoresValueAndReturnsNoValue`、`TestKeyValueNeverInResponseOrLog`（slog をバッファに取り、成功・失敗の全経路で値が無い）、`TestKeyPostErrorsDoNotEchoValue`（不正 JSON・巨大本文・重複・不正な名前・未知フィールド）、`TestKeyPostDuplicate409AndReplace`、`TestKeyPostNameCharset400`、`TestKeyPostValueTooLong400`、`TestKeyPostKeychainUnavailableFallsBackToFileAndSaysSo`（`backend:"file"`）、`TestKeyPostKeychainTimeout504`（ブロックするフェイク）
  - `TestKeysListMasked`（末尾 4 文字のみ、短い値は `****`）、`TestKeysListIncludesEnvAndFileRefsFromConfig`、`TestKeysListOrphan`、`TestKeysListStateFromTracker`（cooling / invalid / disabled と `until`・`last_error_class`）、`TestKeyIDStableAndPathSafe`
  - `TestKeyDeleteInUse409`、`TestKeyDeleteEnvKey409NotStored`、`TestKeyDeleteStored204`、`TestKeyDisablePersistsAndTrackerSees`、`TestKeyDisableStoreFailureRollsBackTracker`、`TestKeyEnableClearsInvalidAndCooldown`、`TestKeyTestEndpoint`、`TestKeyUnknownID404`
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `go test -race -count=3 ./internal/server/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: key admin API (store to keychain, masked list, test, enable and disable)`

---

### Task 7: ルート CRUD

**Files:**

- Create: `relay/internal/server/admin_routes.go`
- Modify: `relay/internal/server/admin.go`（simulate を新ファイルへ移すだけで挙動は同じ）
- Test: `relay/internal/server/admin_routes_test.go`

**Interfaces:**

- Consumes: Task 3 の `config.Manager.Update`・`Evaluate` の検証部・`Lint`、既存の `Router.Simulate`
- Produces:
  - `GET /admin/v1/routes` → `{"routes":[config.Route の JSON]}`、`GET /admin/v1/routes/{name}`、`POST /admin/v1/routes`（作成、`201` + `Location`、重複 409）、`PUT /admin/v1/routes/{name}`（名前の変更は 400。ターゲットの並べ替え・追加・削除・`max_daily_usd` の変更はこれ）、`DELETE /admin/v1/routes/{name}`（`defaults.*` か `aliases` が参照していれば 409 `in_use` + `references`）。既存の `POST /admin/v1/routes/{name}:simulate` はそのまま。
  - 書き込み系の応答: `{"route", "etag", "warnings"}` + `ETag`。警告は `config.Lint`（チャットのルートの `max_daily_usd` は未実施である旨。カテゴリ違いのターゲットは検証エラー 422）。`If-Match` は任意。ルート名は `ValidateStrict`（`:` `/` 空白を許さない。手書きの設定にある不正な名前は `GET` で出るが `{name}` で引けない場合があるので一覧で見える）。
  - 経路: chi の `{name}:simulate` と `{name}` の共存を回帰テストで固定する。

- [ ] **Step 1: 失敗するテストを書く**
  - `TestRoutesListAndGet`、`TestCreateRouteThenSimulate`、`TestCreateRouteDuplicate409`、`TestCreateRouteInvalidTargetProvider422`、`TestCreateRouteCategoryMismatch422`、`TestRouteNameWithColonRejected`（作成時 422。`simulate` と衝突させない）、`TestUpdateRouteReorderTargets`（順序が `Simulate` に反映される）、`TestUpdateRouteRenameRejected400`、`TestUpdateRouteChatMaxDailyUSDWarns`、`TestDeleteRouteInUseByDefaults409`、`TestDeleteRoute204`、`TestRouteMutationStaleIfMatch412`、`TestSimulateStillWorksWithCRUDRoutes`、`TestRoutesRequireAdminScope`（Task 3 の走査に含まれること）
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./internal/server/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: route admin API (CRUD with validation, warnings and reference checks)`

---

### Task 8: `/health` の詳細（ターゲット・キーごとの状態）

**Files:**

- Create: `relay/internal/server/admin_health.go`
- Modify: `relay/internal/server/admin.go`（`deepHealth` を新ファイルへ。既存の `targets` / `keys` のマップは**そのまま残す**）, `relay/internal/server/server.go`（`StartedAt` / `Mode`）, `relay/internal/cli/serve.go`
- Test: `relay/internal/server/admin_health_test.go`

**Interfaces:**

- Consumes: Task 5 の `Tracker.Detail` / `Breaker.Detail`、Task 3 の `Config.ActiveETag`、`Hub.Subscribers`（Task 9 以前は nil 許容）、既存の `Breaker.Snapshot`
- Produces（`GET /admin/v1/health?deep=true` に**追加**するフィールド。既存の `status` / `version` / `targets` / `keys` は変えない = 後方互換）:

  ```go
  type healthDeep struct {
      // 既存: Status, Version, Targets map[string]string, Keys map[string]keyHealth
      StartedAt     time.Time `json:"started_at"`
      UptimeSeconds int64     `json:"uptime_seconds"`
      Mode          string    `json:"mode"`
      Config        struct{ ETag, ActiveETag string; InSync bool } `json:"config"`   // ディスクとメモリの差（リロード失敗の検出）
      Providers     []providerHealth `json:"providers"`
      Routes        []routeHealth    `json:"routes"`
      Jobs          struct{ Unfinished int } `json:"jobs"`
      Events        struct{ Subscribers int } `json:"events"`
  }
  type providerHealth struct { ID, Type, Category, Status string /* ok | degraded | down */; Keys []keyHealthDetail }
  type keyHealthDetail struct { ID, Name, Scheme, State string; Until *time.Time; Failures int; LastErrorClass string; LastErrorAt *time.Time; Disabled bool }
  type routeHealth struct { Name, Category string; Targets []targetHealth }
  type targetHealth struct { Target, Breaker string; BreakerFailures int; OpenUntil *time.Time; KeysAvailable, KeysTotal int }
  ```
  - プロバイダーの `Status`: キーが 1 つも無いプロバイダーは `ok`、全キー利用可なら `ok`、一部不可なら `degraded`、全て不可（cooling / invalid / disabled）なら `down`。値・参照文字列は出さない（`Name` と `ID` のみ）。`?deep` の認証は従来どおり。

- [ ] **Step 1: 失敗するテストを書く**
  - `TestDeepHealthKeepsLegacyFields`（既存のテストが無修正で通る）、`TestDeepHealthProviderStatusDerivation`（ok / degraded / down / keyless）、`TestDeepHealthKeyDetailHasClassNotMessage`、`TestDeepHealthShowsDisabledKey`、`TestDeepHealthConfigOutOfSync`（無効な手編集後 `in_sync:false`）、`TestDeepHealthBreakerPerTarget`、`TestDeepHealthNoSecretsOrRefs`（env の値・参照パスが出ない）、`TestDeepHealthStillRequiresToken`、`TestPlainHealthStillMinimal`
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `go test -race ./internal/server/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: deep health with per-provider, per-key and per-target state`

---

### Task 9: イベントハブと `/admin/v1/events`（WebSocket）、`request.completed`・`config.reloaded`

**Files:**

- Create: `relay/internal/events/hub.go`, `relay/internal/server/admin_events.go`, `relay/internal/server/events_bridge.go`
- Modify: `relay/internal/store/recorder.go`（`SetObserver`）, `relay/internal/server/server.go`（`Options.Events`、`EventBridge`）, `relay/internal/server/admin.go`（`toRequestJSON` を `requestJSONOf` として公開関数化）, `relay/internal/cli/serve.go`（ハブ・ブリッジの生成と配線、トークン再読み込み時の `CloseAll`、終了時の `Close`）, `relay/go.mod` / `go.sum`（`github.com/coder/websocket v1.8.13`）
- Test: `relay/internal/events/hub_test.go`, `relay/internal/server/admin_events_test.go`, `relay/internal/store/recorder_test.go`

**Interfaces:**

- Consumes: Task 1 の `Manager.OnReload`、Task 3 の `adminGroup` / `checkOrigin`、既存の `Recorder`（writer goroutine）、`requestJSON`
- Produces:

  ```go
  // events
  type Type string
  const (RequestCompleted Type = "request.completed"; KeyStateChanged Type = "key.state_changed"; BreakerChanged Type = "breaker.changed"
         ConfigReloaded Type = "config.reloaded"; JobUpdated Type = "job.updated")
  type Event struct { Seq uint64 `json:"seq"`; Type Type `json:"type"`; Time time.Time `json:"ts"`; Data json.RawMessage `json:"data"` }
  type Options struct { Buffer int /*256*/; MaxSubscribers int /*16*/; Now func() time.Time }
  type Hub struct{ /* … */ }
  func NewHub(o Options) *Hub
  func (h *Hub) Publish(t Type, data any)               // 購読者 0 なら marshal もしない。ブロックしない。満杯の購読者は切り落とす
  var ErrTooManySubscribers = errors.New("too many event subscribers")
  func (h *Hub) Subscribe(types ...Type) (*Subscription, error)
  type Subscription struct{ C <-chan Event /* 閉じられたら終了 */ }
  func (s *Subscription) Dropped() bool                 // true: 遅くて切り落とされた
  func (s *Subscription) Close()
  func (h *Hub) CloseAll(reason string)                 // トークン再読み込み用。購読者は Reason() で理由を読める
  func (h *Hub) Close()                                 // 以後 Publish は何もしない
  func (h *Hub) Subscribers() int
  // store
  func (r *Recorder) SetObserver(fn func(RequestRecord))   // 書き込み成功の「後」に writer goroutine から呼ぶ。panic は recover して警告。SetObserver は NewRecorder 直後だけ呼ぶ前提
  // server
  func RequestJSONOf(r store.RequestRecord) any             // 既存の requestJSON（キーの値なし。key_name のみ）
  type EventBridge struct{ /* hub, media, log */ }
  func NewEventBridge(h *events.Hub, m *media.Store, log *slog.Logger) *EventBridge
  func (b *EventBridge) RequestRecorded(rec store.RequestRecord)      // → request.completed（データ = RequestJSONOf）
  func (b *EventBridge) ConfigReloaded(ev config.ReloadEvent)         // → config.reloaded {ok, source, etag, problems?}（problems は SplitErrors。値なし）
  ```
  - `GET /admin/v1/events`（WebSocket）。認証は `Authorization: Bearer` または `Sec-WebSocket-Protocol: frapto.v1, frapto.token.<token>`（**クエリのトークンは無視 = 401**）。`adminGroup` と同じスコープ検査。`?types=request.completed,job.updated` で絞り込み（未知の型は 400）。受理したら最初に `{"type":"hello","seq":<最新>,"ts":…,"data":{"relay_version","server_time"}}` を送る。以降は `Event` の JSON テキストフレーム。サーバーは 25 秒ごとに ping、書き込みは 1 件 5 秒でタイムアウト、読み取りは 1 KiB で打ち切り（クライアントは何も送らない）。購読者が切り落とされたら close 1013 `slow consumer`、トークン再読み込みなら close 1008 `token rotated`。同時接続の上限超過は 503 `too_many_subscribers`。

- [ ] **Step 1: 失敗するテストを書く**
  - hub: `TestHubPublishNeverBlocks`（誰も読まない購読者 3 つに 10 万件 → 1 秒以内に戻る）、`TestHubDropsSlowSubscriber`（満杯で `Dropped()==true`、他の購読者は影響なし）、`TestHubFiltersByType`、`TestHubSeqMonotonic`、`TestHubMaxSubscribers`、`TestHubCloseAllClosesSubscribers`、`TestHubPublishWithoutSubscribersDoesNotMarshal`、`TestHubNoGoroutineLeak`（goleak）
  - recorder: `TestRecorderObserverAfterInsert`（観測時点で `GetRequest` が引ける）、`TestRecorderObserverPanicRecovered`、`TestRecorderObserverNotCalledOnDrop`
  - server（`coder/websocket` のクライアントで接続する）: `TestEventsRejectsMissingToken`、`TestEventsRejectsQueryToken`、`TestEventsAcceptsSubprotocolToken`、`TestEventsAcceptsAuthorizationHeader`、`TestEventsSubprotocolDoesNotEchoToken`（応答の `Sec-WebSocket-Protocol` が `frapto.v1` のみ）、`TestEventsRejectsForeignOrigin`、`TestEventsAllowsTauriOrigin`、`TestEventsRequireAdminScope`、`TestEventsHelloFirst`、`TestEventsTypeFilter`、`TestEventsUnknownTypeFilter400`、`TestRequestCompletedAfterRowPersisted`（イベントを受けた直後の `GET /admin/v1/logs/{id}` が 200）、`TestRequestCompletedHasNoSecretsOrBodies`、`TestSlowWebSocketClientClosedWith1013`（読まないクライアント + 大量のリクエストで、リクエストの p99 が劣化しない・接続が閉じる）、`TestTokenRotationClosesSockets`、`TestEventsTooManySubscribers503`、`TestEventsNoGoroutineLeak`
  - config: `TestConfigReloadedEventOnceForAPIWrite`（PUT 1 回 → `config.reloaded` が 1 回、`source:"api"`）、`TestConfigReloadedEventOnInvalidFileEdit`（`ok:false`・`problems`・値なし・1 回だけ）、`TestConfigReloadedEventOnValidFileEdit`（`source:"file"`）
- [ ] **Step 2: 失敗を確認する** — 先に `go get github.com/coder/websocket@v1.8.13 && go mod tidy` を行い、`go.mod` の go ディレクティブが `1.24.7` のままであることを確認する（変わったら戻す。取得できなければ止めて報告）
- [ ] **Step 3: 実装する**（`InsecureSkipVerify: true` の直前に「Origin は `checkOrigin` で検証済み。ここで二重に検証しない」とコメントを書く。serve の終了順序: `hub.Close()` → `srv.Shutdown`。ハイジャックされた WebSocket は `Shutdown` が待たないため）
- [ ] **Step 4: 成功を確認する** — `go test -race -count=3 ./internal/events/... ./internal/server/... ./internal/store/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: event hub and /admin/v1/events WebSocket with request.completed and config.reloaded`

---

### Task 10: `job.updated`・`key.state_changed`・`breaker.changed`（ブリッジとモニター）と serve の最終配線

**Files:**

- Create: `relay/internal/server/health_monitor.go`
- Modify: `relay/internal/server/events_bridge.go`（`JobUpdated` とポンプ）, `relay/internal/server/jobs.go`（`jobJSON` をメソッドから関数 `jobToJSON(m *media.Store, j store.JobRecord) jobJSON` に。メソッドは薄いラッパーとして残す）, `relay/internal/cli/serve.go`（`jobs.Options.OnUpdate`、モニターの起動、`Poke`）, `relay/internal/server/admin_keys.go`（`:enable` / `:disable` 後に `monitor.Poke()`）
- Test: `relay/internal/server/events_bridge_test.go`, `relay/internal/server/health_monitor_test.go`, `relay/internal/cli/serve_events_test.go`

**Interfaces:**

- Consumes: Task 9 の `Hub` / `EventBridge`、1c の `jobs.Options.OnUpdate func(store.JobRecord)`（`Manager.put` から**呼び出し元のポーラー goroutine で同期的に**呼ばれる）、Task 5 の `Tracker.Detail` / `Breaker.Snapshot`
- Produces:

  ```go
  // events_bridge.go
  func (b *EventBridge) JobUpdated(j store.JobRecord)      // 非ブロッキング。pending[job_id] に最新だけ置く（下記の規則）
  func (b *EventBridge) Run(ctx context.Context)           // pending を取り出して Publish（job.updated, データ = jobToJSON）。ctx 終了で戻る
  //   合流の規則: 同じ job の pending は UpdatedAt が新しい方だけ残す。UpdatedAt が同じなら終端状態（succeeded / failed / canceled）を優先。
  //   終端状態の job を非終端で上書きしない。publish 済みの UpdatedAt 以下のイベントは捨てる（順序が前後して届くため。1c followups §4）。
  //   published の記録は 4096 件で古いものから捨てる。pending が 1024 件を超えたら非終端の最古を捨てる。
  // health_monitor.go
  type HealthMonitor struct{ /* cfg *config.Store, tr *health.Tracker, br *health.Breaker, hub *events.Hub, interval, now */ }
  func NewHealthMonitor(cfg *config.Store, tr *health.Tracker, br *health.Breaker, hub *events.Hub, interval time.Duration) *HealthMonitor  // interval 既定 1s
  func (m *HealthMonitor) Run(ctx context.Context)         // 最初の 1 回は基準の記録だけで通知しない
  func (m *HealthMonitor) Tick()                           // 差分を取って通知（テスト用に公開）
  func (m *HealthMonitor) Poke()                           // 直ちに Tick する（:enable / :disable、設定リロード後）
  ```
  - `key.state_changed` のデータ: `{"key_id","provider_id","name","from","to","until"?,"last_error_class"?}`（`name` は ref の名前。値・参照のパスなし）。`breaker.changed`: `{"target","from","to","open_until"?}`。`job.updated`: `jobJSON`（上流の job id・URL を含まない）。
  - 監視対象はその時点の設定の全プロバイダーのキー（`KeyID`）と、ルートの全ターゲット + `Breaker.Snapshot` のターゲット。キー・ターゲットが設定から消えたら状態を捨てる。時間経過による遷移（cooling → ok、open → half_open）も周期で検出する。Tracker / Breaker にはフックを足さない（リクエスト経路に変更なし）。

- [ ] **Step 1: 失敗するテストを書く**
  - bridge: `TestJobUpdatedEventUsesJobJSON`（`DownloadURL` に `?sig=SECRET` のフェイクで、イベントに `SECRET`・上流 ID が無い）、`TestJobEventsCoalescePerJob`（1 つの job への 100 更新で最新だけ）、`TestJobEventsIgnoreOlderUpdatedAt`、`TestJobTerminalStateNeverOverwritten`、`TestJobSameUpdatedAtPrefersTerminal`、`TestOnUpdateNeverBlocks`（Hub が詰まっても `JobUpdated` が即戻る）、`TestJobBridgeNoGoroutineLeak`
  - monitor: `TestMonitorFirstTickNoEvents`、`TestKeyStateChangedOnCooldownStartAndExpiry`（偽時計。cooling → ok も出る）、`TestKeyStateChangedOnInvalid`、`TestKeyStateChangedOnDisableEnableViaPoke`、`TestBreakerChangedOpenHalfOpenClosed`、`TestMonitorDropsRemovedKeys`、`TestMonitorEventsHaveNoRefsOrValues`
  - serve（プロセス内）: `TestServeWiresJobUpdatedEvents`（fake 動画のジョブを投入 → `queued` → `running` → `succeeded` が WebSocket に届く）、`TestServeWiresRequestCompleted`、`TestServeClosesSocketsOnTokenReload`、`TestServeShutdownClosesSocketsPromptly`
- [ ] **Step 2: 失敗を確認する**
- [ ] **Step 3: 実装する**（ジョブの DB 書き込みと `OnUpdate` の順序は既存の `Manager.put`（書いた後に呼ぶ）に従う。`jobSleep` の差し込みでテストを速くする）
- [ ] **Step 4: 成功を確認する** — `go test -race -count=3 ./internal/server/... ./internal/cli/... ./internal/jobs/... && golangci-lint run`
- [ ] **Step 5: コミット** — `relay: job.updated, key.state_changed and breaker.changed events with a non-blocking bridge and health monitor`

---

### Task 11: OpenAPI 契約と契約テスト

**Files:**

- Create: `spec/admin-api.openapi.yaml`, `relay/internal/server/contract_test.go`
- Modify: `relay/go.mod`（`go.yaml.in/yaml/v3` を間接 → 直接へ。`go mod tidy`）, `.github/workflows/relay.yml`（変更なし。契約テストは `go test ./...` に含まれることをコメントで確認するだけ）
- Test: `relay/internal/server/contract_test.go`

**Interfaces:**

- Consumes: Task 3〜10 のすべてのエンドポイントと既存のもの（`health` / `logs` / `logs/{id}` / `usage` / `models` / `models:sync` / `routes/{name}:simulate`）、`spec/config.schema.json`
- Produces: `spec/admin-api.openapi.yaml`（OpenAPI 3.1、手書き）。内容: `servers`（`http://127.0.0.1:4141`）、`components.securitySchemes.bearer`（http bearer、スコープ `admin` を `security: [{bearer: [admin]}]` で全操作に付ける。`GET /health` の deep なしだけ `security: []`）、`components.schemas`（`Error` / `Problem` / `Key` / `KeyUse` / `Provider` / `Route` / `Verdict` / `ProbeResult` / `Event*` / `Job` / `RequestLog` / `Usage` / `Health` …。**設定文書は `$ref: "./config.schema.json"`**）、全パス・メソッド・ステータス（Global Constraints の表）・`ETag` / `If-Match` ヘッダー、`/events` は `x-websocket`（サブプロトコル `frapto.v1` / `frapto.token.<token>` とイベントの `oneOf`）として記述。`operationId` は一意。各レスポンスに `example` を付ける。
- 契約テスト（`spec/` の相対パスは `../../../spec/…`）:
  - `TestOpenAPIPathsMatchRouter`（`chi.Walk` の `METHOD path` 集合と YAML の `paths × methods` が完全に一致。片方にしか無いものがあれば失敗）
  - `TestEveryOperationRequiresAdminScope`（YAML の `security` と、`Authenticate` が `admin` なしを返す実サーバーの 403 の**両方**を、全操作で確認）
  - `TestOpenAPIOperationIDsUnique`、`TestOpenAPIStatusCodesDocumented`（Go ハンドラーが返しうる 4xx / 5xx の `type` が YAML のエラー一覧に載っている）
  - `TestOpenAPIExamplesDecodeStrictly`（各 `example` を対応する Go の応答構造体へ `DisallowUnknownFields` でデコード。`operationId → 構造体` の表をテストに持つ）
  - `TestOpenAPIConfigRefResolves`（`$ref` の相対ファイルが存在し、スキーマの `$defs` に `Config` がある）
  - `TestOpenAPIHasNoSecretLikeExamples`（`sk-` / `gsk_` / `frl_` 等の値に見える文字列が examples に無い）
- 【計画時の判断】OpenAPI の検証ライブラリ（kin-openapi など）は入れない（依存が重い）。契約はルート一覧との一致 + 例の厳密デコード + スコープの 3 点で守る。TypeScript 型の自動生成（`openapi-typescript`）と CI の「生成物が最新か」は GUI 側の計画（Phase 2a-2）に持ち越す。

- [ ] **Step 1: 失敗するテストを書く**（上記。YAML が無い状態で FAIL）
- [ ] **Step 2: 失敗を確認する** — `go test ./internal/server/... -run 'OpenAPI|Contract|Scope'` → FAIL
- [ ] **Step 3: YAML を書き、テストを通す**（ルートや型を直すのではなく、まず YAML と実装の食い違いを見つけて**どちらが正か**を判断する。spec §5.10 が正）
- [ ] **Step 4: 成功を確認する** — `go test -race ./... && golangci-lint run`、`go run ./internal/config/cmd/genschema > ../spec/config.schema.json && git diff --exit-code ../spec/`（CI と同じ）
- [ ] **Step 5: コミット** — `spec: admin API OpenAPI contract with route, scope and example tests`

---

### Task 12: `docs/admin-api.md`・E2E・Admin API だけの通しフロー（Phase 2 の完了条件）

**Files:**

- Create: `docs/admin-api.md`, `relay/test/e2e/admin_test.go`
- Modify: `docs/quickstart.md`（Admin API へのリンクを 1 行）, `docs/perf.md`（Phase 2a-1 の A/B を 1 行）, `CLAUDE.md`（「Current plan」を本計画へ）
- Test: `relay/test/e2e/admin_test.go`（`//go:build e2e`）

**Interfaces:**

- Consumes: `startRelay(t, cfg, env...)`（既存。`FRAPTO_SECRETS_BACKEND=file` を渡す）、`relay` / `call` / `decode`（既存のヘルパー）、`docsConfigRe` / `docsBashRe`（既存）、Task 3〜10 のすべて、`coder/websocket` のクライアント
- `docs/admin-api.md`: 認証（`relay.json` のトークンを `$(jq -r .token relay.json)` で参照し値を例に書かない）、エラー形式、ETag / If-Match の流れ、設定の読み書き（JSON と TOML、コメントを失う件）、validate / diff（AI の提案フロー: patch → validate → diff → 人間が承認 → PUT。AI にキー値と `masked` を渡さないこと）、プロバイダー・キー・ルートの CRUD、`:test`、`/health?deep=true`、`/events`（`websocat` と JS の例。トークンはサブプロトコル、URL に入れない）、CORS と `allowed_origins`、スコープ、`FRAPTO_SECRETS_BACKEND`、既知の制限。冒頭に `<!-- e2e:config -->` の TOML ブロック（fake のみ）と、上から順に実行できる `bash` ブロック。
- E2E（すべて `net/http` と WebSocket のクライアントだけを使う。CLI も GUI も使わない）:
  - `TestE2EAdminOnlyFlow`: **(1)** 空に近い設定（`version = 1`、`listen = "127.0.0.1:0"`、fake の 2 つのプロバイダーはまだ無い）で起動し、WebSocket を `/events` に接続（サブプロトコルのトークン）→ **(2)** `POST /keys`（`name: "demo"`、値 `sk-e2e-demo-VALUE-0123456789`）→ **(3)** `POST /providers`（`{id:"bad", type:"fake", keys:["keychain:demo"], fake:{script:["429"], models:["m"]}}` と `{id:"good", type:"fake", keys:["keychain:demo"], fake:{script:["ok"], models:["m"]}}`）→ **(4)** `POST /providers/good:test` が OK → **(5)** `POST /routes`（`main`: `bad/m` → `good/m`）→ **(6)** `GET /config` の ETag で `PUT /config`（`defaults.chat = "main"`）。古い ETag の再 PUT は 412、If-Match なしは 428 → **(7)** `POST /v1/chat/completions`（`model: "main"`）が 200、`X-Frapto-Request-Id` と `X-Frapto-Fallback-Reason: bad:rate_limited` → **(8)** WebSocket に `request.completed`（その ID）が届き、直後の `GET /admin/v1/logs/{id}` の `attempts` が 2 件（`bad/m` が `rate_limited`、`good/m` が成功）、`key_name` が `demo` → **(9)** WebSocket に `key.state_changed`（`bad` の `demo` が cooling）が 3 秒以内に届く → **(10)** `POST /keys/{id}:disable` 後に再度チャットすると、`key_disabled` の試行が記録され 503（キーが 1 つしかないため）、`:enable` で復帰 → **(11)** `GET /health?deep=true` の `providers[].status` が期待どおり。
  - `TestE2ENoKeyValueAnywhere`: 上のフローで得た**すべての HTTP 応答本文・WebSocket フレーム・relay の標準出力 / 標準エラー・`relay.db`・`config.toml`・`config.toml.bak`** に、キーの値が含まれない。`secrets.toml`（`FRAPTO_SECRETS_BACKEND=file` のため値はここにある）は 0600 であることだけ確認して走査から除く。
  - `TestE2EConfigWriteTriggersSingleReload`: PUT 1 回で `config.reloaded` が 1 回（`source:"api"`）。続けて手編集（無効な TOML）→ `ok:false` が 1 回で旧設定のまま動く。
  - `TestE2EForeignOriginAndTauriOrigin`、`TestE2EWebSocketTokenNotAcceptedInQuery`、`TestE2EAdminDocsCurlFlow`（`docs/admin-api.md` の bash ブロックを `docs/tools.md` と同じ方法で実行）、`TestE2ETokenRotationClosesWebSocket`（Windows 以外）。
- 完了処理: `docs/superpowers/plans/2026-12-19-relay-phase-2a-admin-api-followups.md` を作り、持ち越し・受け入れ済みのトレードオフ・手動受け入れの結果欄を書く（1c の followups と同じ形式）。

- [ ] **Step 1: 失敗するテストを書く**（E2E と、docs の bash ブロックが存在しない状態での `TestE2EAdminDocsCurlFlow`）
- [ ] **Step 2: 失敗を確認する** — `go test -tags e2e ./test/e2e/ -run 'Admin|ConfigWrite|Origin'` → FAIL
- [ ] **Step 3: `docs/admin-api.md` を書き、必要なら実装の穴を埋める**（E2E が見つけた不具合は、該当タスクの原因箇所を直し、回帰テストをそのタスクのテストへ足す）
- [ ] **Step 4: 成功を確認する** — `go test -race ./... && go test -tags e2e ./test/e2e/ && golangci-lint run`。性能: `go test -tags perf -count=1 -v ./test/perf/` を 1c と同じ条件で測り、チャット経路が劣化していないことを `docs/perf.md` に追記する。
- [ ] **Step 5: コミット** — `relay: admin API docs and end-to-end flow driven only through the admin API`

---

## 完了条件（Phase 2a-1、フェイクとスタブで自動検証）

- [ ] `go test -race ./...` と E2E（`-tags e2e`）がすべて通る。`golangci-lint run` と `go vet ./...` が通る。`go.mod` の go ディレクティブは 1.24.7 のまま。新しいモジュールは `github.com/coder/websocket` だけ。
- [ ] Task 12 の `TestE2EAdminOnlyFlow` が通る（= GUI なし・CLI なしで、キー登録 → プロバイダー作成 → ルート作成 → テストチャット → `/logs/{id}` と WebSocket でフォールバックを確認、まで Admin API だけで完了する）。これが spec §13 Phase 2 の完了条件の GUI 抜き版。
- [ ] Review Focus の 5 項目それぞれに、対応するテストが存在して通る。
- [ ] `spec/admin-api.openapi.yaml` の契約テスト（ルート一覧の一致・全操作のスコープ・例の厳密デコード）が通り、`spec/config.schema.json` が再生成済みで `git diff --exit-code ../spec/` が通る。
- [ ] `docs/admin-api.md` の curl 例が上から順にすべて成功する（E2E が機械的に確認する）。
- [ ] 1b / 1c の性能ハーネスが劣化していない（Tracker の disabled 判定と Recorder のオブザーバーがチャット経路の p50 / p99 に影響しない）。
- [ ] 手編集だけの利用者に影響がない: コメント付きの `config.toml` を手で書いて `serve` し、`provider add` / `route set`（CLI）を使っても従来どおり動く（CLI の `editConfig` は `config.EditFile` に移っただけで挙動が同じ）。

## 手動受け入れチェックリスト（実キー・実キーチェーン・実ブラウザが必要。自動テストの対象外）

結果を `2026-12-19-relay-phase-2a-admin-api-followups.md` に追記する。

- [ ] 実 OS のキーチェーン（macOS Keychain / Windows Credential Manager / Linux Secret Service）で `POST /keys` → `GET /keys`（`backend:"keychain"`、マスクは末尾 4 文字）→ 実プロバイダー（Groq など）の `POST /providers/{id}:test` が OK。キーチェーンがロックされている状態で 504 `keychain_timeout` が返り、Relay が固まらない。Secret Service が無い Linux では `backend:"file"` が返る。
- [ ] `relay.log`・`relay.db`・`config.toml`・`config.toml.bak`・すべての Admin API 応答・WebSocket のフレームを `grep` して、実キーの値が無い（`secrets.toml` を除く）。
- [ ] ブラウザの開発者ツールで、`http://localhost:1420` を `allowed_origins` に足したページから `fetch`（PUT + If-Match のプリフライト）と `new WebSocket(url, ["frapto.v1","frapto.token.<token>"])` が通る。許可していない Origin のページからは失敗する。Tauri の WebView（`tauri://localhost` / `http://tauri.localhost`）でも同じ。
- [ ] 手編集と API の競合: エディタで `config.toml` を保存した直後の PUT が 412 になる。コメント付きの設定に JSON の PUT をするとコメントが消え、`config.toml.bak` に元が残る。`application/toml` の PUT ではコメントが残る。
- [ ] WebSocket: Relay を長時間（1 時間以上）つないだままにして切れない（ping）。`token rotate` で既存の接続が閉じ、新しいトークンで再接続できる。ネットワークを止めた遅いクライアントが切り落とされ、Relay のレイテンシが変わらない。
- [ ] 無効化したキーが、ログ上でも一度も使われない（`:disable` 後にフォールバックを起こして `/logs/{id}` の `attempts` を確認）。Relay を再起動しても無効のまま。
- [ ] `docs/admin-api.md` の手順だけで、第三者がターミナルから GUI 相当の操作を一通り再現できる（読んで実行して詰まった箇所を記録）。

## 【計画時の判断】一覧と未解決の確認事項

- コメント保持の TOML 書き込みは採らず、損失を最小化する運用にした（Global Constraints を参照）。
- キーの ID は `ref` のハッシュ。env / file のキーも `:test` `:enable` `:disable` の対象にできる。削除できるのは Relay が保存した `keychain:` のキーだけ。
- `key_state` に永続化するのはオペレーターの `disabled` だけ。cooling / invalid はメモリのまま（spec §4.7 の表より狭い。再起動で復帰する方が安全側）。
- `key.state_changed` / `breaker.changed` は 1 秒周期の差分検出で、Tracker / Breaker のホットパスにフックを足さない（イベントの遅延は最大 1 秒、一瞬で戻る遷移は見逃しうる）。
- クライアントキー（`frk_`）は未実装のため、スコープは差し込み口と全ルートの検査だけを作った。`/v1/*` のスコープ（`chat` / `tools`）の強制は、クライアントキー導入時（別計画）に行う。
- CLI（`provider add` / `route set` など）は引き続きファイルを直接編集する（Relay が起動中なら fsnotify 経由で反映）。spec §4.5 の「起動中は Admin API 経由」への切り替えは持ち越し。
- `.bak` は 1 世代のみ（1b followups の「編集のたびに上書き」は未解決のまま）。
- 本計画で扱わない（Phase 2a-2 以降）: Tauri の殻・React UI、TypeScript 型の生成と CI の検査、`GET /admin/v1/assistant/context` のような AI 用の集約エンドポイント（GUI が `/config` + `/keys`（`masked` を除く）+ `/models` + `/logs` から組み立てる）、設定履歴の多世代化、イベントの再送（`Last-Event-ID` 相当）。
