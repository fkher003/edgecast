# EdgeCast

[![CI](https://github.com/fkher003/edgecast/actions/workflows/ci.yml/badge.svg)](https://github.com/fkher003/edgecast/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](./LICENSE)

**Resource-efficient livestreaming platform with real-time bandwidth & cost transparency** — pairing a **NestJS + PostgreSQL + Redis** control plane with a low-footprint **Rust (`tokio` + `axum`)** realtime edge engine and **MediaMTX** LL-HLS delivery.

> Built to prove two claims with reproducible numbers:
> 1. Putting **Rust** specifically on the realtime WebSocket & ingest hot path cuts memory footprint by **2.65×–4.61×** and tail latency (`p99`) by **1.63×–2.21×** compared to an equally optimized Node.js `ws` hub under identical `1 CPU / 512 MB` Docker cgroup limits.
> 2. Streaming **real measured HLS egress bytes** alongside transparent, sourced pricing profiles (`config/pricing.yaml`) exposes the true Cloud CDN vs. self-hosted VPS economics live on screen.

---

## Architecture at a Glance

```mermaid
flowchart LR
  OBS["OBS / FFmpeg"] -- "RTMP :1935" --> MTX["MediaMTX\nLL-HLS :8888"]
  MTX -- "HTTP auth hook\n(fail-closed)" --> EDGE["Rust Edge :8080\nAuth · WS Hub · Cost Engine"]
  EDGE -- "GET sk:{hash}\nXADD edge:events" --> REDIS[("Redis 7")]
  CP["NestJS Control Plane :4000\nAuth · Channels · Stream Keys"] -- "write-through\nXREADGROUP" --> REDIS
  CP -- "Sole DB writer" --> PG[("PostgreSQL 16")]
  WEB["Next.js Web :3000\n/c/[slug] & /studio"] -- "LL-HLS" --> MTX
  WEB -- "WS /ws + /pricing" --> EDGE
  WEB -- "REST + JWT/Cookie" --> CP
```

Full sequence diagrams, Redis keyspace, and failure modes: **[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)** · All 8 Architecture Decision Records: **[`docs/DECISIONS.md`](./docs/DECISIONS.md)**.

---

## Live Screenshots

| Watch Page (`/c/demo`) — LL-HLS (`~1.4s`), Live Chat & Cost Transparency | Studio Dashboard (`/studio`) — `uPlot` Bitrate Chart, Stream Keys & Sessions |
|---|---|
| ![EdgeCast Watch Page](./docs/assets/watch-demo.png) | ![EdgeCast Studio Dashboard](./docs/assets/studio-dashboard.png) |

---

## Verified Benchmark & Pipeline Highlights

Head-to-head WebSocket benchmarks run inside Docker with **identical cgroup limits (`cpus: 1.0`, `mem_limit: 512m`)**, cold container restart before every run, **3 iterations per scenario (median)**, and **0 drops** across all 18 runs. Both Rust and Node.js `ws` use local HS256 JWT verification, serialize-once fan-out, `perMessageDeflate: false`, and 2 s coalesced viewer counts.

| Metric / Scenario | Rust Edge (`tokio` + `axum`) | Node.js 22 (`ws`) | Improvement |
|---|---:|---:|---:|
| **`idle-3k`** (3,000 conns, 10 rooms) — Steady RSS | **30.65 MB** (`10.46 KB/conn`) | 81.15 MB (`27.70 KB/conn`) | **2.65× less RAM** |
| **`chat-storm-1k`** (1,000 conns, ~10.4k deliv/s) — RSS / p95 / p99 | **16.91 MB** · **1.97 ms** · **42.53 ms** | 77.98 MB · 11.02 ms · 93.95 ms | **4.61× less RAM · 5.6× lower p95 · 2.21× lower p99** |
| **`fanout-1500`** (1,500 conns in **1 room**, ~15.6k deliv/s) — RSS / p99 / CPU | **19.94 MB** · **86.78 ms** · **22.1%** | 78.58 MB · 141.44 ms · 31.6% | **3.94× less RAM · 1.63× lower p99 · 30% less CPU** |
| **Live Stream Key Rotation → RTMP Kick** | **196 ms** end-to-end (~4 ms Rust → MediaMTX) | — | Instant hijack mitigation |
| **LL-HLS Playback Latency** (`hls.js` low-latency) | **~1.4 s** (1 s seg / 200 ms parts, passthrough H.264) | — | Zero server transcode CPU |
| **Telemetry Accuracy** (`2500k+128k`, 3 HLS viewers) | Ingest `+4.2%` · Egress `2.86×` · Byte-exact DB totals | — | Safe across muxer counter resets |

Full methodology, machine specs, caveats, and raw JSON summary: **[`docs/BENCHMARKS.md`](./docs/BENCHMARKS.md)** · **[`bench/results/summary.json`](./bench/results/summary.json)**.

---

## Quickstart (Full-Stack Docker — 3 Commands, No OBS Required)

Prerequisites: **Docker Desktop** (Compose v2+). No local Rust, Node, or OBS needed.

```bash
# 1. Build & start the full stack (Postgres, Redis, MediaMTX, Control Plane, Rust Edge, Next.js Web)
docker compose up -d --build --wait

# 2. Seed the demo account (`demo@edgecast.local` / `demo1234!`) and dev stream key into Postgres + Redis
docker compose exec control-plane npm run seed -w control-plane

# 3. Start the built-in FFmpeg synthetic RTMP publisher (no OBS needed)
docker compose --profile simulate up -d stream-sim
```

Open right away:
- **Watch Live Demo:** [http://localhost:3000/c/demo](http://localhost:3000/c/demo)
- **Studio Dashboard:** [http://localhost:3000/studio](http://localhost:3000/studio) (`demo@edgecast.local` / `demo1234!`)
- **Swagger API Docs:** [http://localhost:4000/docs](http://localhost:4000/docs)
- **Edge Pricing & Prometheus Metrics:** [http://localhost:8080/pricing](http://localhost:8080/pricing) · [http://localhost:8080/metrics](http://localhost:8080/metrics)

To stop everything cleanly (keeping Postgres volume):
```bash
docker compose --profile simulate down
```

---

## Local Development, Tests & Benchmarks

For fast inner-loop development on Windows + Docker (running only `postgres`, `redis`, `mediamtx` in Compose and apps on host):

```powershell
# Start infra only (set MTX_AUTHHTTPADDRESS so MediaMTX reaches host `cargo run`)
$env:MTX_AUTHHTTPADDRESS = "http://host.docker.internal:8080/hooks/mediamtx/auth"
docker compose up -d --wait postgres redis mediamtx

# Run all automated CI checks locally
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace                          # 22 unit + wiremock + tokio-tungstenite WS tests
cargo test --workspace -- --ignored             # local Redis integration test
npm.cmd run lint                                # ESLint for control-plane & web
npm.cmd run test -w control-plane               # 13 unit tests (no Docker)
npm.cmd run test:e2e -w control-plane           # 7 e2e tests on edgecast_test DB + Redis

# End-to-end live verification scripts & reproducible benchmarks
npm.cmd run e2e:ingest                          # Auth hook, slug binding, Redis Streams lifecycle, 196ms kick
npm.cmd run e2e:telemetry                       # Real 2500k ingest + 3 HLS viewers + WS telemetry + DB verification
npm.cmd run e2e:web                             # Playwright 2-tab live LL-HLS playback, chat & cost UI
npm.cmd run bench                               # Full 18-run Rust vs Node.js `ws` Docker benchmark
```

---

## Repository Layout

```text
edgecast/
├─ crates/
│  ├─ edge/                 # Rust realtime edge: auth hook, WS hub, MediaMTX poller, cost engine
│  └─ loadgen/              # Rust WebSocket load generator with HdrHistogram latency reporting
├─ apps/
│  ├─ control-plane/        # NestJS 11 + Prisma: auth, channels, stream keys, Redis Streams consumer
│  └─ web/                  # Next.js 15 App Router: Watch (/c/[slug]), Studio (/studio), Playwright E2E
├─ packages/contracts/      # Shared TypeScript WebSocket protocol contract
├─ bench/
│  ├─ node-ws-baseline/     # Fair Node.js 22 + `ws` benchmark hub
│  └─ results/summary.json  # Curated median benchmark dataset
├─ config/pricing.yaml      # Sourced CloudFront / Budget CDN / Hetzner EU & SG pricing profiles
├─ infra/{mediamtx,postgres}/
├─ scripts/                 # FFmpeg simulators, M0 spike, E2E suites, benchmark runner
└─ docs/                    # ARCHITECTURE.md, DECISIONS.md (8 ADRs), BENCHMARKS.md
```

---

## Documentation

- **[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)** — Mermaid diagrams (hybrid topology, ingest auth & kick sequence, telemetry pipeline), Redis keyspace, failure modes.
- **[`docs/BENCHMARKS.md`](./docs/BENCHMARKS.md)** — Reproducible Rust vs. Node.js `ws` benchmark report with machine specs and caveats.
- **[`docs/DECISIONS.md`](./docs/DECISIONS.md)** — 8 core Architecture Decision Records (Context → Decision → Alternatives → Consequences).

---

## What I'd Do Next (Stretch Roadmap)

1. **Rust HLS Edge Cache (`moka` + request coalescing / single-flight):** Place a lightweight Rust HTTP reverse proxy in front of MediaMTX to cache `.m4s` segments in RAM, collapse concurrent viewer misses, and account exact per-viewer egress bytes.
2. **WebRTC / WHEP Playback Toggle:** Enable MediaMTX WebRTC for sub-second (`< 500 ms`) interactive mode alongside LL-HLS.
3. **Multi-Instance Horizontal WebSocket Scaling:** Wire Redis Pub/Sub `chat:{slug}` fan-out and TTL-backed `viewers:{slug}` hash aggregation across N stateless `edge` replicas (design documented in [ADR-005](./docs/DECISIONS.md#adr-005--websocket-backpressure-rate-limiting-and-horizontal-scale-path)).
4. **Adaptive Bitrate (ABR) Transcoding Workers:** Decouple optional GPU/FFmpeg transcoding workers for multi-rendition (`1080p/720p/480p`) delivery when budget permits.
