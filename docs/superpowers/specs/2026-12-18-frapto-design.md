# Frapto 技術設計書 v0.1

- 作成日: 2026-12-18
- 状態: v0.2（§16 のオーナー決定を反映）
- 対象: Frapto Relay / Frapto Relay Desktop / Frapto CLI / Frapto Desktop

> この設計書は、元の企画書（コンセプトレベル）を実装可能な粒度まで落としたもの。
> 「【判断】」と付いた箇所は設計者（Claude）が決めた点で、オーナーが覆してよい。
> 「【要決定】」はオーナーにしか決められない点で、§16 にまとめてある。

---

## 0. 要約（1分で読む版）

- **中核は Relay エンジン（Go 製・単一バイナリ）だけ**。他の3製品はすべて Relay のクライアントになる。
  - Relay Desktop = Relay エンジン + 管理GUI（Tauri）
  - Frapto CLI = エージェント（TypeScript）。Relay が無ければ **Relay を子プロセスとして自動起動**して単体動作する
  - Frapto Desktop = チャットGUI + CLI エージェントのGUIフロント（Tauri）
- これにより「プロバイダーごとの API 変換コード」は Go 側の1か所にしか存在しない。
- ローカル通信は **OpenAI 互換 HTTP API + 管理用 REST + WebSocket**。接続情報は **ディスカバリファイル**（`relay.json`）で共有する。
- 設定は **TOML 1ファイル**（Relay が唯一の書き手）、秘密情報は **OS キーチェーン**、ログ・利用量は **SQLite**。
- 実装順は Relay → Relay Desktop → CLI → Desktop。Phase 1 は Relay を「自分が毎日使えるレベル」まで仕上げることがゴール。

---

## 1. 目的・ゴール・非ゴール

### 1.1 目的

複数の AI プロバイダー（Chat / Search / 画像 / 動画）を1か所に束ね、レート制限・障害・コストを意識せずに、エージェントやチャットから使えるローカル環境を作る。

### 1.2 ゴール

1. 1つの OpenAI 互換エンドポイントに向けるだけで、既存ツール（Continue, Cline, Open WebUI, 自作スクリプト等）も Frapto のフォールバックの恩恵を受けられる。
2. 429 / 5xx / タイムアウトが起きても、利用者側からはリクエストが失敗せずに続行される（ストリーミング開始前に限る。§5.6）。
3. Search / 画像 / 動画を、Chat と同じ認証・同じ設定・同じログの仕組みで扱える。
4. 非エンジニアでも GUI だけでキー登録 → ルート作成 → テストチャットまで完了できる。
5. エージェント（CLI / Desktop）の操作は、すべて「承認」と「元に戻す」が可能である。

### 1.3 非ゴール（やらないこと）

- クラウドホスティング型のサービス提供（マルチテナント SaaS）。Frapto はローカル / 自前サーバー専用。
- 独自モデルの学習・ホスティング。ローカル LLM は Ollama / LM Studio 等の既存ランタイムに接続するだけ。
- 汎用ワークフローエンジン（n8n 的なノードエディタ）。ルーティングは「順序付きリスト + 条件」に留める。

### 1.4 アンチゴール（技術的に動いても失敗とみなすもの）

- API キーが平文で設定ファイル・ログ・クラッシュレポートに残る。
- AI アシスタントやエージェントが、ユーザーの承認なしに設定・ファイル・システムを変更する。
- ローカルの Relay に、同じ PC 上の任意の Web ページ（ブラウザ）からアクセスできてしまう（DNS リバインディング / CSRF）。
- フォールバックの挙動がブラックボックスで、「なぜそのモデルが使われたか」をログから追えない。

---

## 2. 全体アーキテクチャ

```
 ┌──────────────────────┐   ┌──────────────────────┐   ┌───────────────────────┐
 │ Frapto Desktop       │   │ Frapto CLI           │   │ 既存ツール            │
 │ (Tauri: Chat+Coding) │   │ (Node/TS: Agent TUI) │   │ (OpenAI互換クライアント)│
 │   └─ spawns ─────────┼──▶│ frapto app-server    │   │                       │
 └──────────┬───────────┘   └──────────┬───────────┘   └───────────┬───────────┘
            │ HTTP/WS + Bearer token   │                           │
            ▼                          ▼                           ▼
 ┌────────────────────────────────────────────────────────────────────────────┐
 │ Frapto Relay エンジン (Go, 単一バイナリ `frapto-relay`)                      │
 │  ├─ Public API   : /v1/chat/completions, /v1/models, /v1/images/generations│
 │  ├─ Tool API     : /frapto/v1/search, /frapto/v1/videos, /frapto/v1/jobs    │
 │  ├─ Admin API    : /admin/v1/*  (設定・キー・ログ・ヘルス)                   │
 │  ├─ Router       : ルート解決 → 候補フィルタ → 試行 → フォールバック          │
 │  ├─ Health       : キー/ターゲット単位のクールダウン & サーキットブレーカー   │
 │  ├─ Adapters     : openai-compat / anthropic / gemini / search / image / video│
 │  └─ Store        : config.toml / OS keychain / SQLite                       │
 └───────────────▲────────────────────────────────────────────────────────────┘
                 │ sidecar として同梱・起動
 ┌───────────────┴──────────┐
 │ Frapto Relay Desktop     │
 │ (Tauri: 管理GUI+AI助手)   │
 └──────────────────────────┘
```

### 2.1 中核となる設計判断

| #   | 判断                                                                                                         | 理由                                                                                              | トレードオフ                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| A1  | Relay エンジンは1つの Go バイナリ。Relay CLI と Relay Desktop は同じバイナリを使う                           | 設定互換が自動的に保証される。バグ修正が1か所で済む                                               | Desktop の配布サイズに Go バイナリ分（約20MB）が乗る                                                     |
| A2  | Frapto CLI の「スタンドアロンモード」は、同梱した Relay を**一時モード**で子プロセス起動して実現する【判断】 | TS 側にプロバイダー変換コードを二重実装しない。ツール呼び出し変換の品質が CLI と Relay で一致する | CLI 配布物にプラットフォーム別の Go バイナリを含める必要がある（§14 の optionalDependencies 方式で解決） |
| A3  | Frapto Desktop のコーディング画面は、CLI を `app-server` モード（stdio JSON-RPC）で起動して使う              | エージェントのロジックを1つにする。CLI で直したバグが Desktop にも効く                            | Desktop にも Node ランタイム（または単一バイナリ化した CLI）を同梱する必要がある                         |
| A4  | Relay の内部表現（IR）は OpenAI Chat Completions 形式の上位互換                                              | 事実上の業界標準。多くのクライアントがそのまま使える                                              | Anthropic / Gemini 固有機能（thinking、キャッシュ制御など）は拡張フィールドで運ぶ必要がある              |

---

## 3. リポジトリ構成（モノレポ）【判断】

