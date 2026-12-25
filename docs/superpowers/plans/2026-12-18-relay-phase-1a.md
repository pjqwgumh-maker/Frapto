# Frapto Relay Phase 1a（骨格）実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `frapto-relay serve` で OpenAI 互換の `/v1/chat/completions`（ストリーミング対応）と `/v1/models` を提供し、429・5xx・タイムアウトのときは設定したルートの順に自動でフォールバックする、単一バイナリの Relay を作る。

**Architecture:** Go 単一モジュール `relay/`。`config`（TOML とホットリロード）→ `secrets`（キー参照の解決）→ `adapters/chat`（openai-compat・fake）→ `health`（キー単位のクールダウン）→ `router`（モデル解決と試行ループ）→ `server`（HTTP・認証・SSE）→ `discovery`（`relay.json` とロック）→ `cmd/frapto-relay`（cobra）の順に依存する。IR は OpenAI 形式の構造体に、未知フィールドを保持する `Extra` を加えたもの。

**Tech Stack:** Go 1.24、chi v5、BurntSushi/toml、fsnotify、zalando/go-keyring、gofrs/flock、spf13/cobra、invopop/jsonschema、log/slog、標準の `net/http/httptest`。

**Spec:** `docs/superpowers/specs/2026-12-18-frapto-design.md`（主に §4, §5.1〜5.7, §5.11, §13 の 1a, §16）

## Global Constraints

- モジュールパス: `github.com/pjqwgumh-maker/frapto/relay`。バイナリ名: `frapto-relay`。
- ライセンス: Apache-2.0（spec D2）。リポジトリ直下に `LICENSE`、全 Go ファイルの先頭に SPDX ヘッダー `// SPDX-License-Identifier: Apache-2.0` を付ける。
- 待ち受けのデフォルトは `127.0.0.1:4141`。使用中なら 4142〜4150 を順に試す（spec §4.3）。
- トークンの形式は `frl_` + base62 で 32 バイト分（spec §4.2）。
- `relay.json` と `secrets.toml` はパーミッション 0600。書き込みは一時ファイル → rename で原子的に行う。
- 設定ファイル内の秘密情報は `keychain:<name>` / `env:<VAR>` / `file:<path>` だけを受け付ける。それ以外は検証エラー（spec §4.5）。
- ポリシーのデフォルト値: `cooldown_429_base = 30s`、`cooldown_max = 10m`、`ttft_timeout = 30s`、`stream_idle_timeout = 60s`、接続タイムアウト 10s、リクエスト全体のデッドライン 10m（spec §4.5, §5.5, §5.6）。
- 受け付けるリクエスト本文は最大 32 MiB【計画時の判断】。
- 外部へのテレメトリー送信はしない（spec §16）。
- プロンプト本文はログに出さない（spec §4.5 の `log_bodies = false` がデフォルト。1a では本文ログ機能そのものを実装しない）。
- 1a の対象外（1b 以降）: anthropic / gemini のネイティブアダプター、サーキットブレーカー、SQLite、モデル同期、クライアント用 API キー（`frk_`）、Admin API の CRUD、`/v1/messages`、GoReleaser。

## Review Focus

1. **ストリーミング中にクライアントが切断する** → 上流へのリクエストも直ちにキャンセルされ、goroutine が残らない（Task 9 のテスト `TestStreamClientDisconnectCancelsUpstream`）。
2. **稼働中に `config.toml` が壊れた TOML に書き換えられる** → 旧設定のまま動き続け、エラーをログに出す（Task 4 `TestWatcherKeepsOldConfigOnInvalidFile`）。
3. **上流が 200 を返したのに、最初のチャンクの前に EOF になる** → 失敗（`server` 分類）としてフォールバックする（Task 6 `TestStreamEOFBeforeFirstChunkIsServerError`、Task 8 `TestFallbackOnEmptyStream`）。
4. **前回クラッシュした Relay の `relay.json` が残っている**（pid が死んでいる）→ 新しい `serve` は正常に起動して上書きし、`Discover` は「起動していない」と判定する（Task 10 `TestDiscoverStalePid`、`TestServeOverwritesStaleDiscovery`）。
5. **`Retry-After` が HTTP-date 形式、または極端に大きい値** → 正しく解釈し、`cooldown_max` で頭打ちにする（Task 7 `TestCooldownRetryAfterHTTPDate`、`TestCooldownCapped`）。

---

## File Structure

```
LICENSE                                   # Apache-2.0
README.md                                 # 英語＋日本語の概要、クイックスタート
.github/workflows/relay.yml               # go vet / golangci-lint / go test / スキーマ差分チェック
spec/config.schema.json                   # Task 3 で生成
relay/
  go.mod
  cmd/frapto-relay/main.go                # エントリーポイント（cobra の root を呼ぶだけ）
  internal/cli/                           # cobra コマンド定義（Task 11）
    root.go serve.go status.go key.go chat.go config.go version.go
  internal/version/version.go             # ビルド時に -ldflags で注入する Version
  internal/paths/paths.go                 # OS 別ディレクトリ、FRAPTO_HOME
  internal/config/
    types.go                              # Config, Provider, Route, Target, Policy, Defaults
    load.go                               # Parse / Load / Validate / ApplyDefaults
    schema.go                             # JSON Schema 生成
    store.go                              # atomic.Pointer による現行設定の保持
    watch.go                              # fsnotify によるホットリロード
  internal/secrets/
    secrets.go                            # Resolver, Ref のパース
    keychain.go file.go
  internal/ir/
    chat.go                               # ChatRequest / ChatResponse / Chunk（Extra 付き）
    stream.go                             # ChunkStream インターフェース
  internal/adapters/chat/
    adapter.go                            # Adapter インターフェース, ErrClass, UpstreamError
    registry.go                           # type 名 → Adapter
    openaicompat/openaicompat.go classify.go sse.go
    fake/fake.go
  internal/health/cooldown.go             # キー単位のクールダウン
  internal/router/
    resolve.go                            # model フィールドの解決
    plan.go                               # 試行順の組み立て
    router.go                             # 試行ループ
  internal/server/
    server.go middleware.go chat.go models.go health.go sse.go
  internal/discovery/
    discovery.go lock.go token.go listen.go
  test/e2e/e2e_test.go                    # バイナリをビルドして叩く
docs/quickstart.md
```

