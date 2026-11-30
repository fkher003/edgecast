import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

export const STREAM_KEY_CACHE_PREFIX = 'sk:';
export const EDGE_CONTROL_CHANNEL = 'edge:control';
export const EDGE_EVENTS_STREAM = 'edge:events';

export interface CachedStreamKey {
  channelId: string;
  slug: string;
}

export interface KeyRevokedEvent {
  type: 'key.revoked';
  channelId: string;
  slug: string;
  revokedAt: string;
}

export function streamKeyRedisKey(keyHash: string): string {
  return `${STREAM_KEY_CACHE_PREFIX}${keyHash}`;
}

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  public readonly client: Redis;

  constructor(configService: ConfigService) {
    const url = configService.get<string>('redisUrl') ?? 'redis://127.0.0.1:6379';
    this.client = new Redis(url, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });
    this.client.on('error', (err) => {
      this.logger.error(`Redis error: ${err.message}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.quit();
  }

  async ping(): Promise<string> {
    return this.client.ping();
  }

  async setStreamKey(keyHash: string, payload: CachedStreamKey): Promise<void> {
    await this.client.set(streamKeyRedisKey(keyHash), JSON.stringify(payload));
  }

  async getStreamKey(keyHash: string): Promise<CachedStreamKey | null> {
    const raw = await this.client.get(streamKeyRedisKey(keyHash));
    if (!raw) return null;
    return JSON.parse(raw) as CachedStreamKey;
  }

  async deleteStreamKeys(keyHashes: string[]): Promise<void> {
    if (keyHashes.length === 0) return;
    await this.client.del(...keyHashes.map(streamKeyRedisKey));
  }

  async publishKeyRevoked(channelId: string, slug: string): Promise<void> {
    const event: KeyRevokedEvent = {
      type: 'key.revoked',
      channelId,
      slug,
      revokedAt: new Date().toISOString(),
    };
    await this.client.publish(EDGE_CONTROL_CHANNEL, JSON.stringify(event));
  }
}