```
frapto/
├─ relay/                 # Go: Relay エンジン + Relay CLI (cmd/frapto-relay)
│  ├─ cmd/frapto-relay/
│  ├─ internal/
│  │  ├─ server/          # HTTP ルーター, 認証, SSE, WS
│  │  ├─ router/          # ルート解決・フォールバック
│  │  ├─ health/          # クールダウン, サーキットブレーカー
│  │  ├─ ir/              # 内部リクエスト/レスポンス型
│  │  ├─ adapters/
│  │  │  ├─ chat/{openaicompat,anthropic,gemini,fake}/
│  │  │  ├─ search/{tavily,brave,serper}/
│  │  │  ├─ image/{openai,bfl,stability,imagen}/
│  │  │  └─ video/{runway,luma,kling,veo}/
│  │  ├─ catalog/         # モデルカタログ（埋め込み JSON + 同期）
│  │  ├─ config/          # TOML 読み書き, 検証, ホットリロード
│  │  ├─ secrets/         # キーチェーン抽象化
│  │  ├─ store/           # SQLite (ログ, 利用量, ジョブ)
│  │  └─ discovery/       # relay.json の読み書き
│  └─ go.mod
├─ cli/                   # TypeScript: Frapto CLI
│  ├─ packages/agent-core/   # エージェントループ, ツール, 権限, チェックポイント
│  ├─ packages/relay-client/ # Relay への型付きクライアント（自動生成型を使用）
│  └─ packages/cli/          # Ink TUI, exec, app-server
├─ apps/
│  ├─ relay-desktop/      # Tauri 2 + React + TS + Tailwind
│  └─ desktop/            # Tauri 2 + React + TS + Tailwind
├─ packages/ui/           # 2つの Desktop アプリで共有する React コンポーネント
├─ spec/                  # 契約（Single Source of Truth）
│  ├─ admin-api.openapi.yaml
│  ├─ config.schema.json  # Go 構造体から生成し、TS 型も生成
│  └─ app-server.protocol.md
└─ docs/
```

- Go と TS の境界の型は `spec/` から自動生成する（`oapi-codegen` / `openapi-typescript` / `json-schema-to-typescript`）。CI で「生成物が最新か」を検査する。
- JS 側のワークスペースは pnpm。Go は単独モジュール。

---

## 4. 共通基盤

### 4.1 ディレクトリ（OS 標準に従う）

| 用途                               | Linux                                                     | macOS                                   | Windows                      |
| ---------------------------------- | --------------------------------------------------------- | --------------------------------------- | ---------------------------- |
| 設定                               | `$XDG_CONFIG_HOME/frapto/` (`~/.config/frapto`)           | `~/Library/Application Support/Frapto/` | `%APPDATA%\Frapto\`          |
| データ（DB, メディア, セッション） | `$XDG_DATA_HOME/frapto/`                                  | 同上                                    | `%LOCALAPPDATA%\Frapto\`     |
| 実行時（ディスカバリ, ロック）     | `$XDG_RUNTIME_DIR/frapto/`（なければデータ配下の `run/`） | 同上 `run/`                             | `%LOCALAPPDATA%\Frapto\run\` |

`FRAPTO_HOME` 環境変数で全部を1か所に上書きできる（テスト・ポータブル用途）。

### 4.2 ディスカバリ（自動検出）

Relay は起動完了時に `run/relay.json` を **パーミッション 0600** で原子的に書き出す（一時ファイル → rename）。

```json
{
  "version": 1,
  "pid": 41234,
  "base_url": "http://127.0.0.1:4141",
  "token": "frl_9f2c…(32 bytes base62)",
  "relay_version": "0.1.0",
  "mode": "daemon", // daemon | desktop | ephemeral
  "started_at": "2026-12-18T09:00:00Z"
}
```

クライアントの接続手順:

1. 環境変数 `FRAPTO_RELAY_URL` + `FRAPTO_RELAY_TOKEN` があれば最優先で使う（リモートサーバー上の Relay 用）。
2. `relay.json` を読み、`pid` が生きているかを確認して `GET /admin/v1/health` を叩く。
3. 応答がなければ「Relay なし」として扱う（CLI は一時 Relay を起動、Desktop は同梱 Relay の起動を提案）。

**多重起動の防止**: Relay は `run/relay.lock`（OS のファイルロック）を取る。取れなければ既存インスタンスがいるので、`serve` は「すでに起動中」と表示して終了する。Relay Desktop は既存インスタンスがいればそれに**アタッチ**し、自分では起動しない。

### 4.3 ポート

- デフォルト `127.0.0.1:4141`【判断】。使用中なら 4142〜4150 を順に試し、実際のポートを `relay.json` に書く。
- `0.0.0.0` での待ち受けは明示的に `--listen 0.0.0.0:4141` を指定した場合だけ。その場合は TLS か、リバースプロキシの利用を強く警告する。

### 4.4 ローカル認証とブラウザ対策

- すべてのエンドポイントで `Authorization: Bearer <token>` を必須にする（`/admin/v1/health` の生存確認だけは例外で、バージョン以外の情報は返さない）。
- 既存ツール向けに、ユーザーが発行する **クライアント用 API キー**（`frk_…`）も使える。これは設定で発行・失効でき、権限スコープ（`chat`, `tools`, `admin`）を持つ。一時トークンは `admin` 権限を持つ。
- **DNS リバインディング対策**: `Host` ヘッダーが `127.0.0.1:<port>` / `localhost:<port>` / 設定した許可ホスト以外ならリクエストを拒否する。
- **CORS**: デフォルトではすべて拒否する。Tauri アプリの Origin（`tauri://localhost`, `http://tauri.localhost`）だけを許可する。

### 4.5 設定ファイル（`config.toml`）

Relay が**唯一の書き手**。CLI コマンドや GUI は、Relay が起動中なら Admin API 経由で変更する。停止中なら `config.lock` を取ってから直接編集する。

```toml
version = 1

[server]
listen = "127.0.0.1:4141"
log_bodies = false            # プロンプト本文をログに残すか（デフォルト: 残さない）

# ── プロバイダー ──────────────────────────────
[[providers]]
id = "groq"
type = "openai-compat"
base_url = "https://api.groq.com/openai/v1"
keys = ["keychain:groq-main", "keychain:groq-sub"]   # 実値は保存しない

[[providers]]
id = "gemini"
type = "gemini"
keys = ["env:GEMINI_API_KEY"]

[[providers]]
id = "claude"
type = "anthropic"
keys = ["keychain:claude-main"]

[[providers]]
id = "local"
type = "openai-compat"
base_url = "http://127.0.0.1:11434/v1"   # Ollama
keys = []

[[providers]]
id = "tavily"
type = "tavily"
category = "search"
keys = ["keychain:tavily"]

# ── ルート（フォールバック連鎖） ────────────────
[[routes]]
name = "fast"
category = "chat"
strategy = "priority"         # priority | round-robin | lowest-latency | lowest-cost
targets = [
  { model = "groq/llama-3.3-70b-versatile" },
  { model = "gemini/gemini-2.5-flash" },
  { model = "local/qwen2.5-coder:14b", only_if = "offline" },
]

[[routes]]
name = "coding"
category = "chat"
targets = [
  { model = "claude/claude-sonnet-latest", max_daily_usd = 5.0 },
  { model = "gemini/gemini-2.5-pro" },
  { model = "groq/llama-3.3-70b-versatile" },
]

[[routes]]
name = "search"
category = "search"
targets = [{ provider = "tavily" }, { provider = "brave" }]

[defaults]
chat = "fast"                 # model 指定が "frapto/auto" のときに使うルート
search = "search"
image = "image"
video = "video"

[policy]
cooldown_429_base = "30s"
cooldown_max = "10m"
breaker_failures = 5
breaker_window = "60s"
breaker_open = "60s"
ttft_timeout = "30s"          # 最初のトークンまでの待ち時間
stream_idle_timeout = "60s"
```

