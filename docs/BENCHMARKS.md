# EdgeCast Benchmarks — Rust Edge vs Node.js `ws`

Head-to-head reproducible benchmarks comparing EdgeCast's **Rust WebSocket Hub** (`crates/edge`, `tokio` + `axum 0.8`, release build) against a fair **Node.js 22 `ws` baseline** (`bench/node-ws-baseline`) implementing the exact same JSON protocol, local HS256 JWT verification, serialize-once fan-out, 50-message room ring buffer, and 2 s coalesced viewer counts.

## Environment & Methodology

- **Date:** 2026-12-01 18:48 +07:00
- **Host:** 12th Gen Intel(R) Core(TM) i5-12500H · 15.7 GB RAM · Windows + Docker Desktop 29.7.2 (WSL2 Linux VM: 16 vCPU, 7.6 GB RAM)
- **Identical container limits (both targets):** `cpus: 1.0`, `mem_limit: 512m`, `ulimits.nofile: 65536` (`docker-compose.bench.yml`)
- **Load generator:** Rust `crates/loadgen` running **inside the same Docker bridge network** (avoids Windows host ephemeral-port limits and loopback overhead; sender and receiver share the exact same container wall clock for zero-skew latency measurement via `HdrHistogram`).
- **Clean runs:** Each target container is cold-restarted before every run; each scenario runs **3 iterations** and reports the **median**.
- **Reproduce:** `npm.cmd run bench` (or `powershell -File scripts/bench/run-bench.ps1`)

## Summary Comparison (Median of 3 Runs)

| Scenario | Target | Connected | Steady RSS | RAM / Conn (Delta) | Avg CPU | Deliveries/s | p50 | p95 | p99 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `idle-3k` | Rust Edge (axum + tokio) | 3000/3000 | **30.65 MB** | 10.46 KB (7.85 KB) | 4.4% | 0 | — | — | **—** |
| `idle-3k` | Node.js 22 (ws) | 3000/3000 | **81.15 MB** | 27.7 KB (3.31 KB) | 10.3% | 0 | — | — | **—** |
| `chat-storm-1k` | Rust Edge (axum + tokio) | 1000/1000 | **16.91 MB** | 17.31 KB (9.19 KB) | 17.1% | 10,423/s | 0.7 ms | 1.97 ms | **42.53 ms** |
| `chat-storm-1k` | Node.js 22 (ws) | 1000/1000 | **77.98 MB** | 79.85 KB (6.7 KB) | 28.3% | 10,533/s | 1.13 ms | 11.02 ms | **93.95 ms** |
| `fanout-1500` | Rust Edge (axum + tokio) | 1500/1500 | **19.94 MB** | 13.61 KB (8.31 KB) | 22.1% | 15,600/s | 19.61 ms | 53.22 ms | **86.78 ms** |
| `fanout-1500` | Node.js 22 (ws) | 1500/1500 | **78.58 MB** | 53.64 KB (4.83 KB) | 31.6% | 16,000/s | 32.37 ms | 85.5 ms | **141.44 ms** |

## Scenario Highlights

### `idle-3k` — 3,000 concurrent idle connections across 10 rooms (RAM & KB/conn)
- **Memory:** Rust used **30.65 MB** RSS (10.46 KB/conn, delta 7.85 KB/conn) vs Node.js **81.15 MB** RSS (27.7 KB/conn, delta 3.31 KB/conn) → **2.65× lower total RSS**.
- **Baseline RSS (0 connections):** Rust 7.66 MB vs Node.js 71.46 MB.

### `chat-storm-1k` — 1,000 connections / 20 rooms, 100 senders @ 2 msg/s (~10k deliveries/s)
- **Memory:** Rust used **16.91 MB** RSS (17.31 KB/conn, delta 9.19 KB/conn) vs Node.js **77.98 MB** RSS (79.85 KB/conn, delta 6.7 KB/conn) → **4.61× lower total RSS**.
- **Tail Latency (p99):** Rust **42.53 ms** (p50 0.7 ms) vs Node.js **93.95 ms** (p50 1.13 ms) → **2.21× lower p99 latency** at ~10423 deliveries/s.
- **CPU & Stability:** Rust avg **17.1%** CPU (0 drops) vs Node.js avg **28.3%** CPU (0 drops).

### `fanout-1500` — 1,500 connections in 1 single room, 5 senders @ 2 msg/s (~15k deliveries/s)
- **Memory:** Rust used **19.94 MB** RSS (13.61 KB/conn, delta 8.31 KB/conn) vs Node.js **78.58 MB** RSS (53.64 KB/conn, delta 4.83 KB/conn) → **3.94× lower total RSS**.
- **Tail Latency (p99):** Rust **86.78 ms** (p50 19.61 ms) vs Node.js **141.44 ms** (p50 32.37 ms) → **1.63× lower p99 latency** at ~15600 deliveries/s.
- **CPU & Stability:** Rust avg **22.1%** CPU (0 drops) vs Node.js avg **31.6%** CPU (0 drops).

## Additional Verified Pipeline Metrics

| Measurement | Result | Source |
|---|---|---|
| **LL-HLS live playback latency** | **~1.4 s** (1 s segments / 200 ms parts, `hls.js` low-latency mode) | M5 Playwright E2E (`scripts/e2e-web.ps1`) |
| **Live key-rotation RTMP kick** | **196 ms** end-to-end (~4 ms Rust → MediaMTX kick) | M2 E2E (`scripts/e2e-ingest.ps1`) |
| **Ingest / HLS egress measurement accuracy** | **+4.2%** vs configured 2,628 kbps; **2.86×** egress with 3 HLS viewers | M4 E2E (`scripts/e2e-telemetry.ps1`) |

## Caveats & WSL2 Limits

- Benchmarks run on a single developer machine inside Docker Desktop (WSL2 Linux VM) with `loadgen` sharing host CPU cores with the target container (though the target container is strictly cgroup-capped at `1.0 CPU` and `512 MB RAM`).
- `perMessageDeflate` is disabled on both Rust and Node.js so neither spends CPU on per-frame zlib compression; both serialize each broadcast JSON payload **once** before fanning out to room subscribers.
- Raw per-run JSON files are written to `bench/results/raw/` (gitignored) and the curated median dataset is committed at [`bench/results/summary.json`](../bench/results/summary.json).