---

### Task 1: リポジトリの土台と `version` コマンド

**Files:**

- Create: `LICENSE`, `README.md`（既存の 1 行を置き換え）, `.github/workflows/relay.yml`, `relay/go.mod`, `relay/cmd/frapto-relay/main.go`, `relay/internal/version/version.go`, `relay/internal/cli/root.go`, `relay/internal/cli/version.go`
- Test: `relay/internal/cli/version_test.go`

**Interfaces:**

- Produces: `cli.NewRootCmd() *cobra.Command`（後続タスクはここにサブコマンドを `AddCommand` する）。`version.Version string`（デフォルト `"0.0.0-dev"`）。

- [ ] **Step 1: 失敗するテストを書く**

```go
func TestVersionCommandPrintsVersion(t *testing.T) {
    var out bytes.Buffer
    cmd := NewRootCmd()
    cmd.SetOut(&out)
    cmd.SetArgs([]string{"version"})
    require.NoError(t, cmd.Execute())
    assert.Equal(t, "frapto-relay 0.0.0-dev\n", out.String())
}
```

- [ ] **Step 2: 失敗を確認する** — Run: `cd relay && go test ./internal/cli/ -run TestVersion` → コンパイルエラーで FAIL
- [ ] **Step 3: 実装する** — `go mod init github.com/pjqwgumh-maker/frapto/relay`。cobra と testify を追加する。`root.go` の Use は `frapto-relay`、`SilenceUsage: true`。`LICENSE` は Apache-2.0 の全文。README には、プロジェクト概要（英語・日本語）、「テレメトリーなし」、「各プロバイダーの利用規約を確認すること」を書く。CI では Go 1.24 で `go vet ./...`、`golangci-lint run`、`go test -race ./...` を `relay/` 内で実行する。
- [ ] **Step 4: 成功を確認する** — Run: `cd relay && go test ./... && go vet ./...` → PASS
- [ ] **Step 5: コミット** — `git add LICENSE README.md .github relay && git commit -m "relay: scaffold module, version command, CI"`

---

### Task 2: OS 別のディレクトリ解決

**Files:**

- Create: `relay/internal/paths/paths.go`
- Test: `relay/internal/paths/paths_test.go`

**Interfaces:**

- Produces:

  ```go
  type Dirs struct{ Config, Data, Run string }
  func Resolve() (Dirs, error)                         // 実行中の OS と環境変数から決める
  func ResolveFor(goos string, env func(string) string, home string) Dirs  // テスト用
  func (d Dirs) ConfigFile() string   // Config/config.toml
  func (d Dirs) SecretsFile() string  // Config/secrets.toml
  func (d Dirs) DiscoveryFile() string // Run/relay.json
  func (d Dirs) LockFile() string     // Run/relay.lock
  func (d Dirs) Ensure() error        // 3 ディレクトリを 0700 で作成
  ```

- [ ] **Step 1: 失敗するテストを書く** — テーブルテスト `TestResolveFor`。期待値は spec §4.1 の表のとおり:
  - linux, XDG 未設定, home=`/h` → Config `/h/.config/frapto`、Data `/h/.local/share/frapto`、Run `/h/.local/share/frapto/run`
  - linux, `XDG_RUNTIME_DIR=/run/user/1` → Run `/run/user/1/frapto`
  - darwin → Config と Data が `/h/Library/Application Support/Frapto`、Run はその下の `run`
  - windows, `APPDATA=C:\A`, `LOCALAPPDATA=C:\L` → Config `C:\A\Frapto`、Data `C:\L\Frapto`、Run `C:\L\Frapto\run`
  - どの OS でも `FRAPTO_HOME=/x` なら Config `/x/config`、Data `/x/data`、Run `/x/run`
