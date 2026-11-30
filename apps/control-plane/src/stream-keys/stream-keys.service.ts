import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import {
  extractKeyPrefix,
  generateStreamKey,
  hashStreamKey,
} from './stream-key.crypto';

export interface CreatedStreamKeyResponse {
  id: string;
  key: string; // Plaintext — returned once and never stored
  keyPrefix: string;
  createdAt: Date;
}

@Injectable()
export class StreamKeysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async create(channelId: string, slug: string): Promise<CreatedStreamKeyResponse> {
    const plaintext = generateStreamKey();
    const keyHash = hashStreamKey(plaintext);
    const keyPrefix = extractKeyPrefix(plaintext);

    const record = await this.prisma.streamKey.create({
      data: {
        channelId,
        keyHash,
        keyPrefix,
      },
    });

    await this.redis.setStreamKey(keyHash, { channelId, slug });

    return {
      id: record.id,
      key: plaintext,
      keyPrefix: record.keyPrefix,
      createdAt: record.createdAt,
    };
  }

  async list(channelId: string) {
    return this.prisma.streamKey.findMany({
      where: { channelId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        keyPrefix: true,
        createdAt: true,
        lastUsedAt: true,
        revokedAt: true,
      },
    });
  }

  async rotate(channelId: string, slug: string) {
    const plaintext = generateStreamKey();
    const newHash = hashStreamKey(plaintext);
    const keyPrefix = extractKeyPrefix(plaintext);
    const now = new Date();

    const { created, oldHashes } = await this.prisma.$transaction(async (tx) => {
      const activeKeys = await tx.streamKey.findMany({
        where: { channelId, revokedAt: null },
        select: { id: true, keyHash: true },
      });

      if (activeKeys.length > 0) {
        await tx.streamKey.updateMany({
          where: { id: { in: activeKeys.map((k) => k.id) } },
          data: { revokedAt: now },
        });
      }

      const newRecord = await tx.streamKey.create({
        data: {
          channelId,
          keyHash: newHash,
          keyPrefix,
        },
      });

      return {
        created: newRecord,
        oldHashes: activeKeys.map((k) => k.keyHash),
      };
    });

    await this.redis.deleteStreamKeys(oldHashes);
    await this.redis.setStreamKey(newHash, { channelId, slug });
    await this.redis.publishKeyRevoked(channelId, slug);

    return {
      id: created.id,
      key: plaintext,
      keyPrefix: created.keyPrefix,
      createdAt: created.createdAt,
      revokedCount: oldHashes.length,
    };
  }

  async revoke(channelId: string, slug: string, keyId: string) {
    const existing = await this.prisma.streamKey.findFirst({
      where: { id: keyId, channelId },
    });

    if (!existing) {
      throw new NotFoundException('Stream key not found');
    }

    const revokedAt = existing.revokedAt ?? new Date();
    if (!existing.revokedAt) {
      await this.prisma.streamKey.update({
        where: { id: existing.id },
        data: { revokedAt },
      });
    }

    await this.redis.deleteStreamKeys([existing.keyHash]);
    await this.redis.publishKeyRevoked(channelId, slug);

    return {
      id: existing.id,
      keyPrefix: existing.keyPrefix,
      revokedAt,
    };
  }

  /**
   * Cache-miss fallback called by the Rust edge engine (`POST /internal/stream-keys/verify`).
   * Looks up the SHA-256 hash in PostgreSQL and re-populates Redis `sk:{hash}` on hit.
   */
  async verifyByHash(keyHash: string, slug?: string) {
    const normalizedHash = keyHash.trim().toLowerCase();
    const record = await this.prisma.streamKey.findUnique({
      where: { keyHash: normalizedHash },
      include: { channel: { select: { id: true, slug: true } } },
    });

    if (!record || record.revokedAt !== null) {
      throw new NotFoundException('Active stream key not found');
    }

    if (slug && record.channel.slug !== slug.trim().toLowerCase()) {
      throw new NotFoundException('Stream key does not match channel slug');
    }

    const payload = {
      channelId: record.channel.id,
      slug: record.channel.slug,
    };

    await this.redis.setStreamKey(normalizedHash, payload);
    await this.prisma.streamKey.update({
      where: { id: record.id },
      data: { lastUsedAt: new Date() },
    });

    return {
      keyId: record.id,
      channelId: payload.channelId,
      slug: payload.slug,
    };
  }
}
