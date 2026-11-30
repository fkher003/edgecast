// Point Prisma and ConfigModule at the dedicated test DB before importing AppModule.
const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  'postgresql://edgecast:edgecast@127.0.0.1:5432/edgecast_test?schema=public';
const INTERNAL_SECRET = 'test_internal_secret_12345';
const E2E_EVENTS_STREAM = 'edge:events:e2e';

process.env.DATABASE_URL = TEST_DB_URL;
process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
process.env.INTERNAL_API_SECRET = INTERNAL_SECRET;
process.env.JWT_ACCESS_SECRET = 'test_jwt_secret_for_e2e_only_32chars';
process.env.EDGE_EVENTS_STREAM = E2E_EVENTS_STREAM;

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Redis from 'ioredis';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { REFRESH_COOKIE_NAME } from '../src/auth/auth.types';
import { INTERNAL_SECRET_HEADER } from '../src/internal/internal-secret.guard';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  EDGE_CONTROL_CHANNEL,
  KeyRevokedEvent,
  RedisService,
  streamKeyRedisKey,
} from '../src/redis/redis.service';
import { hashStreamKey } from '../src/stream-keys/stream-key.crypto';

function extractCookie(setCookieHeader: string[] | string | undefined, name: string): string {
  const headers = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const found = headers.find((c) => c.startsWith(`${name}=`));
  if (!found) throw new Error(`Cookie ${name} not found in Set-Cookie header`);
  return found.split(';')[0];
}