- [ ] **Step 2: 失敗を確認する** — Run: `go test ./internal/paths/` → FAIL
- [ ] **Step 3: `ResolveFor` と `Resolve` を実装する** — windows 用のパス結合には `path/filepath` ではなく、区切り文字 `\` で文字列を結合する（テストをどの OS でも通すため）。
- [ ] **Step 4: 成功を確認する** — PASS
- [ ] **Step 5: コミット** — `git commit -m "relay: per-OS directory resolution"`

---

### Task 3: 設定の型・読み込み・検証・JSON Schema

**Files:**

- Create: `relay/internal/config/types.go`, `load.go`, `schema.go`, `relay/internal/config/cmd/genschema/main.go`, `spec/config.schema.json`
- Test: `relay/internal/config/load_test.go`, `relay/internal/config/testdata/*.toml`

**Interfaces:**

- Produces:
  ```go
  type Config struct {
      Version   int               `toml:"version"`
      Server    Server            `toml:"server"`
      Providers []Provider        `toml:"providers"`
      Routes    []Route           `toml:"routes"`
      Defaults  Defaults          `toml:"defaults"`
      Aliases   map[string]string `toml:"aliases"`
      Policy    Policy            `toml:"policy"`
  }
  type Server   struct{ Listen string; LogBodies bool `toml:"log_bodies"`; AllowedHosts []string `toml:"allowed_hosts"` }
  type Provider struct{ ID, Type, BaseURL, Category string; Keys []string; Headers map[string]string; Fake *FakeSpec }
  type FakeSpec struct{ Script []string `toml:"script"`; Models []string `toml:"models"` }
  type Route    struct{ Name, Category, Strategy string; Targets []Target }
  type Target   struct{ Model string; Provider string }
  type Defaults struct{ Chat, Search, Image, Video string }
  type Policy   struct{ Cooldown429Base, CooldownMax, TTFTTimeout, StreamIdleTimeout, ConnectTimeout, RequestDeadline Duration }
  type Duration struct{ time.Duration }   // TOML の "30s" 形式を読み書きする
  func Parse(data []byte) (*Config, error)   // パース → ApplyDefaults → Validate
  func Load(path string) (*Config, error)
  func (c *Config) Validate() error          // 全エラーを errors.Join で返す
  func (c *Config) Provider(id string) (*Provider, bool)
  func (c *Config) Route(name string) (*Route, bool)
  func Schema() ([]byte, error)              // invopop/jsonschema で生成、インデント 2
  ```
- 1a で受け付ける `Provider.Type`: `openai-compat`, `fake`。`Category` のデフォルトは `chat`。`Route.Strategy` のデフォルトは `priority`（1a では `priority` 以外を検証エラーにし、メッセージに「1b で対応予定」と書く）。

- [ ] **Step 1: 失敗するテストを書く** — `load_test.go`:
  - `TestParseSpecExample`: spec §4.5 の例（`gemini` / `claude` / `tavily` を除き、type を 1a 対応のものにした版）を `testdata/example.toml` に置き、パース結果のルート `fast` のターゲット数が 2 であることなどを確認する。
  - `TestApplyDefaults`: `[policy]` が空でも `Cooldown429Base == 30*time.Second`、`CooldownMax == 10*time.Minute`、`TTFTTimeout == 30s`、`StreamIdleTimeout == 60s`、`ConnectTimeout == 10s`、`RequestDeadline == 10m`。`Server.Listen == "127.0.0.1:4141"`。
  - `TestValidateRejects`（テーブルテスト。各ケースでエラー文字列にその語句が含まれること）:
    - キーが平文 `"gsk_abc"` → `"providers[0].keys[0]: must be keychain:, env: or file:"`
    - 重複したプロバイダー ID → `"duplicate provider id"`
    - ターゲット `nope/x` の `nope` が未定義 → `"unknown provider \"nope\""`
    - ターゲットの model に `/` が無い → `"must be provider/model"`
    - `version = 2` → `"unsupported config version 2"`
    - `defaults.chat` が存在しないルート → `"defaults.chat: unknown route"`
    - `type = "anthropic"` → `"not supported yet"`
- [ ] **Step 2: 失敗を確認する** — FAIL
- [ ] **Step 3: 実装する** — `Duration` には `UnmarshalText` / `MarshalText` を実装する。`version` が 0（未記入）なら 1 とみなす。
- [ ] **Step 4: スキーマを生成する** — `genschema/main.go` は `config.Schema()` を標準出力へ書く。`go run ./internal/config/cmd/genschema > ../spec/config.schema.json` を実行する。CI に「再生成して `git diff --exit-code spec/` が通ること」を追加する。テスト `TestSchemaUpToDate`: `Schema()` の出力が `../../../spec/config.schema.json` の内容と一致すること。
- [ ] **Step 5: 成功を確認する** — PASS
- [ ] **Step 6: コミット** — `git commit -m "relay: config types, validation, JSON schema"`

---

### Task 4: 現行設定の保持とホットリロード

**Files:**

- Create: `relay/internal/config/store.go`, `relay/internal/config/watch.go`
- Test: `relay/internal/config/watch_test.go`

**Interfaces:**

- Consumes: `config.Load`
- Produces:
  ```go
  type Store struct{ /* atomic.Pointer[Config] */ }
  func NewStore(c *Config) *Store
  func (s *Store) Current() *Config
  func (s *Store) Swap(c *Config)
  func Watch(ctx context.Context, path string, s *Store, log *slog.Logger, onReload func(*Config, error)) error
  ```
- `Watch` はファイルではなく親ディレクトリを監視する（エディターの「一時ファイル → rename」による保存に対応するため）。対象ファイル名のイベントだけを処理し、200ms のデバウンスを入れる。

- [ ] **Step 1: 失敗するテストを書く**
  - `TestWatcherReloadsValidChange`: 一時ディレクトリに有効な設定を書き、`Watch` を起動 → ルートを 1 つ追加した設定で上書き → 2 秒以内に `s.Current().Route("new")` が見つかる。`onReload` が `err == nil` で呼ばれる。
  - `TestWatcherKeepsOldConfigOnInvalidFile`: 壊れた TOML（`version = `）で上書き → `onReload` が `err != nil` で呼ばれ、`s.Current()` は以前と同じポインタのまま。
  - `TestWatcherHandlesRenameSave`: 一時ファイルに書いてから `os.Rename` で置き換えても、リロードされる。
- [ ] **Step 2: 失敗を確認する** — FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — Run: `go test -race ./internal/config/` → PASS
- [ ] **Step 5: コミット** — `git commit -m "relay: config store and hot reload"`

---

### Task 5: 秘密情報の参照解決

**Files:**

- Create: `relay/internal/secrets/secrets.go`, `keychain.go`, `file.go`
- Test: `relay/internal/secrets/secrets_test.go`

**Interfaces:**

- Produces:
  ```go
  const KeychainService = "frapto"
  type Ref struct{ Scheme, Name string }           // Scheme: "keychain" | "env" | "file"
  func ParseRef(s string) (Ref, error)
  type Secret struct{ Ref Ref; Value string }
  func (s Secret) Masked() string                  // 先頭 4 文字 + "…" + 末尾 4 文字。8 文字以下なら "****"
  func (s Secret) String() string                  // Masked() と同じ（誤ってログに出しても漏れないように）
  type Resolver struct{ Env func(string) string; SecretsFile string }
  func (r *Resolver) Resolve(ref Ref) (Secret, error)
  func (r *Resolver) Store(name, value string) (Ref, error)  // キーチェーンへ保存。使えなければ secrets.toml（0600）にフォールバックし、Ref{Scheme:"keychain"} を返す
  func (r *Resolver) Delete(name string) error
  func (r *Resolver) List() ([]string, error)      // 保存されているキー名の一覧
  ```
- キーチェーンには `go-keyring` を使う。キーチェーンが使えない場合（`keyring.ErrUnsupportedPlatform`、または Secret Service への接続エラー）は `secrets.toml` を読み書きし、`slog.Warn` で「平文で保存している」ことを 1 回だけ出す（spec §4.6）。キー名の一覧はキーチェーンからは取れないので、`secrets.toml` 内の `[index]` に名前だけを記録する。`keychain:` の解決順は「キーチェーン → `secrets.toml`」。
- `file:` は指定ファイルの中身から前後の空白を除いたものを値にする。

- [ ] **Step 1: 失敗するテストを書く**（`keyring.MockInit()` を使う）
  - `TestParseRef`: `"env:GROQ"` → `{env, GROQ}`。`"keychain:"` → エラー。`"sk-123"` → エラー。
  - `TestResolveEnv`、`TestResolveFile`（末尾の改行を除去する）、`TestResolveKeychainRoundTrip`（Store → Resolve → Delete → Resolve がエラー）
  - `TestFallbackFileWhenKeychainUnavailable`: `keyring.MockInitWithError(keyring.ErrUnsupportedPlatform)` の状態で Store → `secrets.toml` が作られ、パーミッションが `0600`、Resolve で値が取れる。
  - `TestMaskedNeverLeaks`: `fmt.Sprintf("%v", secret)` に生の値が含まれない。
- [ ] **Step 2: 失敗を確認する** — FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — PASS
- [ ] **Step 5: コミット** — `git commit -m "relay: secret refs (env, keychain, file fallback)"`

---

### Task 6: IR・アダプターのインターフェース・openai-compat アダプター

**Files:**

- Create: `relay/internal/ir/chat.go`, `relay/internal/ir/stream.go`, `relay/internal/adapters/chat/adapter.go`, `registry.go`, `openaicompat/openaicompat.go`, `classify.go`, `sse.go`
- Test: `relay/internal/ir/chat_test.go`, `relay/internal/adapters/chat/openaicompat/openaicompat_test.go`, `classify_test.go`

**Interfaces:**

- Consumes: `config.Provider`, `config.Policy`, `secrets.Secret`
- Produces:
  ```go
  // ir
  type ChatRequest struct {
      Model    string                      `json:"model"`
      Messages []json.RawMessage           `json:"messages"`
      Stream   bool                        `json:"stream,omitempty"`
      Tools    json.RawMessage             `json:"tools,omitempty"`
      Extra    map[string]json.RawMessage  `json:"-"`   // 未知フィールドを保持してそのまま転送する
  }
  func (r *ChatRequest) UnmarshalJSON([]byte) error
  func (r ChatRequest) MarshalJSON() ([]byte, error)
  func (r ChatRequest) WithModel(m string) ChatRequest
  type ChatResponse struct{ Raw json.RawMessage; Usage *Usage }  // 上流の本文。model は書き換え済み
  type Usage struct{ PromptTokens, CompletionTokens int }
  type Chunk struct{ Data []byte }     // SSE の data 行 1 つ分（"[DONE]" は含めない）
  type ChunkStream interface {
      Next(ctx context.Context) (Chunk, error)   // 正常終了は io.EOF
      Close() error
  }

  // adapters/chat
  type ErrClass string
  const (
      ClassRateLimited ErrClass = "rate_limited"
      ClassAuth ErrClass = "auth"
      ClassServer ErrClass = "server"
      ClassTimeout ErrClass = "timeout"
      ClassContextLength ErrClass = "context_length"
      ClassBadRequest ErrClass = "bad_request"
  )
  type UpstreamError struct {
      Class      ErrClass
      Status     int
      RetryAfter string   // ヘッダーの生の値。解釈は health が行う
      Message    string   // 上流のエラーメッセージ（最大 500 文字に切り詰め）
  }
  func (e *UpstreamError) Error() string
  type Target struct{ Provider *config.Provider; Model string }  // Model は provider 接頭辞を除いたもの
  type Adapter interface {
      Chat(ctx context.Context, t Target, key secrets.Secret, req ir.ChatRequest) (*ir.ChatResponse, error)
      ChatStream(ctx context.Context, t Target, key secrets.Secret, req ir.ChatRequest) (ir.ChunkStream, error)
  }
  type Registry struct{ /* type 名 → Adapter */ }
  func NewRegistry(p config.Policy) *Registry   // openai-compat を登録（fake は Task 8 で追加）
  func (r *Registry) Register(providerType string, a Adapter)
  func (r *Registry) For(providerType string) (Adapter, bool)
  ```
- `ChatStream` は**最初のチャンクを受け取ってから返る**。最初のチャンクまでに `TTFTTimeout` を超えたら `ClassTimeout`、最初のチャンクの前に EOF なら `ClassServer` を返す。返したストリームは、読み取りの間隔が `StreamIdleTimeout` を超えたらエラーを返す。
- 上流へのリクエストは `Authorization: Bearer <key>` と `Provider.Headers` を付けて `BaseURL + "/chat/completions"` に送る。キーが無いプロバイダー（Ollama）では Authorization を付けない。
- 分類規則（spec §5.6 のうち 1a 分）: 429 → rate_limited。401・403 → auth。500・502・503・504・529 → server。400 で本文に `context_length` / `maximum context length` / `too many tokens` のどれかを含む → context_length。それ以外の 4xx → bad_request。接続エラー・接続タイムアウト → timeout。

- [ ] **Step 1: 失敗するテストを書く**
  - `TestChatRequestPreservesUnknownFields`: `{"model":"a","messages":[],"temperature":0.2,"foo":{"x":1}}` → `WithModel("b")` → Marshal した結果に `"temperature":0.2` と `"foo":{"x":1}` があり、model が `"b"`。
  - `classify_test.go` `TestClassify`: 上の規則を表にしたテーブルテスト。
  - `openaicompat_test.go`（httptest で上流を立てる）:
    - `TestChatSendsAuthAndRewritesModel`: 上流が受け取った Authorization が `Bearer k1`、body の model が `llama`（接頭辞なし）。
    - `TestChatNoAuthHeaderWithoutKey`
    - `TestStreamYieldsChunksUntilDone`: 上流が `data: {..}\n\n` を 3 回 → `data: [DONE]` → Next が 3 回 Chunk を返し、4 回目は `io.EOF`。
    - `TestStreamTTFTTimeout`: TTFT=100ms、上流が 300ms 待つ → `ClassTimeout`。
    - `TestStreamEOFBeforeFirstChunkIsServerError`
    - `TestStreamIdleTimeout`: 1 チャンク後に止まる、Idle=100ms → Next がエラー。
    - `TestStream429ReturnsRetryAfter`: 上流が 429 + `Retry-After: 7` → `UpstreamError{Class: rate_limited, RetryAfter: "7"}`。
- [ ] **Step 2: 失敗を確認する** — FAIL
- [ ] **Step 3: 実装する** — SSE の読み取りは `bufio.Reader` で行単位に読み、空行でイベントを区切る。`data:` 行を連結したものを 1 チャンクとし、`:` で始まるコメント行は無視する。1 行の上限は 1 MiB【計画時の判断】。
- [ ] **Step 4: 成功を確認する** — Run: `go test -race ./internal/ir/ ./internal/adapters/...` → PASS
- [ ] **Step 5: コミット** — `git commit -m "relay: IR, adapter interface, openai-compat adapter"`

---

### Task 7: キー単位のクールダウン

**Files:**

- Create: `relay/internal/health/cooldown.go`
- Test: `relay/internal/health/cooldown_test.go`

**Interfaces:**

- Consumes: `config.Policy`, `chat.ErrClass`
- Produces:
  ```go
  type KeyID string                                   // "<providerID>/<keyRef文字列>"
  type State string                                   // "ok" | "cooling" | "invalid"
  type Tracker struct{ /* mutex, map, now func() time.Time */ }
  func NewTracker(p config.Policy, now func() time.Time) *Tracker
  func (t *Tracker) Available(k KeyID) bool
  func (t *Tracker) State(k KeyID) (State, time.Time)  // cooling の場合は終了時刻
  func (t *Tracker) ReportSuccess(k KeyID)             // 連続失敗回数をリセットし ok に戻す
  func (t *Tracker) ReportFailure(k KeyID, e *chat.UpstreamError)
  func (t *Tracker) SetPolicy(p config.Policy)         // ホットリロード用
  ```
- `rate_limited`: `Retry-After` があれば（秒数または HTTP-date）その値。無ければ `base × 2^(連続回数-1)`。どちらも `CooldownMax` で頭打ち。`auth`: `invalid`（1a では自動では戻らない。プロセスの再起動か設定の再読み込みでリセットする）。その他の分類: キーの状態は変えない。

- [ ] **Step 1: 失敗するテストを書く**（偽の時計を使う）
  - `TestCooldownExponential`: 連続 3 回の 429（Retry-After なし）→ 終了時刻がそれぞれ +30s、+60s、+120s。
  - `TestCooldownRetryAfterSeconds`: `"7"` → +7s。
  - `TestCooldownRetryAfterHTTPDate`: now+90s の HTTP-date → +90s。
  - `TestCooldownCapped`: `"99999"` → +10m。
  - `TestCooldownExpires`: 時計を進めると `Available` が true に戻る。
  - `TestSuccessResetsBackoff`: 429 → 成功 → 429 の場合、2 回目は +30s。
  - `TestAuthMarksInvalid`、`TestServerErrorDoesNotCoolKey`
- [ ] **Step 2: 失敗を確認する** — FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — Run: `go test -race ./internal/health/` → PASS
- [ ] **Step 5: コミット** — `git commit -m "relay: per-key cooldown tracker"`

---

### Task 8: fake アダプターとルーター（モデル解決・試行ループ）

**Files:**

- Create: `relay/internal/adapters/chat/fake/fake.go`, `relay/internal/router/resolve.go`, `plan.go`, `router.go`
- Test: `relay/internal/adapters/chat/fake/fake_test.go`, `relay/internal/router/resolve_test.go`, `router_test.go`

**Interfaces:**

- Consumes: Task 3〜7 のすべて
- Produces:
  ```go
  // fake: Provider.Fake.Script の各要素を、呼び出しごとに先頭から順に消費する（最後の要素は繰り返す）
  //   "ok"            → 正常応答（本文 "fake response from <model>"。ストリームなら 3 チャンク）
  //   "429" / "429:<retry-after>" / "401" / "500" / "400" / "400:context_length"
  //   "ttft:<duration>"   → 最初のチャンクまで指定時間待つ
  //   "drop:<n>"          → n チャンク送った後に接続切断
  // fake は provider ID ごとに呼び出し回数を数える

  // router
  type Resolution struct {
      Route      *config.Route   // 直接指定の場合は nil
      Targets    []config.Target
      AllowFallback bool
  }
  func Resolve(c *config.Config, model string) (Resolution, error)  // spec §5.2
  var ErrUnknownModel = errors.New("unknown model or route")

  type Attempt struct {
      Target   string          // "groq/llama-3.3-70b-versatile"
      KeyName  string          // Ref の Name（値ではない）
      Class    chat.ErrClass   // 成功時は ""
      Duration time.Duration
  }
  type Result struct {
      Route    string          // ルート名。直接指定なら ""
      Target   string          // 最終的に成功したターゲット
      Attempts []Attempt
      Response *ir.ChatResponse   // 非ストリーム
      Stream   ir.ChunkStream     // ストリーム（最初のチャンクは取得済み）
  }
  type AllFailedError struct{ Attempts []Attempt; Last *chat.UpstreamError }
  type Router struct{ /* Store, Registry, Resolver, Tracker */ }
  func New(s *config.Store, reg *chat.Registry, res *secrets.Resolver, tr *health.Tracker, log *slog.Logger) *Router
  func (r *Router) Do(ctx context.Context, req ir.ChatRequest) (*Result, error)
  ```
- **解決規則**（spec §5.2）: 空文字または `frapto/auto` → `defaults.chat` のルート。`route:<name>` → そのルート。`aliases` に一致 → 展開してから再解決する（1 段だけ）。`/` を含まず、ルート名に一致 → そのルート。`<provider>/<model>` → 直接指定（`AllowFallback=false`）。末尾が `!fallback` → 直接指定のターゲットの後ろに `defaults.chat` のターゲットを連結する（重複は除く）。
- **試行順**（`plan.go`）: ターゲットはルートの順。各ターゲットについて、キーを `Available` なものから順に並べ、ラウンドロビンの開始位置をターゲットごとに 1 つずつずらす。使えるキーが 0 のターゲットは、全体の末尾に回す（spec §5.5「後回し、完全には除外しない」）。末尾に回したターゲットでは、クールダウン中のキーも試す。`keys` が空のプロバイダー（Ollama や fake）は、空の `Secret` で 1 回だけ試す。テストでキーが必要な場合は `env:` 参照と `Resolver.Env` の差し替えを使う。
- **試行ループ**（spec §5.6 の 1a 分）:
  - `rate_limited` / `auth` → Tracker に報告し、同じターゲットの次のキーへ。キーが尽きたら次のターゲットへ。
  - `server` / `timeout` → 同じターゲットの残りのキーは飛ばして、次のターゲットへ。
  - `context_length` → 次のターゲットへ。
  - `bad_request` → 直ちに `AllFailedError` を返す（フォールバックしない）。
  - ctx のキャンセル、または `RequestDeadline` 超過 → 打ち切る。
  - `AllowFallback=false` の場合は、そのターゲットのキーの切り替えだけを行う。

- [ ] **Step 1: 失敗するテストを書く**
  - `fake_test.go` `TestFakeScriptSequence`: script `["429:5","ok"]` → 1 回目は `UpstreamError{rate_limited, RetryAfter:"5"}`、2 回目と 3 回目は成功。
  - `resolve_test.go` `TestResolve`: 上の解決規則をすべて表にしたもの。`"nope"` → `ErrUnknownModel`。
  - `router_test.go`（fake プロバイダー `a`、`b`、`c` を使う）:
    - `TestFallbackOn429`: a=`["429"]`、b=`["ok"]` → `Target == "b/m"`、Attempts の Class が `[rate_limited, ""]`。
    - `TestTriesNextKeyBeforeNextTarget`: a にキー 2 つ。1 回目だけ 429 → a の 2 本目のキーで成功する。
    - `TestServerErrorSkipsRemainingKeys`: a にキー 2 つで `["500"]` → a は 1 回だけ試され、b で成功。
    - `TestBadRequestDoesNotFallback`: a=`["400"]` → `AllFailedError`、b の呼び出し回数は 0。
    - `TestContextLengthFallsBack`
    - `TestDirectModelNoFallback`: model=`a/m`、a=`["500"]` → `AllFailedError`、b の呼び出し回数は 0。
    - `TestBangFallback`: model=`a/m!fallback` → b で成功。
    - `TestCoolingTargetTriedLast`: a のキーをクールダウン中にする → 試行順が b、a になる。
    - `TestFallbackOnEmptyStream`: a が stream で EOF（最初のチャンクの前）→ b で成功。
    - `TestTTFTFallback`: a=`["ttft:500ms"]`、TTFT=100ms → b で成功。
    - `TestAllFailedListsAttempts`: すべて 500 → `AllFailedError.Attempts` が 3 件。
- [ ] **Step 2: 失敗を確認する** — FAIL
- [ ] **Step 3: fake アダプターを実装し、`NewRegistry` の中で `Register("fake", …)` する**
- [ ] **Step 4: `Resolve`、試行順の組み立て、`Router.Do` を実装する** — ログは `slog.Info("attempt", "target", …, "key", keyName, "class", …)`。キーの値は絶対に出さない。
- [ ] **Step 5: 成功を確認する** — Run: `go test -race ./internal/router/ ./internal/adapters/...` → PASS
- [ ] **Step 6: コミット** — `git commit -m "relay: fake adapter and router with fallback"`

---

### Task 9: HTTP サーバー（認証・Host 検証・チャット・モデル一覧）

**Files:**

- Create: `relay/internal/server/server.go`, `middleware.go`, `chat.go`, `models.go`, `health.go`, `sse.go`
- Test: `relay/internal/server/server_test.go`, `chat_test.go`

**Interfaces:**

- Consumes: `router.Router`, `router.Result`, `router.AllFailedError`, `config.Store`
- Produces:
  ```go
  type Options struct{ Token string; Port int; Store *config.Store; Router *router.Router; Log *slog.Logger }
  func New(o Options) http.Handler
  ```
- **ミドルウェア**（spec §4.4）:
  - Host 検証: `127.0.0.1:<Port>`、`localhost:<Port>`、`[::1]:<Port>`、`server.allowed_hosts` 以外 → 403 `{"error":{"type":"forbidden_host"}}`
  - Origin ヘッダーがある場合: `tauri://localhost`、`http://tauri.localhost` 以外 → 403。許可した Origin にだけ CORS ヘッダーを返す。
  - Bearer 認証: 不一致なら 401 `{"error":{"type":"unauthorized","message":"missing or invalid token"}}`。比較には `subtle.ConstantTimeCompare` を使う。`GET /admin/v1/health` だけは認証不要で、`{"status":"ok","version":"<v>"}` だけを返す。
  - 本文は 32 MiB まで（`http.MaxBytesReader`）。
