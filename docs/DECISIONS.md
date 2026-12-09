# Architecture Decision Records — EdgeCast

Short, opinionated records of *why* the system looks the way it does. Each ADR follows:

> **Context** → **Decision** → **Alternatives considered** → **Consequences**

Status values: `Accepted` · `Planned (Mx)` (decided in principle, written up when implemented) · `Superseded by ADR-xxx`.

| ADR | Title | Status |
|---|---|---|
| [001](#adr-001--hybrid-architecture-nodejs-control-plane--rust-edge) | Hybrid architecture: Node.js control plane + Rust edge | Accepted |
| [002](#adr-002--mediamtx-as-a-passthrough-media-layer--telemetry-source) | MediaMTX as a passthrough media layer + telemetry source | Accepted |
| [003](#adr-003--stream-keys-sha-256-show-once-kick-on-revoke-fail-closed-hook) | Stream keys: SHA-256, show-once, kick on revoke, fail-closed hook | Accepted |
| [004](#adr-004--redis-streams-as-the-rust--node-boundary-single-db-writer) | Redis Streams as the Rust → Node boundary (single DB writer) | Accepted |
| [005](#adr-005--websocket-backpressure-rate-limiting-and-horizontal-scale-path) | WebSocket backpressure, rate limiting and horizontal-scale path | Accepted |
| [006](#adr-006--benchmark-methodology-rust-hub-vs-nodejs-ws) | Benchmark methodology: Rust hub vs Node.js `ws` | Accepted |
| [007](#adr-007--testing-strategy-on-windows--wsl2) | Testing strategy on Windows + WSL2 | Accepted |
| [008](#adr-008--transparent-cost-model--configpricingyaml) | Transparent cost model & `config/pricing.yaml` | Accepted |

---

## ADR-001 — Hybrid architecture: Node.js control plane + Rust edge

**Status:** Accepted (M0)

**Context.** A livestream platform has two very different workloads:
1. *Control plane* — users, auth, channels, stream keys, session history. Low QPS, CRUD-heavy, needs fast iteration, strong ORM/migrations, and a mature TypeScript ecosystem (Node/TS + PostgreSQL + Redis).
2. *Realtime/edge* — ingest auth on the hot path, thousands of long-lived WebSocket connections (chat, viewer count), telemetry polling. Memory per connection, tail latency and predictable behaviour under overload matter far more than developer velocity.

**Decision.**
- **NestJS + Prisma + PostgreSQL + Redis** for the control plane. It is the *only* writer to PostgreSQL.
- **Rust (tokio + axum)** for the edge engine: MediaMTX auth hook, WebSocket hub, telemetry + cost engine.
- **MediaMTX** for media (see ADR-002), **Next.js** for the UI.
- Services talk through Redis (cache + Streams + pub/sub) and a tiny internal HTTP API; no shared database access from Rust.

**Alternatives considered.**
- *All Node.js*: simplest, but a Node `ws` hub pays a GC'd heap + per-socket object overhead; we would have no measurable resource-efficiency advantage on the realtime tier. (We still build a Node `ws` hub — as the benchmark baseline, ADR-006.)
- *All Rust*: best efficiency, but the CRUD/auth part gains little from Rust and is slower to iterate on.
- *Go edge*: a valid choice; Rust chosen for no-GC memory predictability and compile-time concurrency safety.

**Consequences.**
- (+) Each language is used where it has a clear, measurable advantage; benchmarks make the claim falsifiable.
- (+) Rust edge is stateless apart from in-memory rooms → easy to restart/scale.
- (−) Two toolchains, two deployables, a contract (WS JSON protocol, Redis keys/events) that must be kept in sync manually (we deliberately skipped codegen to stay lean — mitigated by contract tests).

---

## ADR-002 — MediaMTX as a passthrough media layer + telemetry source

**Status:** Accepted (M0, telemetry part validated by spike — see below)

**Context.** Writing an RTMP/HLS stack from scratch is a multi-month effort with high maintenance risk and no product differentiation. The product goal is *cost transparency* and *resource efficiency*, which also argues against server-side transcoding (CPU is the most expensive part of live video infra after egress).

**Decision.**
- Use **MediaMTX** (pinned `1.21.4`, `-ffmpeg` image variant for healthcheck + simulator) for RTMP ingest and **LL-HLS** delivery (1 s segments, 200 ms parts). WebRTC/WHEP is a stretch goal.
- **No transcoding / no ABR**: the publisher's H.264/AAC is remuxed as-is. The simulator and OBS guide use a 1 s GOP so segments align.
- HLS muxers are created **on demand** (`hlsAlwaysRemux: no`) → channels with zero viewers cost no remux CPU.
- **Telemetry source:** the Rust edge polls the MediaMTX `1.21.4` Control API (`:9997`). The M0 empirical spike (`scripts/spike/telemetry-spike.ps1`, 2500k H.264 + 128k AAC ingest) resolved which routes and counters reflect real network traffic:
  - **Actual v3 routes** on `1.21.4`: `/v3/paths/list`, `/v3/hlsmuxers/list`, `/v3/rtmpconns/list` (no nested slash).
  - **Phase 1 (0 viewers, 12 s):** `paths[].bytesReceived` measured **2,757.4 kbps**; `paths[].bytesSent = 0`; no HLS muxer existed (`hlsAlwaysRemux: no` confirmed). `ffprobe` on LL-HLS returned `audio:aac, video:h264`.
  - **Phase 2 (2 active HLS viewers, 20 s, after `ffprobe` exited):**
    - `paths[].bytesReceived` delta: **2,673.6 kbps** (within +1.7% of configured 2,628k + container framing) → **use for ingest**.
    - `paths[].bytesSent` delta: **8,020.8 kbps** (**3.0×** ingest!) because `paths[].readers` still held 3 `hlsSession` entries (the 2 active viewers + the recently exited `ffprobe` session until idle timeout), and `paths[].bytesSent` counts internal fan-out bytes to every registered reader regardless of actual HTTP downloads.
    - `hlsmuxers[].bytesSent` delta: **5,508.6 kbps** (**2.06×** ingest — 2 real viewers + fMP4/HTTP framing) → **use for HLS egress**.
  - **Consequence for M4 poller:** accumulate ingest deltas from `/v3/paths/list` (`bytesReceived`) and HLS egress deltas from `/v3/hlsmuxers/list` (`bytesSent`), handling monotonic counter resets whenever an on-demand HLS muxer closes and reopens (`if current < prev { delta = current }`). Also use `paths[].tracks2` for resolution/codec metadata.

**Alternatives considered.**
- *nginx-rtmp*: unmaintained, no LL-HLS, no API.
- *SRS / Ant Media / Owncast*: heavier or more opinionated; MediaMTX is a single static binary with a clean v3 API and an HTTP auth hook — exactly the integration points we need.
- *Transcoding ladder (FFmpeg/GStreamer)*: better viewer experience on bad networks, but multiplies CPU cost per channel — out of scope, documented as future work.
- *Measuring egress with a Rust reverse proxy in front of HLS*: most precise per-viewer accounting, but adds a hop; kept as stretch goal "Rust HLS edge cache".

**Consequences.**
- (+) Near-zero CPU per channel (remux only), simple ops, industry-standard players (hls.js) work out of the box.
- (−) Viewers get a single quality; ~1.4–3 s glass-to-glass with LL-HLS (WebRTC would be < 1 s).
- (−) Telemetry is sampled (poll interval) — fine for cost dashboards, not for billing-grade accounting.

---

## ADR-003 — Stream keys: SHA-256, show-once, kick on revoke, fail-closed hook

**Status:** Accepted (M1–M2 — Control Plane, Rust Edge HTTP hook, and MediaMTX kick all implemented and verified end-to-end)

**Context.** Stream keys authenticate RTMP publishers (OBS / FFmpeg) at connection time. Unlike user passwords (chosen by humans, low entropy, checked rarely at login), stream keys are machine-generated high-entropy secrets checked on the ingest hot path and potentially leaked if a streamer accidentally shows their OBS screen.

**Decision.**
- **Format & display:** `live_` + Base62-encoded 32 random bytes (~256 bits of entropy). Plaintext is returned **once** on creation/rotation and never stored. Listings only expose a 12-character `keyPrefix` (`live_xxxxxxx`).
- **Hashing:** Store lowercase 64-char **SHA-256 hex** (`stream_keys.key_hash`, unique index) — *not* Argon2/bcrypt. User passwords still use `argon2id`.
- **Write-through Redis cache:** Creating or rotating a key writes `sk:{sha256hex} -> {"channelId","slug"}` to Redis. Revoking or rotating immediately deletes `sk:{oldHash}` from Redis and publishes `{"type":"key.revoked","channelId","slug","revokedAt"}` on Redis pub/sub channel `edge:control` so the Rust edge engine kicks active RTMP publishers via MediaMTX's verified `POST /v3/rtmpconns/kick/{id}` route (end-to-end rotate-to-kick measured at **196 ms** in M2).
- **Cache-miss fallback:** `POST /internal/stream-keys/verify` (guarded by a shared secret compared with `crypto.timingSafeEqual`, only exposed inside the Compose network) verifies `keyHash` (and optional `slug`) against PostgreSQL, repopulates `sk:{hash}` on hit, and updates `lastUsedAt`.
- **Slug binding & fail-closed:** On publish (`rtmp://host:1935/live/<slug>?key=live_...`), the Rust hook verifies that the key's `slug` matches the path `<slug>` (channel A's key cannot hijack channel B) and fails **closed** (HTTP `503` on upstream timeout/5xx → MediaMTX denies any non-20x response). MediaMTX uses `MTX_AUTHHTTPADDRESS` env override so host dev (`http://host.docker.internal:8080/hooks/mediamtx/auth`) and container mode (`http://edge:8080/hooks/mediamtx/auth`) share the exact same config.

**Alternatives considered.**
- *Argon2/bcrypt for stream keys*: unnecessary CPU burn for a 256-bit CSPRNG secret, and salted KDFs prevent O(1) indexed lookup by hash (you would have to carry a separate key ID in the RTMP URL or scan all active keys).
- *Storing plaintext/encrypted stream keys so streamers can "reveal" them later*: widens blast radius if the DB leaks; industry practice (Stripe API keys, GitHub PATs, Twitch rotate-only keys) is show-once + instant rotate.
- *Letting MediaMTX call NestJS directly*: works at low scale, but puts Node/Postgres directly on the media hot path and bypasses our Rust edge layer.

**Consequences.**
- (+) O(1) lookup in both Redis (`GET sk:{hash}`) and Postgres (`UNIQUE(key_hash)`), sub-millisecond cache hits.
- (+) DB dump reveals zero usable stream keys; revoking/rotating takes effect immediately even for an already-live RTMP connection.
- (−) Streamers cannot "re-view" a forgotten key — they must rotate it (good security trade-off).
- (−) If Redis is temporarily unreachable after a rotate, an old key could linger until Redis reconnects; mitigated by DB-first transaction + short timeouts + fail-closed hook.

---

## ADR-004 — Redis Streams as the Rust → Node boundary (single DB writer)

**Status:** Accepted (M2)

**Context.** When a stream starts, stops, or accumulates minute-level bandwidth metrics, the Rust edge engine observes those transitions directly from MediaMTX, while PostgreSQL (`stream_sessions`, `session_metrics`) is owned and migrated by the NestJS + Prisma control plane. We need a reliable handoff from Rust to Node without coupling Rust to the database schema or losing events during brief Control Plane restarts.

**Decision.**
- **Single database writer:** Only NestJS (`control-plane`) connects to PostgreSQL. Rust never imports a Postgres driver or touches tables directly.
- **Durable async handoff via Redis Streams:** Rust emits lifecycle events (`session.started`, `session.ended`, and `metrics.minute`) with `XADD edge:events * type ... slug ... sourceId ... ts ...`.
- **Consumer group + idempotency:** NestJS runs an `EdgeEventsConsumer` on a dedicated `ioredis` duplicate connection (`XREADGROUP GROUP control-plane <consumer> BLOCK 1000 STREAMS edge:events >`) and only `XACK`s after PostgreSQL commits. Writes are **idempotent** via `stream_sessions.mediamtx_source_id` (`UNIQUE`): duplicate `session.started` events perform a no-op upsert, and `session.ended` preserves the original `ended_at` and keeps the highest `ingest_bytes`.
- **Control channel (`edge:control`) stays Pub/Sub:** Unlike lifecycle events that must be persisted, `key.revoked` is an ephemeral real-time signal for currently running edge instances — fire-and-forget Redis Pub/Sub is the right fit because future publish attempts already fail against the evicted `sk:{hash}` cache.

**Alternatives considered.**
- *Rust writing directly to PostgreSQL (`sqlx`)*: fewer hops, but introduces two schema owners (Prisma migrations + Rust SQL queries), doubles connection pools, and violates service boundary clarity.
- *Rust calling NestJS HTTP webhooks for `session.started`/`session.ended`*: simpler at first, but drops events if NestJS is restarting or slow unless we build our own retry queue inside Rust.
- *Kafka / NATS JetStream*: great for high-throughput multi-team systems, unnecessary operational weight for a single-machine stack when Redis 7 is already present.

**Consequences.**
- (+) Clean ownership: Prisma is the single source of truth for PostgreSQL schema; Rust stays stateless and lightweight.
- (+) At-least-once delivery with buffering across short Control Plane restarts, verified by e2e idempotency tests.
- (−) Eventual consistency of ~1–2 s between stream start/stop and `stream_sessions` appearing in Postgres (acceptable for Studio history and dashboards).
- (−) Requires a dedicated blocking Redis connection in Node for `XREADGROUP BLOCK` so normal REST commands are never blocked.

---

## ADR-005 — WebSocket backpressure, rate limiting and horizontal-scale path

**Status:** Accepted (M3)

**Context.** A livestream chat/viewer hub is a classic 1-to-N fan-out workload with asymmetric consumers: one viral room can have thousands of concurrent viewers, some on slow mobile links, plus spammers trying to flood chat or exhaust server RAM with giant payloads or connection storms. Meanwhile, authenticating every chat frame against Node/Postgres would destroy latency and defeat the purpose of placing Rust on the realtime edge.

**Decision.**
- **Local JWT verification (no Node round-trip):** Rust verifies HS256 JWTs issued by `control-plane` (`jsonwebtoken` crate with shared `JWT_ACCESS_SECRET`), matching the exact `JwtPayload` schema (`sub`, `email`, `displayName`, `channelId`, `slug`, `exp`). Guests without a JWT can join rooms, count toward viewers, read the 50-message history, and receive live chat/status/telemetry; sending `chat` requires a verified JWT.
- **Per-connection RAM tuning:** Axum WebSocket upgrades are explicitly tuned with `read_buffer_size = 4 KiB`, `write_buffer_size = 0` (immediate flush, no buffered backlog), and `max_message_size = max_frame_size = 2 KiB` (default tungstenite buffers are much larger, which dominates memory at thousands of connections).
- **Zero-copy serialize-once fan-out:** Room messages (`chat`, `viewers`, `stream_status`, `telemetry`) are serialized to JSON **once** into a reference-counted `axum::extract::ws::Utf8Bytes` (`bytes::Bytes`) and broadcast via a bounded `tokio::sync::broadcast` channel (default capacity 256). Cloning for N receivers is an O(1) atomic refcount bump.
- **Backpressure & slow-consumer eviction:**
  - Every `sink.send` is bounded by `ws_send_timeout` (default 2 s). A stalled socket times out and is dropped immediately (`edge_ws_slow_consumer_disconnects_total{reason="send_timeout"}`).
  - Consumers that fall behind the bounded broadcast ring buffer receive `RecvError::Lagged(n)`, incrementing `lag_strikes`. Exceeding `ws_max_lag_strikes` (default 2) drops the consumer (`reason="lag_strikes"`), protecting fast viewers and bounding RAM.
  - Heartbeat `Ping` every 15 s drops silent half-open connections after 30 s without a `Pong`.
- **Rate limiting & admission control:**
  - Global connection cap via `tokio::sync::Semaphore` (`ws_max_connections`, default 10,000) + per-IP connection cap (`ws_max_conns_per_ip`) checked *before* WebSocket upgrade (returns HTTP `503`). RAII drop guards guarantee permits and room viewer counts never leak.
  - Chat spam protection via lock-free GCRA token buckets (`governor`): per-connection (3 msg/s, burst 5) and per-IP (50 msg/s, burst 100), returning `{ "type": "rate_limited", "retryAfterMs": ... }` without broadcasting.
- **Viewer-count coalescing:** Rapid join/leave bursts do *not* broadcast immediately (which would be O(N²) messages). A background ticker flushes `{ "type": "viewers", "count": N }` every 2 s only for rooms whose count changed.
- **In-memory ring buffer (no chat DB persistence):** Each room keeps a `VecDeque` of the latest 50 chat messages in RAM; late joiners receive it inside `joined.history`.
- **Horizontal-scale path (documented, deliberately deferred — YAGNI):**
  - Run N stateless `edge` replicas behind a WebSocket-capable L4/L7 load balancer (nginx / Envoy).
  - Fan out room chat across replicas via Redis Pub/Sub `chat:{slug}` (each replica publishes locally-originated chat once and forwards remote messages into its local room `broadcast::Sender`).
  - Aggregate global viewer counts using a Redis hash `viewers:{slug}` (`instanceId -> localCount` refreshed every 2 s with a 10 s key TTL); each replica sums the hash values when broadcasting `viewers`.

**Alternatives considered.**
- *Per-connection unbounded `mpsc` queue*: easy to write, but a single slow mobile client during a chat storm causes unbounded heap growth (OOM).
- *Immediate viewer-count broadcast on every join/leave*: 1,000 viewers joining in 5 s triggers ~500,000 frames instead of ~2,000–3,000.
- *Implementing Redis Pub/Sub multi-instance fan-out upfront*: adds complexity and network hops with zero benefit on a single-node deployment; keeping the design documented avoids YAGNI while keeping the scaling path explicit.
- *`ts-rs` codegen for WS types*: skipped to keep build/CI lean; a small hand-maintained `packages/contracts/ws-protocol.ts` mirrors `ws/protocol.rs`.

**Consequences.**
- (+) Bounded memory per connection and per room; slow consumers cannot degrade fast viewers or OOM the server.
- (+) Sub-millisecond auth and zero-copy fan-out provide a clean, measurable comparison against the Node.js `ws` baseline in M6.
- (−) Chat history disappears on edge restart (persistence via Redis Streams → Postgres is a clean future extension).
- (−) Single-instance hub until Redis Pub/Sub fan-out is enabled.

---

## ADR-006 — Benchmark methodology: Rust hub vs Node.js `ws`

**Status:** Accepted (M6 — full results in [`docs/BENCHMARKS.md`](./BENCHMARKS.md) and [`bench/results/summary.json`](../bench/results/summary.json))

**Context.** Claiming "Rust is faster and uses less memory" without reproducible, apples-to-apples evidence is unfalsifiable. At the same time, benchmarking high-concurrency WebSockets on a Windows laptop with Docker Desktop (WSL2) has real pitfalls: Windows host ephemeral-port exhaustion (~16k–28k ports per IP pair), container warm-heap drift across runs, clock skew if latency is measured across machines, and unfair comparisons where the baseline omits basic optimizations.

**Decision.**
- **Fair Node.js baseline (`bench/node-ws-baseline`):** Built on Node.js 22 + `ws` + `jsonwebtoken` implementing the **exact same protocol** and optimizations as Rust Edge: local HS256 JWT verification, serialize-once fan-out (`JSON.stringify` once per broadcast), `maxPayload: 2048`, `perMessageDeflate: false`, 50-message room ring buffer, 2 s coalesced viewer counts, and slow-consumer eviction on `bufferedAmount > 64 KiB`.
- **Identical cgroup caps (`docker-compose.bench.yml`):** Both `edge-bench` (Rust `--release`) and `node-ws-bench` run with `cpus: 1.0`, `mem_limit: 512m`, and `ulimits.nofile: 65536`. Both are cold-restarted before every single run.
- **In-network Rust `loadgen` (`crates/loadgen`):** Runs inside the same Docker bridge network (eliminating Windows host ephemeral-port and NAT bottlenecks). Senders embed both `clientTsMs` and microsecond timestamps; because senders and receivers share one container clock, `HdrHistogram` records zero-skew end-to-end broadcast latency (`p50`, `p95`, `p99`).
- **WSL2-safe reproducible scenarios (3 runs each, report median):**
  - `idle-3k` (3,000 connections, 10 rooms, 0 chat): Rust **30.65 MB** RSS / **4.4%** CPU vs Node **81.15 MB** RSS / **10.3%** CPU (**2.65×** lower RSS).
  - `chat-storm-1k` (1,000 connections / 20 rooms, ~10.4k deliveries/s): Rust **16.91 MB** RSS, **17.1%** CPU, **p99 42.53 ms** vs Node **77.98 MB** RSS, **28.3%** CPU, **p99 93.95 ms** (**4.61×** lower RSS, **2.21×** lower p99).
  - `fanout-1500` (1,500 connections in 1 room, ~15.6k deliveries/s): Rust **19.94 MB** RSS, **22.1%** CPU, **p99 86.78 ms** vs Node **78.58 MB** RSS, **31.6%** CPU, **p99 141.44 ms** (**3.94×** lower RSS, **1.63×** lower p99, **0 drops**).

**Alternatives considered.**
- *Running `k6` or Artillery from Windows host*: hits Windows ephemeral-port/loopback overhead and requires extra tooling; a small Rust `loadgen` crate inside Docker is self-contained, fast, and speaks our custom JSON protocol natively.
- *Pushing 20k–50k connections on WSL2*: unstable on a single 7.6 GB WSL2 VM where `loadgen` and target share memory/CPU; 1k–3k connections with 10k–15.6k msg/s fan-out cleanly saturates single-core differences with <1% RSS variance across runs.
- *Testing only Rust without a baseline*: numbers like "20 MB RSS" mean much less without a direct Node.js comparison under identical constraints.

**Consequences.**
- (+) Falsifiable, reproducible numbers (`npm run bench`) committed with machine spec and raw methodology.
- (+) Exposes real runtime nuances (e.g., Node's 71.5 MB cold baseline RSS absorbs small connection deltas into pre-allocated V8 heap pages, while Rust starts at 7.7 MB and scales predictably without GC tail spikes).
- (−) Single-host co-located `loadgen` means absolute p99 numbers reflect WSL2 scheduling noise as well as server overhead — valid for relative comparison, not bare-metal production capacity claims.

---

## ADR-007 — Testing strategy on Windows + WSL2

**Status:** Accepted (M0)

**Context.** Development happens on Windows with Docker Desktop (WSL2 backend). Testcontainers on this setup is slow (container per test suite) and occasionally flaky (named-pipe/socket discovery, Ryuk reaper).

**Decision.**
- Integration tests use the **long-running `postgres` and `redis` services from `docker-compose.yml`**. Postgres creates a dedicated `edgecast_test` database on first start (`infra/postgres/init/01-create-test-db.sql`); test suites reset their own schema/keys.
- Rust integration tests that need Redis/MediaMTX are `#[ignore]` by default and run locally with `cargo test -- --ignored`; CI runs only fmt/clippy/lint/unit tests (Playwright and full-stack tests run locally).
- An FFmpeg simulator (`scripts/simulate-stream.ps1` or compose profile `simulate`) replaces OBS in every end-to-end check.

**Consequences.**
- (+) Fast feedback, no extra moving parts, identical services to dev.
- (−) Tests require `docker compose up -d` first; parallel test runs must not share keys (prefix per suite).

---

## ADR-008 — Transparent cost model & `config/pricing.yaml`

**Status:** Accepted (M4)

**Context.** One of EdgeCast's core differentiators is making live streaming bandwidth cost visible in real time (comparing Cloud CDN pay-per-GB against self-hosted VPS economics). Hard-coding arbitrary dollar rates in source code would make the dashboard misleading and hard to audit; conversely, billing-grade per-request log aggregation is excessive for an operational dashboard.

**Decision.**
- **Real bytes, transparent pricing config:** Measured ingest (`paths[].bytesReceived`) and HTTP HLS egress (`hlsmuxers[].bytesSent`, chosen via the M0 spike in ADR-002) are real counters polled from MediaMTX. Pricing profiles live in [`config/pricing.yaml`](../config/pricing.yaml) (also embedded as fallback and exposed at `GET /pricing`) with explicit public source URLs and `verified_at` dates (`2026-11-30`). All UI/API figures are labeled **estimated**.
- **Safe counter-reset accounting:** Because `hlsAlwaysRemux: no` destroys idle HLS muxers, `hlsmuxers[].bytesSent` resets to `0` when viewers return. The Rust tracker uses `monotonic_delta(prev, current)` (treating `current < prev` as a reset with delta `current`) so cumulative session egress never underflows or loses bytes.
- **Formulas (decimal GB, 10^9 bytes = 1 GB, matching CDN/VPS billing):**
  - **Cloud CDN (tiered):** integrates across cumulative GB tiers (e.g., AWS CloudFront US/EU on-demand: \$0.085/GB first 10 TB, \$0.080/GB next 40 TB, \$0.060/GB next 100 TB, \$0.040/GB above; plus a flat \$0.01/GB budget CDN reference).
  - **Self-host VPS:** amortizes monthly compute over 730 h/month plus bandwidth overage above the included monthly TB allowance (e.g., Hetzner Cloud EU: \$10/mo with 20 TB included and \$1.10/TB overage; Hetzner Singapore: \$12/mo with 1 TB included and \$8.00/TB overage).
- **Live push + durable time-series:** Rust broadcasts `telemetry` over WebSocket every 2 s to viewers/studio, emits `metrics.minute` to Redis Streams every 60 s (`EDGE_METRICS_FLUSH_SEC`) for idempotent upsert into `session_metrics`, and finalizes `ingestBytes`, `egressBytes`, `peakViewers`, `estCostCdnUsd`, `estCostSelfhostUsd` on `session.ended`. `GET /sessions/:id/metrics` verifies JWT + channel ownership (`403` on cross-channel IDOR).

**Alternatives considered.**
- *Fetching live provider pricing APIs (AWS Price List API)*: huge JSON payloads, frequent format changes, unnecessary runtime dependency.
- *Billing-grade HTTP proxy byte counting*: highest accuracy per viewer, deferred to stretch goal "Rust HLS edge cache".

**Consequences.**
- (+) Anyone can edit `config/pricing.yaml` to model their own cloud/VPS contract without recompiling; unit tests verify tiered math against hand calculations.
- (+) Regional nuance (EU 20 TB cheap vs APAC 1 TB expensive) is explicit instead of hidden behind a single "self-host is always free" claim.
- (−) Polled counters are sampled every 1–2 s and do not include TCP/TLS handshake overhead (~3–5%); clearly disclosed as estimates.