describe('Control Plane (e2e against edgecast_test + Redis)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;
  const createdKeyHashes = new Set<string>();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
  });

  beforeEach(async () => {
    // Clean DB state between tests (cascades to refresh_tokens, channels, stream_keys, sessions)
    await prisma.user.deleteMany();
    if (createdKeyHashes.size > 0) {
      await redis.deleteStreamKeys(Array.from(createdKeyHashes));
      createdKeyHashes.clear();
    }
  });

  afterAll(async () => {
    await prisma.user.deleteMany();
    if (createdKeyHashes.size > 0) {
      await redis.deleteStreamKeys(Array.from(createdKeyHashes));
      createdKeyHashes.clear();
    }
    await redis.client.del(E2E_EVENTS_STREAM);
    await app.close();
  });

  it('GET /healthz reports PostgreSQL and Redis ok', async () => {
    const res = await request(app.getHttpServer()).get('/healthz').expect(200);
    expect(res.body).toEqual({ status: 'ok', postgres: 'ok', redis: 'ok' });
  });

  it('GET /docs-json serves Swagger OpenAPI document', async () => {
    const res = await request(app.getHttpServer()).get('/docs-json').expect(200);
    expect(res.body.info.title).toContain('EdgeCast');
    expect(res.body.paths['/auth/login']).toBeDefined();
    expect(res.body.paths['/channels/me/stream-keys']).toBeDefined();
    expect(res.body.paths['/internal/stream-keys/verify']).toBeDefined();
  });

  describe('Auth & Channel flow', () => {
    it('registers user + auto channel, rejects duplicate email (409) and duplicate slug (409)', async () => {
      const reg = await request(app.getHttpServer())
        .post('/auth/register')
        .send({
          email: 'Alice@Example.com',
          password: 'Password123!',
          displayName: 'Alice',
          slug: 'alice-tv',
        })
        .expect(201);

      expect(reg.body.accessToken).toEqual(expect.any(String));
      expect(reg.body.user.email).toBe('alice@example.com');
      expect(reg.body.channel.slug).toBe('alice-tv');
      expect(extractCookie(reg.headers['set-cookie'], REFRESH_COOKIE_NAME)).toContain(
        `${REFRESH_COOKIE_NAME}=`,
      );

      // Duplicate email (case-insensitive) -> 409
      await request(app.getHttpServer())
        .post('/auth/register')
        .send({
          email: 'alice@example.com',
          password: 'Password123!',
          displayName: 'Alice 2',
          slug: 'alice-two',
        })
        .expect(409);

      // Duplicate slug -> 409
      await request(app.getHttpServer())
        .post('/auth/register')
        .send({
          email: 'bob@example.com',
          password: 'Password123!',
          displayName: 'Bob',
          slug: 'alice-tv',
        })
        .expect(409);
    });

    it('logs in, accesses /auth/me, rotates refresh token, rejects revoked/expired refresh, logs out', async () => {
      await request(app.getHttpServer())
        .post('/auth/register')
        .send({
          email: 'bob@example.com',
          password: 'Password123!',
          displayName: 'Bob',
          slug: 'bob-live',
        })
        .expect(201);

      // Wrong password -> 401
      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'bob@example.com', password: 'WrongPassword!' })
        .expect(401);

      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'bob@example.com', password: 'Password123!' })
        .expect(200);

      const accessToken: string = loginRes.body.accessToken;
      const cookie1 = extractCookie(loginRes.headers['set-cookie'], REFRESH_COOKIE_NAME);

      // Protected route requires valid Bearer token
      await request(app.getHttpServer()).get('/auth/me').expect(401);
      const meRes = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);
      expect(meRes.body.email).toBe('bob@example.com');
      expect(meRes.body.channel.slug).toBe('bob-live');

      // Refresh issues a fresh refresh cookie and revokes the old one
      const refreshRes = await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('Cookie', [cookie1])
        .expect(200);
      expect(refreshRes.body.accessToken).toEqual(expect.any(String));
      const cookie2 = extractCookie(refreshRes.headers['set-cookie'], REFRESH_COOKIE_NAME);
      expect(cookie2).not.toBe(cookie1);

      // Old revoked refresh token -> 401
      await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('Cookie', [cookie1])
        .expect(401);

      // Force-expire cookie2 in DB -> 401
      await prisma.refreshToken.updateMany({
        where: { revokedAt: null },
        data: { expiresAt: new Date(Date.now() - 10_000) },
      });
      await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('Cookie', [cookie2])
        .expect(401);

      // Login again, then logout -> refresh fails with 401
      const login2 = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: 'bob@example.com', password: 'Password123!' })
        .expect(200);
      const cookie3 = extractCookie(login2.headers['set-cookie'], REFRESH_COOKIE_NAME);

      await request(app.getHttpServer())
        .post('/auth/logout')
        .set('Cookie', [cookie3])
        .expect(204);

      await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('Cookie', [cookie3])
        .expect(401);
    });

    it('updates own channel title and exposes public channel info by slug', async () => {
      const reg = await request(app.getHttpServer())
        .post('/auth/register')
        .send({
          email: 'carol@example.com',
          password: 'Password123!',
          displayName: 'Carol',
          slug: 'carol-dev',
        })
        .expect(201);

      await request(app.getHttpServer())
        .patch('/channels/me')
        .set('Authorization', `Bearer ${reg.body.accessToken}`)
        .send({ title: 'Rust Live Coding' })
        .expect(200);

      const pub = await request(app.getHttpServer())
        .get('/channels/carol-dev')
        .expect(200);
      expect(pub.body.title).toBe('Rust Live Coding');
      expect(pub.body.ownerDisplayName).toBe('Carol');
    });
  });

  describe('Stream Keys, Redis write-through & Internal Verify', () => {
    it('creates, lists (prefix only), rotates (evicts old Redis key + publishes key.revoked), revokes, and verifies on cache miss', async () => {
      const reg = await request(app.getHttpServer())
        .post('/auth/register')
        .send({
          email: 'streamer@example.com',
          password: 'Password123!',
          displayName: 'Streamer',
          slug: 'stream-one',
        })
        .expect(201);

      const token: string = reg.body.accessToken;
      const channelId: string = reg.body.channel.id;

      // 1. Create stream key -> plaintext returned once, written to Redis sk:{hash}
      const created = await request(app.getHttpServer())
        .post('/channels/me/stream-keys')
        .set('Authorization', `Bearer ${token}`)
        .expect(201);

      const key1: string = created.body.key;
      expect(key1).toMatch(/^live_[0-9A-Za-z]+$/);
      const hash1 = hashStreamKey(key1);
      createdKeyHashes.add(hash1);

      const cached1 = await redis.getStreamKey(hash1);
      expect(cached1).toEqual({ channelId, slug: 'stream-one' });

      // 2. List never exposes plaintext or hash
      const listRes = await request(app.getHttpServer())
        .get('/channels/me/stream-keys')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(listRes.body).toHaveLength(1);
      expect(listRes.body[0].keyPrefix).toBe(key1.slice(0, 12));
      expect(listRes.body[0].key).toBeUndefined();
      expect(listRes.body[0].keyHash).toBeUndefined();

      // 3. Subscribe to edge:control before rotating to verify key.revoked pub/sub event
      const sub = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
      const receivedEvents: KeyRevokedEvent[] = [];
      await sub.subscribe(EDGE_CONTROL_CHANNEL);
      sub.on('message', (_ch, msg) => {
        receivedEvents.push(JSON.parse(msg) as KeyRevokedEvent);
      });

      const rotated = await request(app.getHttpServer())
        .post('/channels/me/stream-keys/rotate')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      const key2: string = rotated.body.key;
      const key2Id: string = rotated.body.id;
      const hash2 = hashStreamKey(key2);
      createdKeyHashes.add(hash2);
      expect(rotated.body.revokedCount).toBe(1);
      expect(key2).not.toBe(key1);

      // Old key evicted from Redis, new key cached
      expect(await redis.getStreamKey(hash1)).toBeNull();
      expect(await redis.getStreamKey(hash2)).toEqual({ channelId, slug: 'stream-one' });

      // Wait briefly for Redis pub/sub delivery
      await new Promise((r) => setTimeout(r, 100));
      await sub.quit();
      expect(receivedEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'key.revoked',
            channelId,
            slug: 'stream-one',
          }),
        ]),
      );

      // 4. Internal verify endpoint: auth guard checks
      await request(app.getHttpServer())
        .post('/internal/stream-keys/verify')
        .send({ keyHash: hash2 })
        .expect(401);

      await request(app.getHttpServer())
        .post('/internal/stream-keys/verify')
        .set(INTERNAL_SECRET_HEADER, 'wrong-secret')
        .send({ keyHash: hash2 })
        .expect(401);

      // Simulate Redis cache miss by deleting hash2, then call internal verify -> repopulates cache
      await redis.client.del(streamKeyRedisKey(hash2));
      expect(await redis.getStreamKey(hash2)).toBeNull();

      const verified = await request(app.getHttpServer())
        .post('/internal/stream-keys/verify')
        .set(INTERNAL_SECRET_HEADER, INTERNAL_SECRET)
        .send({ keyHash: hash2, slug: 'stream-one' })
        .expect(200);

      expect(verified.body).toEqual({
        keyId: key2Id,
        channelId,
        slug: 'stream-one',
      });
      // Cache repopulated
      expect(await redis.getStreamKey(hash2)).toEqual({ channelId, slug: 'stream-one' });

      // Wrong slug -> 404
      await request(app.getHttpServer())
        .post('/internal/stream-keys/verify')
        .set(INTERNAL_SECRET_HEADER, INTERNAL_SECRET)
        .send({ keyHash: hash2, slug: 'other-channel' })
        .expect(404);

      // Revoked key (hash1) -> 404
      await request(app.getHttpServer())
        .post('/internal/stream-keys/verify')
        .set(INTERNAL_SECRET_HEADER, INTERNAL_SECRET)
        .send({ keyHash: hash1 })
        .expect(404);

      // 5. Explicit DELETE revoke removes hash2 from Redis and causes internal verify to return 404
      await request(app.getHttpServer())
        .delete(`/channels/me/stream-keys/${key2Id}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      expect(await redis.getStreamKey(hash2)).toBeNull();
      await request(app.getHttpServer())
        .post('/internal/stream-keys/verify')
        .set(INTERNAL_SECRET_HEADER, INTERNAL_SECRET)
        .send({ keyHash: hash2 })
        .expect(404);
    });
  });

  describe('Redis Streams lifecycle consumer (edge:events -> stream_sessions & session_metrics)', () => {
    it('consumes session.started + metrics.minute idempotently, finalizes costs on session.ended, and enforces IDOR protection on /sessions/:id/metrics', async () => {
      const reg = await request(app.getHttpServer())
        .post('/auth/register')
        .send({
          email: 'lifecycle@example.com',
          password: 'Password123!',
          displayName: 'Lifecycle',
          slug: 'life-chan',
        })
        .expect(201);

      const otherReg = await request(app.getHttpServer())
        .post('/auth/register')
        .send({
          email: 'intruder@example.com',
          password: 'Password123!',
          displayName: 'Intruder',
          slug: 'other-chan',
        })
        .expect(201);

      const token: string = reg.body.accessToken;
      const otherToken: string = otherReg.body.accessToken;
      const sourceId = 'rtmp-source-uuid-001';

      // Emit duplicate session.started events to verify idempotency
      for (let i = 0; i < 2; i++) {
        await redis.client.xadd(
          E2E_EVENTS_STREAM,
          '*',
          'type',
          'session.started',
          'slug',
          'life-chan',
          'sourceId',
          sourceId,
          'ts',
          '2026-11-30T12:00:00.000Z',
        );
      }

      // Emit duplicate metrics.minute events for the exact same bucket -> must stay 1 row
      for (let i = 0; i < 2; i++) {
        await redis.client.xadd(
          E2E_EVENTS_STREAM,
          '*',
          'type',
          'metrics.minute',
          'slug',
          'life-chan',
          'sourceId',
          sourceId,
          'minute',
          '2026-11-30T12:01:00.000Z',
          'ingestBytes',
          '18750000',
          'egressBytes',
          '56250000',
          'viewers',
          '3',
        );
      }

      // Poll until consumer persists session + metric
      let sessions: Array<{
        id: string;
        mediamtxSourceId: string;
        endedAt: string | null;
        ingestBytes: number;
        egressBytes: number;
        peakViewers: number;
        estCostCdnUsd: number;
        estCostSelfhostUsd: number;
      }> = [];
      for (let attempt = 0; attempt < 25; attempt++) {
        const res = await request(app.getHttpServer())
          .get('/channels/me/sessions')
          .set('Authorization', `Bearer ${token}`)
          .expect(200);
        sessions = res.body;
        if (sessions.length === 1 && sessions[0].peakViewers === 3) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      expect(sessions).toHaveLength(1);
      const sessionId = sessions[0].id;
      expect(sessions[0].mediamtxSourceId).toBe(sourceId);
      expect(sessions[0].endedAt).toBeNull();
      expect(sessions[0].peakViewers).toBe(3);

      // Emit session.ended with finalized totals and costs
      await redis.client.xadd(
        E2E_EVENTS_STREAM,
        '*',
        'type',
        'session.ended',
        'slug',
        'life-chan',
        'sourceId',
        sourceId,
        'ingestBytes',
        '37500000',
        'egressBytes',
        '112500000',
        'peakViewers',
        '5',
        'estCostCdnUsd',
        '0.009563',
        'estCostSelfhostUsd',
        '0.000457',
        'ts',
        '2026-11-30T12:02:00.000Z',
      );

      for (let attempt = 0; attempt < 25; attempt++) {
        const res = await request(app.getHttpServer())
          .get('/channels/me/sessions')
          .set('Authorization', `Bearer ${token}`)
          .expect(200);
        sessions = res.body;
        if (sessions[0]?.endedAt) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      expect(sessions).toHaveLength(1);
      expect(sessions[0].endedAt).toBe('2026-11-30T12:02:00.000Z');
      expect(sessions[0].ingestBytes).toBe(37500000);
      expect(sessions[0].egressBytes).toBe(112500000);
      expect(sessions[0].peakViewers).toBe(5);
      expect(sessions[0].estCostCdnUsd).toBeCloseTo(0.009563, 6);
      expect(sessions[0].estCostSelfhostUsd).toBeCloseTo(0.000457, 6);

      // Owner can read /sessions/:id/metrics -> sees exactly 1 idempotent minute row
      const metricsRes = await request(app.getHttpServer())
        .get(`/sessions/${sessionId}/metrics`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(metricsRes.body.session.id).toBe(sessionId);
      expect(metricsRes.body.metrics).toHaveLength(1);
      expect(metricsRes.body.metrics[0]).toEqual({
        minute: '2026-11-30T12:01:00.000Z',
        ingestBytes: 18750000,
        egressBytes: 56250000,
        viewers: 3,
      });

      // IDOR check: another authenticated user gets 403 Forbidden
      await request(app.getHttpServer())
        .get(`/sessions/${sessionId}/metrics`)
        .set('Authorization', `Bearer ${otherToken}`)
        .expect(403);

      // Unauthenticated request gets 401 Unauthorized
      await request(app.getHttpServer())
        .get(`/sessions/${sessionId}/metrics`)
        .expect(401);
    });
  });
});