- **`POST /v1/chat/completions`**:
  - 非ストリーム: 200 で上流の本文をそのまま返す。ただし、上流の本文に `"frapto":{"route","target","attempts"}` を追加する。
  - ストリーム: `Router.Do` が返ってから（＝最初のチャンクが確定してから）ヘッダーを書く。`Content-Type: text/event-stream`。各チャンクを `data: <json>\n\n` で書き出して flush し、最後に `data: [DONE]\n\n` を書く。ストリームの途中でエラーになった場合は `data: {"error":{"type":"upstream_stream_error","message":…},"frapto":{"partial":true}}\n\n` を書いて終了する（spec §5.7）。
  - 両方共通のヘッダー: `X-Frapto-Request-Id`（`req_` + ULID）、`X-Frapto-Route`、`X-Frapto-Target`、`X-Frapto-Attempts`。フォールバックが起きた場合は、`X-Frapto-Fallback-Reason: <最初に失敗したプロバイダー>:<class>` を付ける（spec §5.1）。
  - エラー時: `ErrUnknownModel` → 404 `model_not_found`。`AllFailedError` で最後が bad_request → 400（上流のメッセージを付ける）。それ以外の `AllFailedError` → 503 `all_targets_failed`、本文の `attempts` に各試行の target・class を列挙する。
