# Multi-stage Rust release build producing tiny runtime images for both `edge` and `loadgen`.
FROM rust:1-bookworm AS builder

WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY config ./config
COPY crates ./crates

RUN cargo build --release --workspace

# ---- Runtime stage: edge ----
FROM debian:bookworm-slim AS edge
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=builder /src/target/release/edge /usr/local/bin/edge
COPY config/pricing.yaml /app/config/pricing.yaml
ENV EDGE_LISTEN_ADDR=0.0.0.0:8080
ENV EDGE_PRICING_CONFIG_PATH=/app/config/pricing.yaml
EXPOSE 8080
CMD ["edge"]

# ---- Runtime stage: loadgen ----
FROM debian:bookworm-slim AS loadgen
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=builder /src/target/release/loadgen /usr/local/bin/loadgen
ENTRYPOINT ["loadgen"]
