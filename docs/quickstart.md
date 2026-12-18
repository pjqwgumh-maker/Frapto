# Frapto Relay Quickstart

Frapto Relay is a local OpenAI-compatible gateway that falls back along a route you define when a provider returns 429, 5xx or times out.

- **No telemetry.** Relay sends no usage data anywhere.
- **Check provider terms.** Make sure your use of Groq, Gemini and any other provider complies with that provider's terms of service (for example free-tier limits and rules about using multiple keys or accounts).
- Never paste real API keys into config files or docs. Keys live in the OS keychain (`keychain:<name>`), an environment variable (`env:<VAR>`) or a file (`file:<path>`).

## 1. Install (from source)

```sh
go install github.com/pjqwgumh-maker/frapto/relay/cmd/frapto-relay@latest
frapto-relay version
```

## 2. Store your keys

```sh
frapto-relay key add groq      # prompts for the key; or pipe it on stdin
frapto-relay key add gemini
frapto-relay key list          # shows masked values only
```

Use your own keys (`<your-groq-key>`, `<your-gemini-key>`) when prompted.

## 3. Write the config

Show the path with `frapto-relay config path` and put this in that file:

```toml
version = 1

[[providers]]
id = "groq"
type = "openai-compat"
base_url = "https://api.groq.com/openai/v1"
keys = ["keychain:groq"]

[[providers]]
id = "gemini"
type = "openai-compat"
base_url = "https://generativelanguage.googleapis.com/v1beta/openai"
keys = ["keychain:gemini"]

[[routes]]
name = "fast"
targets = [
  { model = "groq/llama-3.3-70b-versatile" },
  { model = "gemini/gemini-2.0-flash" },
]

[defaults]
chat = "fast"
```

Check it with `frapto-relay config validate`.

Routes, providers and the cooldown settings hot-reload when you save the file. These `[policy]` keys are read only at startup, so restart `frapto-relay serve` for them to take effect: `ttft_timeout`, `stream_idle_timeout`, `connect_timeout` and `request_deadline`. `request_deadline` (default 10m) also caps the total length of a stream. A broken edit is rejected and the previous config keeps running.

## 4. Run and try it

```sh
frapto-relay serve            # foreground; default 127.0.0.1:4141; if 4141 is busy it uses 4142-4150
frapto-relay status           # in another terminal
frapto-relay chat "Hello"
```

`serve` writes `relay.json` (containing `base_url` and `token`) to the run directory and removes it on exit. Responses carry an `X-Frapto-Target` header naming the provider/model that answered.

## 5. Connect clients

Use the `base_url` from `relay.json` (normally `http://127.0.0.1:4141/v1`; the port may be 4142-4150 if 4141 was busy), API key = the `token` from `relay.json`, and your route name (for example `fast`) as the model.

- **Open WebUI:** Settings > Connections > OpenAI API: set the URL and key above.
- **Continue:** in `config.yaml`, add a model with `provider: openai`, `apiBase: http://127.0.0.1:4141/v1`, `apiKey: <token from relay.json>`, `model: fast`.

---

# Frapto Relay クイックスタート（日本語）

Frapto Relay は、ローカルで動く OpenAI 互換ゲートウェイです。プロバイダーが 429・5xx・タイムアウトを返したとき、設定したルートの順に自動でフォールバックします。

- **テレメトリーなし。** 利用状況を外部へ送信しません。
- **利用規約の確認。** Groq や Gemini などの利用規約（無料枠の上限、複数キー・複数アカウントの扱いなど）に沿った使い方かどうかは、各自で確認してください。
- 実際のキーを設定ファイルやドキュメントに貼らないでください。キーは OS のキーチェーン（`keychain:<name>`）、環境変数（`env:<VAR>`）、ファイル（`file:<path>`）で参照します。

## 1. インストール（ソースから）

```sh
go install github.com/pjqwgumh-maker/frapto/relay/cmd/frapto-relay@latest
frapto-relay version
```

## 2. キーを保存する

```sh
frapto-relay key add groq      # 入力を求められます。標準入力からも渡せます
frapto-relay key add gemini
frapto-relay key list          # マスクした値だけ表示
```

入力するのはご自身のキー（`<your-groq-key>`、`<your-gemini-key>`）です。

## 3. 設定を書く

`frapto-relay config path` で場所を確認し、次の TOML を置きます。Gemini は OpenAI 互換エンドポイントを `openai-compat` で使います。

```toml
version = 1

[[providers]]
id = "groq"
type = "openai-compat"
base_url = "https://api.groq.com/openai/v1"
keys = ["keychain:groq"]

[[providers]]
id = "gemini"
type = "openai-compat"
base_url = "https://generativelanguage.googleapis.com/v1beta/openai"
keys = ["keychain:gemini"]

[[routes]]
name = "fast"
targets = [
  { model = "groq/llama-3.3-70b-versatile" },
  { model = "gemini/gemini-2.0-flash" },
]

[defaults]
chat = "fast"
```

`frapto-relay config validate` で検証できます。

ルート、プロバイダー、クールダウン設定は保存すると自動で再読み込みされます。次の `[policy]` キーは起動時にだけ読むため、反映するには `frapto-relay serve` の再起動が必要です: `ttft_timeout`、`stream_idle_timeout`、`connect_timeout`、`request_deadline`。`request_deadline`（既定 10 分）はストリーム全体の長さの上限も兼ねます。壊れた設定は拒否され、直前の設定のまま動き続けます。

## 4. 起動して試す

```sh
frapto-relay serve            # フォアグラウンドで起動（既定 127.0.0.1:4141。4141 が使用中なら 4142〜4150）
frapto-relay status           # 別のターミナルで
frapto-relay chat "こんにちは"
```

`serve` は実行ディレクトリに `relay.json`（`base_url` と `token`）を書き、終了時に削除します。レスポンスヘッダー `X-Frapto-Target` に、実際に応答したプロバイダー/モデルが入ります。

## 5. クライアントを接続する

URL は `relay.json` の `base_url`（通常 `http://127.0.0.1:4141/v1`。4141 が使用中だった場合はポートが 4142〜4150 になります）、API キーは `relay.json` の `token`、モデルはルート名（例: `fast`）です。

- **Open WebUI:** 設定 > 接続 > OpenAI API に上記の URL とキーを入力。
- **Continue:** `config.yaml` にモデルを追加し、`provider: openai`、`apiBase: http://127.0.0.1:4141/v1`、`apiKey: <relay.json の token>`、`model: fast` を指定。