- **`GET /v1/models`**: OpenAI 形式の `{"object":"list","data":[{"id":…,"object":"model","owned_by":…}]}`。中身は、全ルートを `route:<name>`（owned_by `frapto`）として、さらに各ルートのターゲットに出てくる `provider/model` を重複なしで（owned_by は provider ID）。fake プロバイダーの場合は `Fake.Models` も含める。

- [ ] **Step 1: 失敗するテストを書く**（`httptest.NewServer` と、fake プロバイダーを使った実際の Router を使う）
  - `TestRejectsBadHost`: Host が `evil.com:4141` → 403
  - `TestRejectsForeignOrigin`: Origin `https://evil.com` → 403
  - `TestRequiresToken` → 401。`TestHealthNoAuth` → 200 で、本文のキーが `status` と `version` だけであること。
  - `TestChatNonStreamAddsFraptoField`: a=`["429"]`、b=`["ok"]` → 200。ヘッダー `X-Frapto-Target: b/m`、`X-Frapto-Attempts: 2`、`X-Frapto-Fallback-Reason: a:rate_limited`。本文の `frapto.target == "b/m"`。
  - `TestChatStreamSSE`: 3 つの data イベントの後に `[DONE]` が来ること。
  - `TestChatStreamMidStreamError`: a=`["drop:1"]` → 1 チャンクの後に `upstream_stream_error` イベントが来て、`[DONE]` は来ない。b は呼ばれない。
  - `TestStreamClientDisconnectCancelsUpstream`: 上流側の httptest ハンドラーが `r.Context().Done()` を観測したら、チャネルに通知する。クライアントが最初のチャンクを受け取った後にリクエストをキャンセル → 1 秒以内に通知が届く。`goleak.VerifyNone(t)` が通る。
  - `TestAllFailed503`、`TestUnknownModel404`、`TestBadRequestPassthrough400`
  - `TestModelsList`: `route:fast`、`a/m`、`b/m` が含まれる。
  - `TestBodyTooLarge`: 33 MiB の本文 → 413
