# EdgeCast System Architecture

EdgeCast separates **control-plane state management** (NestJS + Prisma + PostgreSQL) from **latency-sensitive realtime workloads** (Rust + Tokio + Axum) and delegates video remuxing to **MediaMTX** (passthrough RTMP → LL-HLS, zero server transcode).

---

## 1. Hybrid Architecture Overview

```mermaid
flowchart LR
  subgraph Clients
    OBS["OBS / FFmpeg Simulator"]
    Viewer["Viewer Browser (Next.js)"]
    Studio["Studio Browser (Next.js)"]
  end

  subgraph Media["Media Plane (Docker)"]
    MTX["MediaMTX 1.21.4\nRTMP :1935 -> LL-HLS :8888\nControl API :9997"]
  end

  subgraph Edge["Realtime & Edge Engine (Rust :8080)"]
    AUTH["HTTP Auth Hook\n/hooks/mediamtx/auth"]
    HUB["WebSocket Hub /ws\nLocal HS256 JWT · GCRA · Backpressure"]
    POLL["Telemetry Poller +\nCost Engine (pricing.yaml)"]
    KICK["Revocation Listener\nedge:control Pub/Sub"]
  end

  subgraph CP["Control Plane (NestJS :4000)"]
    API["REST API + Swagger /docs\nAuth · Channels · Stream Keys · Sessions"]
    CONS["Redis Streams Consumer\nXREADGROUP + Idempotent Upsert"]
  end

  PG[("PostgreSQL 16\nSingle Writer: NestJS")]
  RD[("Redis 7\nCache · Streams · Pub/Sub")]

  OBS -- "RTMP publish" --> MTX
  MTX -- "POST publish auth" --> AUTH
  AUTH -- "GET sk:{sha256}" --> RD
  AUTH -. "cache miss\nx-internal-secret" .-> API

  POLL -- "poll /v3/paths + /v3/hlsmuxers" --> MTX
  POLL -- "2s WS telemetry push" --> HUB
  POLL -- "XADD edge:events" --> RD
  CONS -- "XREADGROUP + XACK" --> RD
  CONS --> PG

  API --> PG
  API -- "write-through sk:{hash}\nPUBLISH key.revoked" --> RD
  RD -- "edge:control" --> KICK
  KICK -- "POST /v3/rtmpconns/kick/{id}" --> MTX

  Viewer -- "LL-HLS (.m3u8 / .m4s)" --> MTX
  Viewer -- "WS /ws (guest or JWT)" --> HUB
  Studio -- "REST + JWT/Cookie" --> API
  Studio -- "WS /ws + GET /pricing" --> HUB
```

### Service & Port Map

| Service | Runtime | Port(s) | Responsibility |
|---|---|---|---|
| `web` | Next.js 15 + React 19 | `3000` | Watch page (`/c/[slug]`, `hls.js` LL-HLS + chat + cost panel) & Studio (`/studio`, `uPlot` + stream keys + session history) |
| `control-plane` | NestJS 11 + Prisma | `4000` | Auth (Argon2id + HS256 JWT + refresh cookies), channels, stream keys, session persistence, Swagger (`/docs`), **sole PostgreSQL writer** |
| `edge` | Rust (`tokio` + `axum 0.8`) | `8080` | MediaMTX ingest auth hook, zero-copy WebSocket hub (`/ws`), telemetry poller, cost engine (`/pricing`), Prometheus `/metrics` |
| `mediamtx` | MediaMTX `1.21.4` | `1935`, `8888`, `9997` (internal) | RTMP ingest, on-demand LL-HLS remuxing (`hlsAlwaysRemux: no`, 1 s segments / 200 ms parts), Control API |
| `postgres` | PostgreSQL 16 | `5432` (localhost) | Durable storage (`users`, `refresh_tokens`, `channels`, `stream_keys`, `stream_sessions`, `session_metrics`) |
| `redis` | Redis 7.4 | `6379` (localhost) | `sk:{sha256}` key cache, `edge:events` stream, `edge:control` revocation pub/sub |

---

## 2. RTMP Ingest Auth & Live Key Revocation (196 ms Kick)

Stream keys use `live_` + Base62(32 random bytes) (~256 bits of entropy), displayed once and persisted only as lowercase 64-char **SHA-256 hex** for O(1) indexed lookup.

