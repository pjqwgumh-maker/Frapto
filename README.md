# Frapto

Frapto Relay is a local, single-binary, OpenAI-compatible LLM gateway. It serves `/v1/chat/completions` (streaming supported) and `/v1/models`, and automatically falls back along a configured route order on 429, 5xx and timeouts.

- **No telemetry.** Frapto never sends usage data anywhere.
- **Check provider terms.** Make sure your use of each upstream provider complies with that provider's terms of service.
- License: Apache-2.0

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/pjqwgumh-maker/frapto/main/scripts/install.sh | sh   # macOS / Linux, verifies SHA256, no sudo
brew install --cask pjqwgumh-maker/tap/frapto-relay                                               # Homebrew
scoop bucket add frapto https://github.com/pjqwgumh-maker/scoop-bucket; scoop install frapto-relay  # Windows
go install github.com/pjqwgumh-maker/frapto/relay/cmd/frapto-relay@latest                         # from source
```

Release checksums are signed with Sigstore cosign; see [verifying a release](docs/quickstart.md#verify-a-release-optional). To use Relay from Claude Code, set `ANTHROPIC_BASE_URL=http://127.0.0.1:4141` and `ANTHROPIC_API_KEY=<token from relay.json>`.

Quickstart: [docs/quickstart.md](docs/quickstart.md) · Search, image and video tools: [docs/tools.md](docs/tools.md) · Graphical front end (preview): [docs/relay-desktop.md](docs/relay-desktop.md)

Design and plans: [docs/superpowers/specs](docs/superpowers/specs) / [docs/superpowers/plans](docs/superpowers/plans)

## 日本語

Frapto Relay は、ローカルで動く単一バイナリの OpenAI 互換 LLM ゲートウェイです。`/v1/chat/completions`（ストリーミング対応）と `/v1/models` を提供し、429・5xx・タイムアウトのときは設定したルートの順に自動でフォールバックします。

- **テレメトリーなし。** 利用状況を外部へ送信することは一切ありません。
- **利用規約の確認。** 各プロバイダーの利用規約に沿った使い方かどうかは、利用者が確認してください。
- ライセンス: Apache-2.0

## インストール

上の「Install」のコマンド（インストールスクリプト / Homebrew / Scoop / `go install`）を使います。インストールスクリプトは SHA256 を検証し、sudo は使いません。リリースのチェックサムには Sigstore cosign の署名が付いています（検証方法はクイックスタートを参照）。Claude Code から使うときは `ANTHROPIC_BASE_URL=http://127.0.0.1:4141` と `ANTHROPIC_API_KEY=<relay.json の token>` を設定します。

クイックスタート: [docs/quickstart.md](docs/quickstart.md)

設計と計画: [docs/superpowers/specs](docs/superpowers/specs) / [docs/superpowers/plans](docs/superpowers/plans)

ターミナルのコーディングエージェント（Frapto CLI、Phase 3b-2、未公開。MCP サーバー、任意のシェルサンドボックス、画像・動画生成を含む）: [docs/cli.md](docs/cli.md)（セキュリティモデルと制限、特にサンドボックスと MCP の限界を必ず読んでください）

`frapto app-server`（Desktop などから使う stdio の JSON-RPC、草案）とコンテキスト圧縮: [docs/cli.md](docs/cli.md#app-server-process)、プロトコル仕様 [spec/app-server.protocol.md](spec/app-server.protocol.md)