- [ ] **Step 2: 失敗を確認する** — FAIL
- [ ] **Step 3: 実装する** — ルーターには chi を使う。ULID は `oklog/ulid/v2`。
- [ ] **Step 4: 成功を確認する** — Run: `go test -race ./internal/server/` → PASS
- [ ] **Step 5: コミット** — `git commit -m "relay: HTTP server with auth, SSE streaming, models"`

---

### Task 10: ディスカバリ・ロック・トークン・ポート選択

**Files:**

- Create: `relay/internal/discovery/discovery.go`, `lock.go`, `token.go`, `listen.go`
- Test: `relay/internal/discovery/discovery_test.go`

**Interfaces:**

- Consumes: `paths.Dirs`
- Produces:
  ```go
  type Info struct {
      Version int `json:"version"`; PID int `json:"pid"`; BaseURL string `json:"base_url"`
      Token string `json:"token"`; RelayVersion string `json:"relay_version"`
      Mode string `json:"mode"`; StartedAt time.Time `json:"started_at"`
  }
  func NewToken() (string, error)                    // "frl_" + base62（crypto/rand の 32 バイト）
  func Write(path string, i Info) error              // 一時ファイル → rename、0600
  func Read(path string) (Info, error)
  func Discover(ctx context.Context, path string, client *http.Client) (Info, error)  // pid の生存確認 + /admin/v1/health
  var ErrNotRunning = errors.New("relay is not running")
  type Lock struct{ /* gofrs/flock */ }
  func AcquireLock(path string) (*Lock, error)       // 取れなければ ErrAlreadyRunning
  var ErrAlreadyRunning = errors.New("another relay instance is running")
  func (l *Lock) Release() error
  func Listen(addr string) (net.Listener, error)     // ポート 4141 が使用中なら 4142〜4150 を試す。明示指定したポートが 4141 以外なら、そのポートだけを試す
  ```
