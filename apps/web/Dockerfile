# Multi-stage production build for EdgeCast Web (Next.js 15 App Router)
FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/control-plane/package.json ./apps/control-plane/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY bench/node-ws-baseline/package.json ./bench/node-ws-baseline/package.json

RUN npm ci --workspace=web --include-workspace-root

COPY packages/contracts ./packages/contracts
COPY apps/web ./apps/web

ARG NEXT_PUBLIC_CONTROL_PLANE_URL=http://localhost:4000
ARG NEXT_PUBLIC_EDGE_HTTP_URL=http://localhost:8080
ARG NEXT_PUBLIC_EDGE_WS_URL=ws://localhost:8080/ws
ARG NEXT_PUBLIC_HLS_BASE_URL=http://localhost:8888
ARG NEXT_PUBLIC_RTMP_INGEST_URL=rtmp://localhost:1935/live

ENV NEXT_PUBLIC_CONTROL_PLANE_URL=$NEXT_PUBLIC_CONTROL_PLANE_URL
ENV NEXT_PUBLIC_EDGE_HTTP_URL=$NEXT_PUBLIC_EDGE_HTTP_URL
ENV NEXT_PUBLIC_EDGE_WS_URL=$NEXT_PUBLIC_EDGE_WS_URL
ENV NEXT_PUBLIC_HLS_BASE_URL=$NEXT_PUBLIC_HLS_BASE_URL
ENV NEXT_PUBLIC_RTMP_INGEST_URL=$NEXT_PUBLIC_RTMP_INGEST_URL
ENV NEXT_TELEMETRY_DISABLED=1

RUN npm run build -w web && npm prune --omit=dev

FROM node:22-slim AS runner

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/web/package.json ./apps/web/package.json
COPY --from=builder /app/apps/web/next.config.ts ./apps/web/next.config.ts
COPY --from=builder /app/apps/web/.next ./apps/web/.next

EXPOSE 3000

CMD ["npm", "run", "start", "-w", "web"]