- **秘密情報の参照形式**: `keychain:<name>` / `env:<VAR>` / `file:<path>`。平文の値は設定として**受け付けない**（検証エラーにする）。
- **スキーマ**: Go 構造体を正とし、`spec/config.schema.json` を生成する。GUI のフォーム生成と TS 型はここから作る。
- **ホットリロード**: fsnotify でファイル変更を検知 → 検証 → 成功したら新しい設定へアトミックに切り替える。処理中のリクエストは古い設定のまま完了させる。検証に失敗したら旧設定を維持し、エラーをイベントで通知する。
- **マイグレーション**: `version` が古ければ起動時に変換し、`config.toml.bak.<n>` を残す。

### 4.6 秘密情報の保存

- 優先順は `env` > OS キーチェーン > フォールバックファイル。
- キーチェーンは `github.com/zalando/go-keyring` を使う（macOS Keychain / Windows Credential Manager / Linux Secret Service）。
- ヘッドレス Linux など Secret Service が無い環境では、`secrets.toml`（0600）に保存する。**暗号化されていないことを明示的に警告**し、本番サーバーでは `env:` の使用を推奨する（機械固有の鍵で「暗号化風」にしても実質的な防御にならないため、正直に平文扱いとする）。
- Admin API はキーの値を**絶対に返さない**。返すのは `sk-…abcd` のようなマスク表示と状態だけ。

### 4.7 データストア（SQLite）

- ドライバーは `modernc.org/sqlite`（純 Go、CGO 不要）。全 OS 向けのクロスコンパイルを容易にするため【判断】。
- WAL モード。書き込みは単一の writer goroutine にキューイングする。

| テーブル      | 内容                                                                                                         | 保持期間          |
| ------------- | ------------------------------------------------------------------------------------------------------------ | ----------------- |
| `requests`    | id, 受信時刻, クライアント, ルート, 最終ターゲット, ステータス, レイテンシ, TTFT, 入出力トークン, 推定コスト | 30日（設定可）    |
| `attempts`    | request_id, 試行順, ターゲット, キー ID, 結果分類, エラー要約, 所要時間                                      | `requests` と同じ |
| `key_state`   | key_ref, 状態（ok / cooling / invalid / disabled）, クールダウン終了時刻, 直近エラー                         | 永続              |
| `usage_daily` | 日付, プロバイダー, モデル, トークン, コスト                                                                 | 永続              |
| `models`      | プロバイダー, モデル ID, 同期時刻, カタログとのマージ結果                                                    | 永続              |
| `jobs`        | 非同期ジョブ（動画・一部の画像）の状態, 結果ファイル                                                         | 7日               |
| `bodies`      | （`log_bodies=true` のときだけ）リクエスト・レスポンス本文                                                   | 3日               |

---

## 5. Frapto Relay（エンジン + CLI 版）

### 5.1 公開 API（クライアント向け）

| メソッド | パス                     | 互換性    | 備考                                                                                     |
| -------- | ------------------------ | --------- | ---------------------------------------------------------------------------------------- |
| POST     | `/v1/chat/completions`   | OpenAI    | `stream`, `tools`, `tool_choice`, `response_format`, 画像入力に対応                      |
| GET      | `/v1/models`             | OpenAI    | ルート名（`route:fast`）と、`provider/model` 形式の実モデルを列挙                        |
| POST     | `/v1/images/generations` | OpenAI    | 同期で返せないプロバイダーは、Relay 内部でポーリングして待つ（上限 120 秒）              |
| POST     | `/v1/messages`           | Anthropic | **Phase 1b**。Claude Code 等の Anthropic 形式クライアントを Relay に向けられるようにする |
| POST     | `/frapto/v1/search`      | 独自      | §5.9                                                                                     |
| POST     | `/frapto/v1/videos`      | 独自      | 非同期。`job_id` を返す                                                                  |
| GET      | `/frapto/v1/jobs/{id}`   | 独自      | ジョブ状態・結果 URL                                                                     |
| GET      | `/frapto/v1/files/{id}`  | 独自      | 生成メディアの配信（トークン必須）                                                       |

レスポンスヘッダーで経路を必ず開示する（アンチゴール「ブラックボックス化」への対策）:

```
X-Frapto-Request-Id: req_01J…
X-Frapto-Route: fast
X-Frapto-Target: gemini/gemini-2.5-flash
X-Frapto-Attempts: 2
X-Frapto-Fallback-Reason: groq:rate_limited
```

非ストリーミングでは、レスポンス JSON にも `frapto` 拡張フィールドとして同じ情報を入れる。

### 5.2 `model` フィールドの解決規則

| 指定                                    | 意味                                                                                      |
| --------------------------------------- | ----------------------------------------------------------------------------------------- |
| `frapto/auto` または省略                | `[defaults].chat` のルート                                                                |
| `fast` / `route:fast`                   | 名前付きルート（ルート名とモデル名が衝突した場合は `route:` 付きが必須）                  |
| `groq/llama-3.3-70b-versatile`          | 直接指定。**フォールバックなし**（同じプロバイダー内でのキーの切り替えだけ行う）          |
| `groq/llama-3.3-70b-versatile!fallback` | 直接指定 + `[defaults].chat` をフォールバック先にする                                     |
| エイリアス                              | 設定の `[aliases] gpt-4o = "route:coding"` で、既存ツールが送ってくるモデル名を読み替える |

### 5.3 内部表現（IR）

OpenAI Chat Completions のリクエスト・レスポンス型をベースに、次を拡張したもの:

- `content` パーツ: `text` / `image_url`（data URL 可）/ `input_audio` / `file`
- `reasoning`（thinking 系の出力を運ぶ。Anthropic の thinking、Gemini の thought をここに正規化する）
- `cache_control` ヒント（Anthropic のプロンプトキャッシュ用。他プロバイダーでは無視する）
- `x_frapto`: ルート指定の上書き、タイムアウトの上書き、`no_fallback` 等のリクエスト単位オプション

### 5.4 アダプター

```go
type ChatAdapter interface {
    Type() string
    ListModels(ctx context.Context, p ProviderConfig, key Secret) ([]ModelInfo, error)
    Chat(ctx context.Context, t Target, key Secret, req *ir.ChatRequest) (*ir.ChatResponse, error)
    ChatStream(ctx context.Context, t Target, key Secret, req *ir.ChatRequest) (ir.ChunkStream, error)
    Classify(resp *http.Response, err error) ErrClass   // §5.6 の分類
}
```

Phase 1 で実装するアダプター:

