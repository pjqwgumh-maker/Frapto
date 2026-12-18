# Frapto

Frapto Relay is a local, single-binary, OpenAI-compatible LLM gateway. It serves `/v1/chat/completions` (streaming supported) and `/v1/models`, and automatically falls back along a configured route order on 429, 5xx and timeouts.

- **No telemetry.** Frapto never sends usage data anywhere.
- **Check provider terms.** Make sure your use of each upstream provider complies with that provider's terms of service.
- License: Apache-2.0

Quickstart: [docs/quickstart.md](docs/quickstart.md)

Design and plans: [docs/superpowers/specs](docs/superpowers/specs) / [docs/superpowers/plans](docs/superpowers/plans)

## 日本語

Frapto Relay は、ローカルで動く単一バイナリの OpenAI 互換 LLM ゲートウェイです。`/v1/chat/completions`（ストリーミング対応）と `/v1/models` を提供し、429・5xx・タイムアウトのときは設定したルートの順に自動でフォールバックします。

- **テレメトリーなし。** 利用状況を外部へ送信することは一切ありません。
- **利用規約の確認。** 各プロバイダーの利用規約に沿った使い方かどうかは、利用者が確認してください。
- ライセンス: Apache-2.0

クイックスタート: [docs/quickstart.md](docs/quickstart.md)

設計と計画: [docs/superpowers/specs](docs/superpowers/specs) / [docs/superpowers/plans](docs/superpowers/plans)