- 環境変数 `FRAPTO_RELAY_URL` と `FRAPTO_RELAY_TOKEN` の両方がある場合、`Discover` はファイルを読まずにそれを使う（health だけ確認する）。

- [ ] **Step 1: 失敗するテストを書く**
  - `TestTokenFormat`: 正規表現 `^frl_[0-9A-Za-z]{43}$`。2 回生成すると異なる値になる。
  - `TestWriteIsAtomicAnd0600`
  - `TestDiscoverStalePid`: 存在しない pid（`999999`）の Info を書く → `ErrNotRunning`。
  - `TestDiscoverHealthy`: httptest の health と自プロセスの pid → Info が返る。
  - `TestDiscoverEnvOverride`
  - `TestLockExclusive`: 2 回目の `AcquireLock` → `ErrAlreadyRunning`。Release した後なら取れる。
  - `TestListenFallsBackToNextPort`: 4141 を先に占有しておく → `Listen("127.0.0.1:4141")` の結果のアドレスのポートが 4142〜4150 のどれか。（CI で 4141 が使えない場合に備え、テスト用に開始ポートを変えられる内部関数 `listenRange(host string, from, to int)` を用意して、それを空きポートでテストする）
- [ ] **Step 2: 失敗を確認する** — FAIL
- [ ] **Step 3: 実装する** — pid の生存確認は、Unix では `syscall.Kill(pid, 0)`、Windows では `OpenProcess`（ビルドタグでファイルを分ける: `pid_unix.go`、`pid_windows.go`）。
- [ ] **Step 4: 成功を確認する** — Run: `go test -race ./internal/discovery/ && GOOS=windows go vet ./internal/discovery/` → PASS
- [ ] **Step 5: コミット** — `git commit -m "relay: discovery file, instance lock, token, port fallback"`

