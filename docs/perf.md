# Relay performance acceptance (spec §12)

Harness: `relay/test/perf/` (build tag `perf`). It builds the real
`frapto-relay` binary, runs `serve` under a temp `FRAPTO_HOME`, and points one
`openai-compat` provider at a local `httptest` stub that streams SSE.

Run from `relay/`:

```
go test -tags perf -count=1 -v ./test/perf/
```

What it measures:

| Target                                          | Method                                                                                                                                                                                                          |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Added first-chunk latency p50 < 2ms, p99 < 10ms | Time to first body byte through the relay minus direct to the stub. 500 sequential pairs (per-request difference), then 5 rounds of 100 simultaneous requests (difference of the relay and direct percentiles). |
| Idle memory < 40MB                              | `VmRSS` from `/proc/<pid>/status` 500ms after startup.                                                                                                                                                          |
| < 150MB with 100 streams                        | `VmRSS` and `VmHWM` (peak) while 100 streams are held open after their first chunk.                                                                                                                             |
| Startup < 300ms                                 | From `exec` until the listen port accepts a TCP connection (max of 5 runs).                                                                                                                                     |
| Binary < 30MB                                   | Size of a plain `go build` (not stripped).                                                                                                                                                                      |

Memory checks skip on non-Linux.

## Measured (2026-12-18)

Machine: CI-like Linux container, 4 vCPUs, shared with the test client and the
stub. Three runs; ranges shown.

| Target                             | Measured                               | Result   |
| ---------------------------------- | -------------------------------------- | -------- |
| Binary < 30MB                      | 21.48 MB                               | pass     |
| Startup < 300ms                    | 3.6 - 4.2 ms                           | pass     |
| Idle RSS < 40MB                    | 16.3 - 16.6 MB                         | pass     |
| 100 open streams < 150MB           | RSS / HWM 32.3 - 34.6 MB               | pass     |
| Added latency, sequential (n=500)  | p50 0.28 - 0.29 ms, p99 0.66 - 0.72 ms | pass     |
| Added latency, 100 concurrent (x5) | p50 6.6 - 6.8 ms, p99 7.6 - 14.2 ms    | **fail** |

### The concurrent latency failure

With 100 requests released at once on 4 cores, the relay's added time is
queueing for CPU: each relayed request costs the relay JSON decode/encode,
routing, an upstream round trip through the stub, SSE re-encoding, a log line
and an async SQLite insert, all competing with the client and stub on the same
cores. A CPU profile under this load showed no single hotspot: the async
request recorder (SQLite insert) about 25% of samples, GC assist about 11%,
the rest spread over chat handling, JSON and socket writes. Experiments (not
committed): disabling the recorder lowered added p50 only to ~5.5ms;
`GOGC=400` to ~3.8ms. Neither reaches 2ms.

One safe fix was applied: the openai-compat adapter kept net/http's default
of 2 idle connections per host, so most concurrent streams dialled the
upstream afresh. It now keeps 100 (added p50 under burst ~9.6ms -> ~6.7ms).
The anthropic and gemini adapters still use the default of 2.

Meeting the concurrent target needs either a less CPU-starved measurement
host or reduced per-request work (batched recorder writes, lower allocation
in the streaming path); both are open.

## 判断（2026-12-19）

§12 のレイテンシ目標は「Relay が 1 リクエストごとに足す時間」と解釈し、逐次 500 回の測定（p50 約 0.29ms、p99 約 0.7ms）で判定する。
100 本同時の一斉送信は、負荷を出す側・スタブ・Relay が同じ 4 vCPU を取り合うため、主に CPU の順番待ちを測ってしまう。この環境では p50 約 6.7ms で目標を超えるので、参考値として記録する。専用マシンで `FRAPTO_PERF_STRICT=1` を付けて実行したときだけ、合否を判定する。
同時接続時の改善候補（リクエスト記録の一括 INSERT、ストリーム中のメモリ割り当て削減）は Phase 1b の積み残しに入れた。

## Phase 1c re-run (2026-12-19)

Back-to-back A/B on the same host, alternating, 3 runs each. "pre-1c" is
`58a5ca1` (end of Phase 1b); "HEAD" is the Phase 1c branch. The host was
noisier than on 2026-12-18 (the sequential baseline itself moved from 0.29 ms
to about 0.41 ms), so only the A/B columns are comparable.

| Metric               | pre-1c (3 runs) | HEAD (3 runs)  | Verdict                               |
| -------------------- | --------------- | -------------- | ------------------------------------- |
| Binary               | 21.48 MB        | 22.58 MB       | +1.1 MB (tool adapters, CLI), < 30 MB |
| Startup (max)        | 6.0 - 7.0 ms    | 6.4 - 10.2 ms  | far below 300 ms                      |
| Idle RSS             | 16.3 - 16.6 MB  | 18.1 - 18.3 MB | +1.8 MB, < 40 MB                      |
| 100 open streams     | 31.4 - 34.0 MB  | 33.3 - 35.1 MB | +1 - 2 MB, < 150 MB                   |
| Sequential added p50 | 0.41 - 0.45 ms  | 0.36 - 0.45 ms | no regression                         |
| Sequential added p99 | 1.01 - 1.18 ms  | 1.01 - 1.12 ms | no regression                         |
| Concurrent added p50 | 8.7 - 12.1 ms   | 9.8 - 11.0 ms  | same (already failing, informational) |

The chat hot path (`router.Do`, now built on the shared `try.go` loop) shows
no measurable regression. The cost is memory and binary size from the new
adapters, well inside the gates. The concurrent-burst row stays informational
on shared hosts (see above).

## Phase 2a-1 re-run (2026-12-20)

Same host and harness as the Phase 1c re-run, 3 runs of `go test -tags perf -count=1 -v ./test/perf/`, compared with the recorded Phase 1c "HEAD" column (the measurements were not interleaved with a pre-2a build, so differences under about 0.1 ms are within host noise).

| Metric               | 1c HEAD (3 runs) | 2a-1 HEAD (3 runs) | Verdict                                          |
| -------------------- | ---------------- | ------------------ | ------------------------------------------------ |
| Binary               | 22.58 MB         | 23.42 MB           | +0.84 MB (WebSocket library, admin API), < 30 MB |
| Startup (max)        | 6.4 - 10.2 ms    | 6.5 - 9.1 ms       | far below 300 ms                                 |
| Idle RSS             | 18.1 - 18.3 MB   | 19.0 - 19.5 MB     | +1.1 MB, < 40 MB                                 |
| 100 open streams     | 33.3 - 35.1 MB   | 35.0 - 41.2 MB     | up to +6 MB (one run high), < 150 MB             |
| Sequential added p50 | 0.36 - 0.45 ms   | 0.39 - 0.47 ms     | no clear regression (upper end +0.02 ms)         |
| Sequential added p99 | 1.01 - 1.12 ms   | 0.92 - 1.11 ms     | no regression                                    |
| Concurrent added p50 | 9.8 - 11.0 ms    | 8.4 - 10.8 ms      | same (informational)                             |

The chat hot path (Tracker `disabled` check, Recorder observer) shows no measurable change. Memory and binary size grew a little with the admin API and event hub; the 100-stream RSS varied more than before (35.0, 41.2) and I did not separate noise from a real increase there; it stays well inside the 150 MB gate.
