import { PrismaClient } from '@prisma/client';
import * as argon2 from 'argon2';
import Redis from 'ioredis';
import {
  extractKeyPrefix,
  hashStreamKey,
} from '../src/stream-keys/stream-key.crypto';
import { streamKeyRedisKey } from '../src/redis/redis.service';

const DEMO_EMAIL = 'demo@edgecast.local';
const DEMO_PASSWORD = 'demo1234!';
const DEMO_DISPLAY_NAME = 'EdgeCast Demo';
const DEMO_SLUG = process.env.SIM_SLUG ?? 'demo';
const DEMO_STREAM_KEY = process.env.SIM_KEY ?? 'live_devkey_change_me';

async function main() {
  const databaseUrl =
    process.env.DATABASE_URL ??
    'postgresql://edgecast:edgecast@127.0.0.1:5432/edgecast?schema=public';
  const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const redis = new Redis(redisUrl);

  try {
    const passwordHash = await argon2.hash(DEMO_PASSWORD, {
      type: argon2.argon2id,
    });

    const user = await prisma.user.upsert({
      where: { email: DEMO_EMAIL },
      update: { displayName: DEMO_DISPLAY_NAME },
      create: {
        email: DEMO_EMAIL,
        passwordHash,
        displayName: DEMO_DISPLAY_NAME,
      },
    });

    const channel = await prisma.channel.upsert({
      where: { slug: DEMO_SLUG },
      update: { title: 'EdgeCast Demo Stream' },
      create: {
        ownerId: user.id,
        slug: DEMO_SLUG,
        title: 'EdgeCast Demo Stream',
      },
    });

    const keyHash = hashStreamKey(DEMO_STREAM_KEY);
    const keyPrefix = extractKeyPrefix(DEMO_STREAM_KEY);

    await prisma.streamKey.upsert({
      where: { keyHash },
      update: { revokedAt: null },
      create: {
        channelId: channel.id,
        keyHash,
        keyPrefix,
      },
    });

    await redis.set(
      streamKeyRedisKey(keyHash),
      JSON.stringify({ channelId: channel.id, slug: channel.slug }),
    );

    console.log('Seeded demo account and channel:');
    console.log(`  email:      ${DEMO_EMAIL}`);
    console.log(`  password:   ${DEMO_PASSWORD}`);
    console.log(`  slug:       ${channel.slug}`);
    console.log(`  streamKey:  ${DEMO_STREAM_KEY} (sha256: ${keyHash.slice(0, 12)}...)`);
    console.log(`  redisKey:   ${streamKeyRedisKey(keyHash)}`);
  } finally {
    await redis.quit();
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