1. **openai-compat**: OpenAI, Groq, OpenRouter, DeepSeek, Mistral, Together, Fireworks, Ollama, LM Studio, vLLM。`base_url` とヘッダー差分だけで対応する。プロバイダーごとの癖（`max_tokens` と `max_completion_tokens` の違い、`tool_choice` の未対応など）は「quirks」テーブルで吸収する。
2. **anthropic**: Messages API。変換点は、system の分離、`tool_use` / `tool_result` ⇔ `tool_calls` / `role:tool`、連続する同じロールの結合、画像のブロック変換、`max_tokens` が必須であること、ストリームイベント（`content_block_delta` 等）→ OpenAI チャンクへの変換。
3. **gemini**: `generateContent` / `streamGenerateContent`。`functionDeclarations` の JSON Schema のサブセット制約（未対応のキーワードを除去する）、`functionCall` に ID が無い問題（Relay が ID を採番して対応表を持つ）、safety ブロックの分類。
4. **fake**: テスト・デモ用。設定で「n 回目は 429」「TTFT 5 秒」「途中で切断」などを再現できる。フォールバックの動作確認や GUI デモで使う。

**ツール呼び出し変換は最大のリスク領域**（§15）なので、各アダプターに「往復テスト」（OpenAI 形式 → プロバイダー形式 → OpenAI 形式で同値になるか）をゴールデンファイルで持つ。

### 5.5 ルーティング処理の流れ

```
受信
 → 認証・スコープ確認
 → model 解決（§5.2）→ ルート R
 → 候補フィルタ:
     ・能力要件: tools / vision / json_schema / 推定入力トークン数 ≤ context_window
     ・予算: max_daily_usd を超えたターゲットは除外
     ・条件: only_if（offline 等）
     ・ヘルス: サーキットが open のターゲット、使えるキーが無いターゲットは後回し（完全には除外しない）
 → strategy で並べ替え
 → 順に試行:
     ターゲット t ごとに、健全なキーをラウンドロビンで選択
       成功 → 返却・記録
       失敗 → 分類（§5.6）に従って「同じ t の次のキー」「次のターゲット」「即エラー」を決める
 → 全滅 → 503 + どこで何が起きたかを列挙したエラー本文
```

- **トークン数の推定**: 正確なトークナイザーは持たない【判断】。文字数ベースの保守的な推定（日本語 1 文字 ≈ 1 トークン、英語 4 文字 ≈ 1 トークン）+ 出力予約分（`max_tokens`）を使う。境界付近で失敗した場合は `context_length_exceeded` の分類で次へ進むので、推定が外れても致命的にはならない。
- **全体の制限時間**: リクエスト全体のデッドライン（デフォルト 10 分）を超えたら、残りの候補があっても打ち切る。

### 5.6 エラー分類とフォールバック規則

| 分類              | 判定例                                   | キーへの作用                                                         | 次の行動                                                                     |
| ----------------- | ---------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `rate_limited`    | 429、Gemini の `RESOURCE_EXHAUSTED`      | クールダウン（`Retry-After` を優先。無ければ 30s → 倍々 → 最大 10m） | 同じターゲットの次のキー → 無ければ次のターゲット                            |
| `quota_exhausted` | 日次・月次のクォータ切れを示すメッセージ | 翌日の UTC 0 時（またはプロバイダーのリセット時刻）までクールダウン  | 次のキー / ターゲット                                                        |
| `auth`            | 401 / 403                                | `invalid` にして使用停止。GUI に通知                                 | 次のキー / ターゲット                                                        |
| `server`          | 500 / 502 / 503 / 529                    | ブレーカーの失敗回数に加算                                           | 次のターゲット（同じプロバイダーの別キーでは直らないため）                   |
| `timeout`         | 接続 10s、TTFT 30s を超過                | ブレーカーに加算                                                     | 次のターゲット                                                               |
| `context_length`  | コンテキスト長超過のエラー               | なし                                                                 | よりコンテキスト長の大きいターゲットへ                                       |
| `bad_request`     | その他の 400（スキーマ不正など）         | なし                                                                 | **フォールバックしない**。クライアントのバグをモデルの切り替えで隠さないため |
| `content_filter`  | セーフティによるブロック                 | なし                                                                 | 設定 `on_content_filter = "fail" \| "fallback"`（デフォルト: `fail`）        |

**Router-local classes (not upstream errors)**: `key_unavailable` means the key reference, or a secret reference in a header value, could not be resolved. `no_adapter` means no adapter is registered for the provider type. The router records each as an Attempt, then moves on to the next key or target. These classes are never reported to the key tracker or the circuit breaker. They can appear in the `X-Frapto-Fallback-Reason` header, in the `attempts` list of a 503, and in the logs.

**サーキットブレーカー**: ターゲット（プロバイダー + モデル）単位。60 秒間に 5 回失敗すると open（60 秒）→ half-open で 1 リクエストだけ試す → 成功すれば closed に戻る。

### 5.7 ストリーミングとフォールバック

- フォールバックできるのは**クライアントへ最初のバイトを送る前まで**。Relay は上流の最初のチャンクを受け取るまでクライアントにヘッダーを返さない（TTFT タイムアウトの対象）。
- ストリームの途中で上流が切れた場合は、SSE で `error` イベントを送って終了する（別モデルの出力を継ぎ足すと内容が壊れるため）。`finish_reason` は `"error"` とし、`frapto.partial=true` を付ける。
- 上流が使用量（usage）を返さないプロバイダーでは、Relay が出力トークン数を推定して記録する（ログ上で「推定値」と明示する）。

### 5.8 モデルカタログと同期

- プロバイダーの `/models` は「ID の一覧」しか返さないことが多いので、**同梱カタログ**（`catalog.json`: コンテキスト長、価格、tools / vision 対応）とマージする。
- 同期タイミング: 起動時、6 時間ごと、`models sync` コマンド実行時、GUI のボタン押下時。
- カタログに無いモデルは「能力不明」として扱い、能力フィルタでは「対応している」とみなす（楽観的）。失敗したら分類に従って次へ進む。
- カタログ本体の更新: Relay のリリースに同梱し、加えて GitHub Releases から最新版を取得するオプションを付ける（デフォルト OFF）【判断】。

### 5.9 ツール API（Search / 画像 / 動画）

**Search** `POST /frapto/v1/search`

```json
// request
{ "query": "Tauri 2 sidecar", "max_results": 5, "recency_days": 30, "include_content": false, "route": "search" }
// response
{ "results": [ { "title": "...", "url": "...", "snippet": "...", "content": null, "published_at": "2026-11-02" } ],
  "frapto": { "target": "tavily", "attempts": 1 } }
```

アダプター: Tavily, Brave, Serper。Chat と同じフォールバック・クールダウンの仕組みを使う。

**画像** `POST /v1/images/generations`（OpenAI 互換）

- `model` にはルート名か `provider/model` を指定する。サイズ・枚数・品質は共通パラメーターに正規化し、未対応の値はプロバイダーごとの最も近い値に丸める（丸めた結果をレスポンスで開示する）。
- 結果は `data/media/<id>.png` に保存し、`url` として `/frapto/v1/files/<id>` を返す。`response_format=b64_json` にも対応する。
- アダプター: OpenAI（gpt-image 系）、BFL（Flux。非同期 API なので内部でポーリング）、Stability、Imagen（Gemini API 経由）。

**動画** `POST /frapto/v1/videos` → `202 { "job_id": "job_…" }`

