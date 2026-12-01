# Multi-stage production build for EdgeCast Control Plane (NestJS + Prisma)
FROM node:22-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/control-plane/package.json ./apps/control-plane/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY bench/node-ws-baseline/package.json ./bench/node-ws-baseline/package.json

RUN npm ci --workspace=control-plane --include-workspace-root

COPY apps/control-plane ./apps/control-plane
RUN npm run prisma:generate -w control-plane && npm run build -w control-plane

FROM node:22-slim AS runner

RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app

ENV NODE_ENV=production
ENV CONTROL_PLANE_PORT=4000

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/control-plane/package.json ./apps/control-plane/package.json
COPY --from=builder /app/apps/control-plane/dist ./apps/control-plane/dist
COPY --from=builder /app/apps/control-plane/prisma ./apps/control-plane/prisma
# Keep minimal TS helpers imported by `prisma/seed.ts` so `docker compose exec control-plane npm run seed -w control-plane` works out of the box.
COPY --from=builder /app/apps/control-plane/src/stream-keys/stream-key.crypto.ts ./apps/control-plane/src/stream-keys/stream-key.crypto.ts
COPY --from=builder /app/apps/control-plane/src/redis/redis.service.ts ./apps/control-plane/src/redis/redis.service.ts

EXPOSE 4000

CMD ["sh", "-c", "npx --workspace=control-plane prisma migrate deploy && node apps/control-plane/dist/main.js"]