---

### Task 11: CLI コマンド（serve / status / key / chat / config）

**Files:**

- Create: `relay/internal/cli/serve.go`, `status.go`, `key.go`, `chat.go`, `config.go`
- Test: `relay/internal/cli/cli_test.go`

**Interfaces:**

- Consumes: Task 1〜10 のすべて
- Produces（コマンド体系は spec §5.11 の 1a 分。すべて `--json` 対応）:
  - `serve [--listen ADDR] [--config PATH]`: Dirs.Ensure → 設定ファイルが無ければ最小構成（`version = 1` のみ）を作成 → AcquireLock → Listen → トークン生成 → `discovery.Write`（mode `daemon`）→ Watch 開始 → `http.Server` を起動。SIGINT / SIGTERM で graceful shutdown（10 秒）を行い、`relay.json` を削除してロックを解放する。起動時に `relay.json` が残っていて pid が死んでいれば、そのまま上書きする。
  - `status`: `Discover` → 表示内容は `running  http://127.0.0.1:4141  pid 41234  v0.0.0-dev  up 3m`、または `not running`（この場合は終了コード 1）。
  - `key add <name>`: 端末なら `golang.org/x/term` で非表示入力。パイプなら標準入力の 1 行目を読む。`Resolver.Store` で保存し、`保存しました: keychain:<name>` と表示する（値は表示しない）。
  - `key list`: 名前とマスク表示。`key rm <name>`。
  - `chat [--model M] [--no-stream] <message>`: `Discover` で見つけた Relay に送信し、応答本文と、最後に `via <target> (attempts: N)` を表示する。
  - `config path` / `config validate [PATH]`（エラーを 1 行ずつ表示。エラーがあれば終了コード 1）。
- `serve` の中身は `func RunServe(ctx context.Context, o ServeOptions) error` として切り出し、テストから呼べるようにする。`ServeOptions{ Dirs paths.Dirs; ConfigPath, Listen string; Ready chan<- discovery.Info }`。

- [ ] **Step 1: 失敗するテストを書く**（`FRAPTO_HOME=t.TempDir()`、fake プロバイダーの設定を使う）
  - `TestServeWritesDiscoveryAndShutsDownClean`: `RunServe` を goroutine で起動 → `Ready` を受け取る → `relay.json` が存在する → ctx をキャンセル → `relay.json` が消えて、ロックが再取得できる。
  - `TestServeOverwritesStaleDiscovery`: 事前に死んだ pid の `relay.json` を置いておいても起動できる。
  - `TestServeRefusesSecondInstance`: 2 つ目の `RunServe` が `ErrAlreadyRunning` を返す。
  - `TestChatCommandShowsVia`: serve 中に `chat --model fast hello` を実行 → 出力に `via b/m (attempts: 2)` が含まれる。
  - `TestKeyAddFromStdin`: 標準入力 `sk-test-123456\n` → `key list` の出力に `sk-t…3456` が含まれ、生の値は含まれない（`keyring.MockInit()` を使う）。
  - `TestConfigValidateReportsErrors`: 平文キーを含む設定 → 終了コード 1、出力に `must be keychain:` が含まれる。
- [ ] **Step 2: 失敗を確認する** — FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — Run: `go test -race ./internal/cli/` → PASS
- [ ] **Step 5: コミット** — `git commit -m "relay: serve, status, key, chat, config commands"`

---

### Task 12: E2E テスト・クイックスタート・受け入れ確認

**Files:**

- Create: `relay/test/e2e/e2e_test.go`, `docs/quickstart.md`
- Modify: `README.md`（クイックスタートへのリンクを追加）

**Interfaces:**

- Consumes: ビルドしたバイナリ `frapto-relay`

- [ ] **Step 1: E2E テストを書く** — ビルドタグ `e2e`。`go build -o $TMP/frapto-relay ./cmd/frapto-relay` → `FRAPTO_HOME` を一時ディレクトリにして、fake プロバイダー a=`["429"]`、b=`["ok"]` の設定を置く → `serve` をサブプロセスで起動 → `relay.json` が現れるまで待つ（最大 5 秒）→ 公式の `github.com/openai/openai-go` クライアントで、base_url を Relay に、api_key をトークンにして、ストリーミングのチャットを送る → 内容が `fake response from m` で、レスポンスヘッダーの `X-Frapto-Target` が `b/m` → SIGTERM → 3 秒以内に終了し、`relay.json` が消えていること。（公式 SDK で動くことが、「OpenAI 互換」の受け入れ基準になる）
- [ ] **Step 2: 実行する** — Run: `cd relay && go test -tags e2e ./test/e2e/ -v` → PASS。CI に e2e ジョブを追加する。
- [ ] **Step 3: `docs/quickstart.md` を書く**（英語・日本語）。内容: インストール（1a ではソースから `go install` する）、`key add groq`、Groq → Gemini の設定例（Gemini は OpenAI 互換エンドポイント `https://generativelanguage.googleapis.com/v1beta/openai` を `openai-compat` で使う）、`serve`、`chat`、Open WebUI と Continue の接続方法（URL `http://127.0.0.1:4141/v1`、キーは `relay.json` の token）、利用規約に関する注意（spec §15）。
- [ ] **Step 4: 実キーで手動の受け入れ確認を行う**（spec §13 の 1a 完了条件）— オーナーの Groq と Gemini のキーで、(1) 通常のチャット、(2) Groq のキーをわざと無効にして Gemini へのフォールバック、(3) Open WebUI からの会話、を確認する。結果を PR の説明に書く。キーが用意できない場合は、そのことを報告し、fake での確認結果だけを記録する。
- [ ] **Step 5: 全体を検証する** — Run: `cd relay && go vet ./... && golangci-lint run && go test -race ./... && go test -tags e2e ./test/e2e/` → すべて PASS
- [ ] **Step 6: コミット** — `git commit -m "relay: e2e test with official OpenAI SDK, quickstart docs"`