```mermaid
sequenceDiagram
  participant P as OBS / FFmpeg
  participant M as MediaMTX
  participant E as Rust Edge
  participant R as Redis
  participant N as NestJS Control Plane
  participant D as PostgreSQL

  Note over P,D: A. Ingest Authorization (Fail-Closed + Slug Binding)
  P->>M: RTMP publish live/demo?key=live_xxx
  M->>E: POST /hooks/mediamtx/auth {action:"publish", path:"live/demo", query:"key=live_xxx"}
  E->>E: validate slug + sha256(key)
  E->>R: GET sk:{hash} (timeout 1.5s)
  alt Redis cache hit
    R-->>E: {channelId, slug}
    E->>E: assert cached.slug == path.slug
    E-->>M: 200 OK (or 401 on slug mismatch)
  else Redis cache miss
    E->>N: POST /internal/stream-keys/verify (x-internal-secret, timingSafeEqual)
    N->>D: SELECT stream_keys WHERE key_hash = $1 AND revoked_at IS NULL
    alt Active & slug matches
      N->>R: SET sk:{hash} (repopulate cache)
      N-->>E: 200 {channelId, slug}
      E-->>M: 200 OK
    else Not found / revoked
      N-->>E: 404 Not Found
      E-->>M: 401 Unauthorized
    else Upstream timeout / 5xx
      E-->>M: 503 Service Unavailable (fail-closed -> publish denied)
    end
  end

  Note over P,D: B. Instant Revocation While Live (measured: 196 ms end-to-end)
  N->>D: TX: revoke old key(s) + insert new key
  N->>R: DEL sk:{oldHash} + SET sk:{newHash}
  N->>R: PUBLISH edge:control {type:"key.revoked", slug:"demo"}
  R-->>E: key.revoked (~1 ms)
  E->>M: GET /v3/rtmpconns/list -> POST /v3/rtmpconns/kick/{id} (~4 ms)
  M--xP: TCP/RTMP connection terminated immediately
```

---

## 3. Telemetry Poller, Cost Engine & Redis Streams Persistence

Empirically validated on MediaMTX `1.21.4` during the M0 spike (see [ADR-002](./DECISIONS.md#adr-002--mediamtx-as-a-passthrough-media-layer--telemetry-source)):
- **Ingest bytes** come from `GET /v3/paths/list` (`paths[].bytesReceived`).
- **True HTTP HLS egress bytes** come from `GET /v3/hlsmuxers/list` (`hlsmuxers[].bytesSent`) — avoiding the stale-reader overcount observed on `paths[].bytesSent`.
- Because `hlsAlwaysRemux: no` tears down idle muxers, `monotonic_delta(prev, current)` safely absorbs counter resets (`current < prev -> delta = current`) without underflow or byte loss.

```mermaid
flowchart TB
  MTX["MediaMTX v3 API\n/v3/paths/list (bytesReceived)\n/v3/hlsmuxers/list (bytesSent)"]
  TRACK["Rust SessionTracker (1s poll)\nmonotonic_delta + peak_viewers from WsHub"]
  COST["Rust CostEngine\nconfig/pricing.yaml (decimal GB)\nTiered Cloud CDN vs VPS Compute + Overage"]
  WS["WsHub Broadcast (every 2s)\nZero-copy Utf8Bytes telemetry frames"]
  STREAM["Redis Stream: edge:events\nsession.started | metrics.minute (60s) | session.ended"]
  CONS["NestJS EdgeEventsConsumer\nXREADGROUP GROUP control-plane BLOCK 1000\nXACK only after DB commit"]
  DB[("PostgreSQL\nstream_sessions (UNIQUE mediamtx_source_id)\nsession_metrics (PK session_id, minute)")]

  MTX --> TRACK
  TRACK --> COST
  COST --> WS
  TRACK --> STREAM
  COST --> STREAM
  STREAM --> CONS
  CONS --> DB
```

---

## 4. Redis Keyspace & Failure Modes

### Redis Keyspace

| Key / Channel | Type | Writer | Reader | Purpose |
|---|---|---|---|---|
| `sk:{sha256hex}` | String (JSON) | `control-plane` | `edge` | Write-through stream key cache `{channelId, slug}` |
| `edge:control` | Pub/Sub | `control-plane` | `edge` | Ephemeral `key.revoked` signal for live RTMP kick |
| `edge:events` | Stream (`control-plane` group) | `edge` | `control-plane` | Durable at-least-once lifecycle & minute metrics handoff |

### Degradation & Backpressure Rules

| Failure / Overload Condition | Behavior |
|---|---|
| Redis or Control Plane unreachable during RTMP publish | **Fail-closed** (`HTTP 503` → MediaMTX denies publish) |
| Control Plane briefly restarts during live stream | Events buffer safely in Redis Stream `edge:events`; replayed & upserted idempotently on reconnect |
| Slow WebSocket client stops reading during chat burst | Bounded broadcast ring (256) + `send_timeout` (2 s) + `lag_strikes` drop the slow socket without affecting fast viewers or growing RAM |
| Chat spam flood | Per-connection (3 msg/s, burst 5) & per-IP (50 msg/s, burst 100) lock-free GCRA (`governor`) returns `rate_limited` without broadcasting |
| Global WS connection storm | `tokio::sync::Semaphore` rejects excess upgrades with `HTTP 503` before WebSocket handshake |
| HLS muxer closes & reopens (`hlsAlwaysRemux: no`) | `monotonic_delta` preserves cumulative session egress bytes across counter resets |