- 必ず非同期。Relay がプロバイダー側をポーリングして（指数バックオフ、最大 30 分）、完了したらファイルをダウンロードして保存する。
- 状態: `queued` → `running` → `succeeded` / `failed` / `canceled`。進捗は `GET /frapto/v1/jobs/{id}` と WebSocket イベントで通知する。
- **フォールバックはジョブ投入時の失敗に限る**（生成途中の失敗で別プロバイダーへ自動で再投入すると、二重課金になるため）。
- 動画は高額なので、`max_cost_usd_per_job` を設定でき、推定額がそれを超える場合は拒否する。
- アダプター: Runway, Luma, Kling, Veo（Gemini API）。

### 5.10 Admin API（`/admin/v1`、`admin` スコープ必須）

| リソース     | 操作                                                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `/config`    | GET（`ETag` 付き）/ PUT（`If-Match` 必須）/ `POST /config:validate` / `POST /config:diff`（変更案 → 差分を返すだけで、保存はしない） |
| `/providers` | CRUD、`POST /providers/{id}:test`                                                                                                    |
| `/keys`      | `POST`（値を受け取ってキーチェーンへ保存）、一覧（マスク表示）、削除、`:test`、`:enable` / `:disable`                                |
| `/routes`    | CRUD、`POST /routes/{name}:simulate`（「今この瞬間にリクエストが来たら、どの順で試すか」を返す）                                     |
| `/models`    | 一覧、`POST /models:sync`                                                                                                            |
| `/health`    | Relay 全体、ターゲット・キーごとの状態                                                                                               |
| `/logs`      | ページング・フィルタ付きの一覧、`/logs/{request_id}` で試行の詳細                                                                    |
| `/usage`     | 日次・プロバイダー別の集計                                                                                                           |
| `/events`    | WebSocket。`request.completed`, `key.state_changed`, `breaker.changed`, `config.reloaded`, `job.updated`                             |

### 5.11 Relay CLI のコマンド体系

```
frapto-relay serve [--listen ADDR] [--ephemeral] [--config PATH]
frapto-relay start | stop | restart | status          # バックグラウンド起動の管理
frapto-relay service install | uninstall              # systemd --user / launchd / Windows サービス
frapto-relay key add <provider> [--name N]            # 入力は非表示プロンプト（標準入力からも可）
frapto-relay key list | rm <name> | test [<name>]
frapto-relay provider add <type> [--id ID] [--base-url URL] | list | rm <id>
frapto-relay route list | show <name> | set <name> <model>... | simulate <name>
frapto-relay models sync | list [--provider P] [--capability tools]
frapto-relay chat [--route R] "メッセージ"             # 疎通確認用のワンショットチャット
frapto-relay logs [-f] [--route R] [--status error]
frapto-relay usage [--since 7d]
frapto-relay config path | validate | edit | migrate
frapto-relay doctor                                    # ポート, キーチェーン, 各キーの疎通, 時刻ずれを診断
frapto-relay token rotate | client-key create --scope chat
```

- 出力は人が読むための表形式がデフォルト。`--json` で機械可読な出力にする（Desktop・スクリプト連携用）。
- CLI フレームワークは `cobra`、表示は `lipgloss`【判断】。

### 5.12 Go の主要ライブラリ【判断】

`net/http`（標準）+ `chi`（ルーティング）、`BurntSushi/toml`、`fsnotify`、`zalando/go-keyring`、`modernc.org/sqlite`、`coder/websocket`、`cobra`、`log/slog`（構造化ログ）。HTTP クライアントはプロバイダーごとにコネクションプールを分ける。

---

## 6. Frapto Relay Desktop

### 6.1 プロセス構成

- Tauri 2 アプリ。`frapto-relay` を **sidecar** として同梱する。
- 起動時: ディスカバリで既存の Relay があればアタッチする。無ければ sidecar を `--mode desktop` で起動する。
- ウィンドウを閉じても Relay は止めない（トレイに常駐）。「終了」メニューを選んだときだけ、自分で起動した Relay を停止する。
- GUI と Relay の通信はすべて Admin API と WebSocket。Tauri の Rust 側は、プロセス管理・トレイ・自動起動・ディスカバリファイルの読み取りだけを担当する（ビジネスロジックを置かない）。

### 6.2 画面構成

```
┌───────────┬───────────────────────────────────────┬──────────────────┐
│ ナビ       │ メイン                                │ AI アシスタント   │
│ ・ダッシュ │                                       │ （右側に常駐、    │
│ ・プロバイダ│ 例: ルート「fast」                     │  折りたたみ可）   │
│ ・ルート   │  ┌─────────────────────────────┐      │                  │
│ ・モデル   │  │ ⠿ 1. groq/llama-3.3-70b  ●正常│      │ 「Groqを最優先に、│
│ ・テスト   │  │ ⠿ 2. gemini/2.5-flash   ●正常│      │  制限時はGemini…」│
│ ・ログ     │  │ ⠿ 3. local/qwen2.5     ○停止│      │                  │
│ ・利用量   │  └─────────────────────────────┘      │ ▼変更案（差分）   │
│ ・設定     │  [+ ターゲット追加] [シミュレート]     │ [適用] [破棄]     │
└───────────┴───────────────────────────────────────┴──────────────────┘
```

- **ダッシュボード**: 直近 24 時間のリクエスト数・エラー率・フォールバック発生率、キーの状態一覧、今日のコスト。
- **プロバイダー / キー**: プロバイダーの種類を選ぶと必要項目だけのフォームを表示し、保存と同時に疎通テストを行う。
- **ルート**: ドラッグ＆ドロップ（`dnd-kit`）で優先順位を並べ替える。各ターゲットに予算・条件を設定できる。「シミュレート」で現在のヘルス状態を踏まえた試行順を表示する。
- **テストチャット**: ルートを選んで送信すると、応答と一緒に「試行の経過」（どこで何秒かかり、なぜ切り替わったか）をタイムライン表示する。
- **ログ**: リアルタイム表示（WebSocket）。1 件をクリックすると、試行の詳細を表示する。

### 6.3 AI アシスタント（右パネル）

- 接続済みの Chat ルート（デフォルトは `[defaults].chat`）を使う。Chat が 1 つも無い場合は、パネルに「まず Chat API を 1 つ登録してください」と案内を出す。
- アシスタントに渡すもの: 現在の設定（**キーの値は除外**し、キー名と状態だけ）、利用可能なモデル一覧、エラーの直近要約。
- アシスタントが使えるツールは 2 つだけ:
  1. `propose_config_change(patch)`: JSON Patch（RFC 6902）を提案する。
  2. `explain(topic)`: 設定やエラーの説明（読み取りのみ）。
- 提案された patch は Relay の `/config:validate` と `/config:diff` を通し、**差分プレビュー**として表示する。ユーザーが「適用」を押したときだけ `PUT /config`（`If-Match` 付き）で保存する。→ 企画書 §6 の検討事項への回答: **「プレビュー → 適用」を必須とする**。
- キーの追加・削除はアシスタントにはできない（キーの値は人間がフォームに入力するもの）。

---

## 7. Frapto CLI（エージェント）

### 7.1 技術選定【判断】

- Node.js 22 + TypeScript。TUI は **Ink**（React for CLI）。
- 配布: npm（`npm i -g frapto`）と、`bun build --compile` による単一バイナリ。Relay バイナリはプラットフォーム別の optionalDependencies（`@frapto/relay-linux-x64` 等）で同梱する（esbuild と同じ方式）。

### 7.2 起動モード

| コマンド                                      | 用途                                                 |
| --------------------------------------------- | ---------------------------------------------------- |
| `frapto`                                      | 対話型 TUI                                           |
| `frapto exec "タスク" [--approval auto-edit]` | 非対話。CI・スクリプト用。結果を JSON でも出力できる |
| `frapto resume [<session>]`                   | セッションの再開                                     |
| `frapto app-server`                           | stdio JSON-RPC。Frapto Desktop から使う（§7.8）      |

### 7.3 接続

1. ディスカバリで Relay を見つけたら **Relay 連携モード**。
2. 見つからず、`~/.config/frapto/cli.toml` にキーがあれば、同梱 Relay を `--ephemeral` で子プロセス起動する（ランダムポート、CLI 専用の一時トークン、CLI 側の設定から生成した一時設定）。CLI の終了と同時に停止する。→ **スタンドアロンモード**。
3. どちらも無ければ、初回セットアップのウィザードを表示する。

スタンドアロンモードでも Search / 画像 / 動画のツールは、対応するキーがあれば使える（エンジンが同じため）。

### 7.4 エージェントループ

```
ユーザー入力
 → コンテキスト構築: システムプロンプト + プロジェクト指示（FRAPTO.md / AGENTS.md）
                   + 会話履歴 + 直近のツール結果
 → Relay /v1/chat/completions（stream, tools 付き）
 → ツール呼び出しがあれば: 権限チェック（§7.6）→ 実行 → 結果を履歴に追加 → ループ
 → テキストのみなら: ターン終了
```

- 1 ターンあたりのツール呼び出し回数の上限（デフォルト 50）、および全体のトークン予算の上限を設ける。
- **コンテキスト圧縮**: 使用率がモデルのコンテキスト長の 80% を超えたら、古いツール結果から要約に置き換える。要約は Relay の安価なルート（設定 `summarizer_route`）で生成する。

### 7.5 組み込みツール

| ツール                                     | 内容                                                               | デフォルトの権限                   |
| ------------------------------------------ | ------------------------------------------------------------------ | ---------------------------------- |
| `read_file` / `list_dir` / `glob` / `grep` | 読み取り（grep には同梱の ripgrep を使う）                         | 自動許可                           |
| `edit_file`                                | 文字列置換による編集（一意一致が必須）                             | 確認                               |
| `write_file`                               | 新規作成・全体の上書き                                             | 確認                               |
| `apply_patch`                              | 複数ファイルにまたがる unified diff                                | 確認                               |
| `run_command`                              | シェルコマンド（タイムアウト、出力の切り詰めあり）                 | 確認（許可リストに一致すれば自動） |
| `web_search`                               | Relay の Search API                                                | 自動許可                           |
| `fetch_url`                                | URL の取得 → テキスト化                                            | 確認                               |
| `generate_image` / `generate_video`        | Relay の画像・動画 API。プロジェクト内の指定ディレクトリに保存する | 確認（コストを表示）               |
| `todo`                                     | エージェント自身のタスクリスト                                     | 自動許可                           |

MCP クライアント機能（外部の MCP サーバーのツールを読み込む）は Phase 3b で追加する。

### 7.6 権限モデル

- **承認モード**: `suggest`（読み取り以外はすべて確認）/ `auto-edit`（ファイル編集は自動、コマンドは確認）/ `full-auto`（すべて自動。ただし作業ディレクトリ外への書き込みとネットワークは確認）。
- **ルールファイル**（`.frapto/permissions.toml`、プロジェクト単位 + ユーザー全体）:
  ```toml
  [[allow]]
  tool = "run_command"
  match = ["npm test", "npm run lint", "git status", "git diff*"]

  [[deny]]
  tool = "run_command"
  match = ["rm -rf /*", "git push --force*", "curl * | sh"]
  ```
  評価順は deny → allow → モードのデフォルト。コマンドは `&&`・`;`・`|` で分割し、**すべての部分**がルールに一致した場合だけ許可とみなす。
- **パス制限**: 作業ディレクトリ外への書き込み、`.git/` 内部・`.env*` への書き込みは、モードに関係なく常に確認する。
- **サンドボックス**（Phase 3b、任意）: macOS は `sandbox-exec`、Linux は `bubblewrap` で、コマンド実行時の書き込み先を作業ディレクトリに限定し、ネットワークを遮断する。

### 7.7 セッションとロールバック

- セッションは `data/sessions/<project-hash>/<session-id>.jsonl` に追記型で保存する（メッセージ、ツール呼び出し、結果、承認の記録）。
- **チェックポイント**: プロジェクトとは別の「影の Git リポジトリ」（`data/checkpoints/<project-hash>/`、`GIT_DIR` を分離し、`GIT_WORK_TREE` をプロジェクトに向ける）に、ファイル編集の直前ごとにスナップショットを取る。ユーザー自身の Git 履歴は汚さない。
- `/undo`（直前のターンを取り消す）、`/rewind`（チェックポイントの一覧から選んで戻す）。**コマンド実行による副作用（DB 変更や外部への送信など）は戻せない**ことを UI で明示する。

### 7.8 app-server プロトコル（Desktop との契約）

JSON-RPC 2.0 を stdio 上の改行区切り JSON で送る。主なメソッドと通知:

- リクエスト: `session.start {cwd, approval_mode}`, `session.send {text, attachments}`, `session.interrupt`, `session.undo`, `session.list`, `session.resume`
- サーバーからの通知: `turn.started`, `message.delta`, `tool.proposed {id, tool, args, diff?}`, `tool.output.delta`, `tool.completed`, `turn.completed {usage}`
- サーバーからのリクエスト（承認待ち）: `approval.request {id, kind, summary, diff}` → クライアントが `{decision: "approve" | "reject" | "approve_always"}` を返す

仕様は `spec/app-server.protocol.md` に置き、TS の型定義を共有する。

---

## 8. Frapto Desktop（チャット + 初心者向けコーディング）

### 8.1 構成

- Tauri 2。sidecar として `frapto-relay` と `frapto`（CLI の単一バイナリ版）を同梱する。
- 起動時に Relay を検出する（§4.2）。見つからない場合は「同梱の Relay を起動して API キーを設定する」ウィザードを表示する。→ 「単体で API キーを設定して使う」はこの経路で実現する。
- 会話履歴は Desktop 自身の SQLite（`data/desktop.db`）に保存する。Relay の DB とは分ける（Relay を別マシンに置く構成もありうるため）。

### 8.2 チャット画面

- 会話一覧、モデル（ルート）の選択、ストリーミング表示、Markdown とコードのハイライト、ファイル添付（画像はビジョン入力、テキストや PDF は抽出したテキストを挿入）。
- `/image ...` やボタンで画像を生成、`/video ...` で動画ジョブを投入する（進捗バー付き）。生成されたメディアは会話内に表示する。
- 検索 ON/OFF のトグル。ON にすると、`web_search` ツールを付けてリクエストする。

### 8.3 コーディング画面

```
┌ フォルダー: ~/projects/my-app  [変更]  モード: 確認あり ▼ ─────────────┐
│ ┌ 会話 ─────────────────────┐ ┌ 変更内容 ──────────────────────────┐ │
│ │ あなた: ログイン画面を作って │ │ src/Login.tsx (新規)               │ │
│ │ AI: 3つのファイルを…       │ │ + export function Login() {        │ │
│ │ ┌ 承認待ち ──────────────┐ │ │ +   ...                            │ │
│ │ │ npm install zod を実行  │ │ │                                    │ │
│ │ │ [許可] [拒否] [常に許可] │ │ │                                    │ │
│ │ └──────────────────────┘ │ │ [このファイルを元に戻す]            │ │
│ └──────────────────────────┘ └────────────────────────────────────┘ │
│ [↶ 直前の変更を元に戻す]  [チェックポイント一覧]                       │
└──────────────────────────────────────────────────────────────────────┘
```

- バックエンドは `frapto app-server`。差分表示には Monaco の diff エディターを使う。
- 初心者向けの安全策: デフォルトのモードは `suggest`、`full-auto` を選ぶときは警告ダイアログを出す、Git 管理されていないフォルダーを選んだら「元に戻せるのは Frapto のチェックポイントのみ」と案内する。

---

## 9. セキュリティまとめ

| 脅威                                                       | 対策                                                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 他のローカルプロセスによる Relay の不正利用                | Bearer トークン必須、`relay.json` は 0600、クライアントキーのスコープ                                  |
| ブラウザ経由の攻撃（CSRF, DNS リバインディング）           | Host ヘッダーの検証、CORS のデフォルト拒否                                                             |
| キーの漏えい                                               | キーチェーン保存、平文の設定値を拒否、ログ・エラー出力でのマスク、Admin API が値を返さない             |
| プロンプトの漏えい                                         | 本文ログはデフォルト OFF、ON にしても保持期間は短い                                                    |
| エージェントの暴走                                         | 承認モード、deny ルール、作業ディレクトリ外の保護、チェックポイント、ループ回数・予算の上限            |
| プロンプトインジェクション（検索結果や取得したページ経由） | ツール結果は「データ」として区切って渡す。`fetch_url` の後に続く危険な操作は、モードに関係なく確認する |
| AI アシスタントによる意図しない設定変更                    | 提案 → 検証 → 差分プレビュー → 人間が適用、の流れを必須にする                                          |
| 想定外のコスト                                             | ターゲット単位の日次予算、動画ジョブの上限額、利用量ダッシュボード                                     |

---

## 10. 可観測性

- 構造化ログ（slog, JSON）を `data/logs/relay.log` にローテーション付きで出力する。
- すべてのリクエストに `request_id` を付け、CLI・Desktop のログにも伝播させる（`X-Frapto-Request-Id`）。
- `frapto-relay doctor` と GUI のダッシュボードが、同じ診断 API（`/admin/v1/health?deep=true`）を使う。

---

## 11. テスト戦略

| 層                       | 内容                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Go ユニットテスト        | ルート解決、候補フィルタ、エラー分類、クールダウン計算、設定の検証・マイグレーション                                         |
| アダプター往復テスト     | ゴールデンファイル（OpenAI 形式 ⇔ プロバイダー形式）。ツール呼び出し・画像・ストリームイベントを網羅する                     |
| フォールバック統合テスト | `fake` プロバイダーで 429・5xx・TTFT 超過・ストリーム途中の切断を再現し、試行の順序・ヘッダー・ログを検証する                |
| 録画テスト               | 実 API のレスポンスを `go-vcr` で録画して再生する（秘密情報はマスク）                                                        |
| 実 API スモークテスト    | 環境変数にキーがあるときだけ実行（CI では手動トリガー）                                                                      |
| CLI エージェント         | ツールごとのユニットテスト、権限ルールの評価テスト、チェックポイントの往復テスト、小さな課題セット（10 件程度）での E2E 評価 |
| Desktop                  | Playwright（Tauri の WebView に対して）で主要フロー: キー登録 → ルート作成 → テストチャット                                  |
| 契約テスト               | `spec/` から生成した型と実装のズレを CI で検出する                                                                           |

---

## 12. パフォーマンス目標（Phase 1 の受け入れ基準に含める）

- Relay が追加するレイテンシ: p50 < 2ms、p99 < 10ms（ストリーミングの最初のチャンクの中継）
- アイドル時のメモリ: < 40MB、同時 100 ストリーム時: < 150MB
- 起動から待ち受け開始まで: < 300ms
- バイナリサイズ: < 30MB

---

## 13. 開発ロードマップ（詳細）

### Phase 1 — Relay エンジン + Relay CLI

| マイルストーン | 内容                                                                                                                                                                                                                                                                                     | 完了条件                                                                                                                                                                |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1a: 骨格       | 設定（TOML、スキーマ、ホットリロード）、キーチェーン、ディスカバリ、認証、openai-compat アダプター、`/v1/chat/completions`（ストリーム対応）、`/v1/models`、priority 戦略 + 429 フォールバック、`fake` アダプター                                                                        | Groq → Gemini（OpenAI 互換エンドポイント）のフォールバックが、`fake` と実キーの両方で動く。Open WebUI を Relay に向けて会話できる                                       |
| 1b: 本格化     | anthropic / gemini ネイティブアダプター、ツール呼び出し変換、エラー分類の全表、サーキットブレーカー、SQLite ログ・利用量、モデル同期 + カタログ、CLI コマンド一式、`doctor`、`service install`、`/v1/messages`（Anthropic 互換）、GoReleaser による全 OS 向けリリース（v0.1 プレビュー） | 往復テストがすべて通る。§12 の性能目標を満たす。Claude Code を Relay に向けて動作する。1 週間、日常利用で問題が出ない。Homebrew / Scoop / curl インストールで導入できる |
| 1c: ツール API | Search（Tavily / Brave / Serper）、画像（OpenAI / BFL / Stability / Imagen）、動画ジョブ（Runway / Luma / Kling / Veo のうち 2 つ以上）                                                                                                                                                  | CLI から curl で、検索・画像・動画の各フローが完了する                                                                                                                  |

※ 元の企画書では Search / 画像 / 動画の中継は Phase 2 だったが、エンジン側の機能であり、GUI がなくても CLI（Phase 3）から必要になるため、Phase 1c に移した【判断】。

### Phase 2 — Relay Desktop

- 2a: Tauri の殻、sidecar の起動・アタッチ、トレイ、ダッシュボード、プロバイダー・キー・ルートの画面、テストチャット、ログ
- 2b: AI アシスタント（提案 → 差分 → 適用）、ルートのシミュレーター、利用量の画面、自動起動、自動アップデート
- 完了条件: ターミナルを一度も開かずに、キー登録 → ルート作成 → テストチャット → フォールバックの確認まで完了できる

### Phase 3 — Frapto CLI

- 3a: エージェントループ、組み込みツール、権限モデル、セッションの保存と再開、チェックポイントと undo、Relay 連携モードとスタンドアロンモード（一時 Relay）、`exec`
- 3b: `app-server`、コンテキスト圧縮、MCP クライアント、サンドボックス、画像・動画ツール
- 完了条件: 課題セットで所定の成功率を出す（目標値は 3a の開始時に基準を測ってから決める）。`/undo` が全ツールの変更を正しく戻す

### Phase 4 — Frapto Desktop

- 4a: チャット画面（ストリーム、添付、検索トグル、画像・動画の生成）、Relay の検出とウィザード
- 4b: コーディング画面（app-server 連携、差分、承認、チェックポイント）
- 完了条件: 非エンジニアのテスターが、説明なしでフォルダーを選んで小さな変更を依頼し、承認・取り消しまでできる

---

## 14. ビルド・配布

- **Relay**: GoReleaser で linux / darwin / windows × amd64 / arm64 向けにビルドする。配布先は GitHub Releases、Homebrew tap、Scoop、`.deb` / `.rpm`。
- **CLI**: npm + プラットフォーム別の optionalDependencies（Relay と ripgrep のバイナリ入り）。加えて、bun の単一バイナリを GitHub Releases で配布する。
- **Desktop 2 種**: Tauri bundler（`.dmg` / `.msi` / `.AppImage` / `.deb`）。Tauri updater で自動更新する（署名鍵は GitHub Actions の secret で管理）。
- **コード署名**: macOS の公証（notarization）には Apple Developer 登録（年額費用）が、Windows の SmartScreen 対策にはコード署名証明書が必要。→ 決定事項 D5 を参照。
- CI: GitHub Actions。PR ごとに lint、テスト、生成物の差分チェック、全 OS でのビルド。タグを打つとリリース。

---

## 15. リスクと対策

| リスク                                                                              | 影響                                     | 対策                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ツール呼び出し変換の非互換（Gemini のスキーマ制約、Anthropic のメッセージ順序制約） | エージェントがプロバイダーによって壊れる | 往復ゴールデンテスト、「quirks」テーブル、ツール対応が不完全なモデルはカタログで `tools: partial` にしてルート候補から外す                                                                           |
| プロバイダーの API 仕様変更                                                         | 突然の障害                               | アダプターをバージョン管理、録画テスト、`doctor` による早期検知。フォールバックそのものが緩和策になる                                                                                                |
| 利用規約の問題                                                                      | アカウント停止                           | **複数アカウントの無料枠キーを束ねてレート制限を回避する使い方は、多くのプロバイダーで規約違反になりうる**。複数キー機能は「チーム・用途別のキーの管理」として提供し、ドキュメントで規約の確認を促す |
| ストリーム途中の失敗                                                                | ユーザーに中途半端な出力が届く           | 仕様として明示（§5.7）。CLI は自動で再試行するか、ユーザーに確認する                                                                                                                                 |
| 動画生成のコスト暴走                                                                | 金銭的な損失                             | ジョブ単位の上限額、自動再投入をしない、日次予算                                                                                                                                                     |
| Desktop の配布サイズ（Relay + CLI + WebView）                                       | ダウンロードが重い                       | 目標は 60MB 未満。CLI の単一バイナリのサイズを継続的に計測する                                                                                                                                       |
| スコープの大きさ（4 製品）                                                          | 完成しない                               | 各 Phase の完了条件を満たすまで次に進まない。Phase 1 単体で「毎日使える」価値を出す                                                                                                                  |

---

## 16. 決定事項（2026-12-18 オーナー回答を反映）

| #   | 事項                             | 決定                                                                                                                                                                                                                 | 決めた人                           |
| --- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| D1  | 最初の完成形                     | **公開版**。Phase 1 から公開リリースの体裁（インストーラー、ドキュメント、設定互換性の約束）を整える                                                                                                                 | オーナー                           |
| D2  | ライセンス                       | **オープンソース**。ライセンスは **Apache-2.0**（特許条項があり企業でも採用しやすい。MIT 同様に自由度が高い）【判断】                                                                                                | オーナー（OSS）/ 設計者（種類）    |
| D3  | `/v1/messages`（Anthropic 互換） | **Phase 1b に前倒し**。Claude Code など既存の有力 CLI を Relay に向けられることは、公開時の最大の訴求点になるため【判断】                                                                                            | 設計者                             |
| D4  | CLI の言語                       | **TypeScript を維持**。Relay は Go、エージェントは TS の組み合わせ。TUI（Ink）の表現力、Desktop との UI・型の共有、MCP SDK の充実度で TS が有利。配布の弱点は bun 単一バイナリ + optionalDependencies で補う【判断】 | 設計者（オーナーは「どちらでも」） |
| D5  | コード署名                       | 下記の段階方式【判断】                                                                                                                                                                                               | 設計者（オーナー「よくわからん」） |

### D5 コード署名の段階方式（説明付き）

コード署名とは、「このアプリは確かにこの開発者が作り、改ざんされていない」と OS に証明する仕組み。署名が無いと、macOS は「開発元を検証できません」と起動を止め、Windows は「PC が保護されました」という青い警告を出す。

| 段階               | 対象                           | 署名                                                                                                                                                   | 費用             |
| ------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| プレビュー（v0.x） | Relay / CLI（コマンドライン）  | 不要に近い。Homebrew・Scoop・npm 経由のインストールなら警告はほぼ出ない。リリースには SHA256 チェックサムと **Sigstore（cosign）署名**を付ける（無料） | 0 円             |
| プレビュー（v0.x） | Relay Desktop / Desktop（GUI） | 署名なしで配布し、README に「警告が出たときの開き方」を書く                                                                                            | 0 円             |
| 正式版（v1.0 前）  | GUI アプリ                     | macOS: Apple Developer Program（年 99 USD）で署名と公証。Windows: Azure Trusted Signing（月 10 USD 前後）で署名                                        | 年 2〜3 万円程度 |

→ 費用が発生するのは Phase 4 の終盤（v1.0 の直前）。それまではオーナーの支払いは不要。v1.0 の時点で改めて確認する。

### 公開版にすることで Phase 1 に追加される作業

- リポジトリの整備: `LICENSE`（Apache-2.0）、`README`（英語 + 日本語）、`CONTRIBUTING.md`、`SECURITY.md`（脆弱性の報告窓口）、Issue / PR テンプレート
- **設定ファイル `version = 1` の互換性の約束**: v1.0 までは破壊的変更があり得るが、必ず自動マイグレーションを付ける
- **テレメトリーなし**（外部への送信は、ユーザーが設定したプロバイダーへのリクエストと、オプトインのカタログ更新だけ）を README に明記する
- ドキュメントサイト（`docs/` → GitHub Pages）: クイックスタート、プロバイダー別の設定例、既存ツール（Claude Code / Continue / Open WebUI）との接続方法
- ドキュメントで、各プロバイダーの利用規約の確認を促す（§15）

---

## 17. 実装者に任せる事項

- 各ライブラリのバージョン選定と、同等品への置き換え（理由をコミットに残すこと）
- GUI の細部のデザイン（配色、アイコン、文言）。ただし §6.2 と §8.3 の画面構成と安全策は守ること
- カタログ JSON の初期データの収集
- ログの保持期間・タイムアウトなどの初期値の微調整（§5.6 の分類表と挙動そのものは変えないこと）
