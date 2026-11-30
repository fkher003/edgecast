import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { EDGE_EVENTS_STREAM, RedisService } from '../redis/redis.service';
import { SessionsService } from './sessions.service';

export const EDGE_EVENTS_GROUP = 'control-plane';

export function parseStreamFields(rawFields: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i + 1 < rawFields.length; i += 2) {
    out[rawFields[i]] = rawFields[i + 1];
  }
  return out;
}

function parseTimestamp(raw: string | undefined): Date {
  if (!raw) return new Date();
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function parseBigIntSafe(raw: string | undefined): bigint {
  if (!raw) return 0n;
  try {
    const val = BigInt(raw);
    return val >= 0n ? val : 0n;
  } catch {
    return 0n;
  }
}

type StreamReadResult = [string, [string, string[]][]][] | null;

@Injectable()
export class EdgeEventsConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EdgeEventsConsumer.name);
  private readonly streamName: string;
  private readonly consumerName: string;
  private readonly enabled: boolean;
  private reader: Redis | null = null;
  private stopping = false;
  private loopPromise: Promise<void> | null = null;

  constructor(
    private readonly redisService: RedisService,
    private readonly sessionsService: SessionsService,
    configService: ConfigService,
  ) {
    this.streamName =
      configService.get<string>('edgeEventsStream') ?? EDGE_EVENTS_STREAM;
    this.consumerName = `cp-${process.pid}`;
    this.enabled = process.env.EDGE_EVENTS_CONSUMER_ENABLED !== 'false';
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.log('EdgeEventsConsumer disabled via EDGE_EVENTS_CONSUMER_ENABLED=false');
      return;
    }

    await this.ensureConsumerGroup();
    this.reader = this.redisService.client.duplicate();
    this.reader.on('error', (err) => {
      if (!this.stopping) {
        this.logger.warn(`Redis stream reader error: ${err.message}`);
      }
    });

    this.loopPromise = this.consumeLoop();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.reader) {
      this.reader.disconnect();
      this.reader = null;
    }
    if (this.loopPromise) {
      await this.loopPromise.catch(() => undefined);
    }
  }

  async processEventFields(fields: Record<string, string>): Promise<void> {
    const eventType = fields.type;
    const slug = fields.slug;
    const sourceId = fields.sourceId;

    if (!eventType || !slug || !sourceId) {
      this.logger.warn(`Skipping malformed edge event: ${JSON.stringify(fields)}`);
      return;
    }

    const ts = parseTimestamp(fields.ts);

    if (eventType === 'session.started') {
      await this.sessionsService.handleSessionStarted({ slug, sourceId, ts });
      return;
    }

    if (eventType === 'session.ended') {
      await this.sessionsService.handleSessionEnded({
        slug,
        sourceId,
        ingestBytes: parseBigIntSafe(fields.ingestBytes),
        ts,
      });
      return;
    }

    // Future event types (e.g. metrics.minute in M4) are acknowledged cleanly here.
    this.logger.debug(`Ignoring unhandled edge event type=${eventType}`);
  }

  private async ensureConsumerGroup(): Promise<void> {
    try {
      await this.redisService.client.xgroup(
        'CREATE',
        this.streamName,
        EDGE_EVENTS_GROUP,
        '0',
        'MKSTREAM',
      );
      this.logger.log(
        `Created Redis Streams consumer group ${EDGE_EVENTS_GROUP} on ${this.streamName}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('BUSYGROUP')) {
        throw err;
      }
    }
  }

  private async consumeLoop(): Promise<void> {
    this.logger.log(
      `Consuming ${this.streamName} as ${EDGE_EVENTS_GROUP}/${this.consumerName}`,
    );

    while (!this.stopping && this.reader) {
      try {
        const result = (await this.reader.xreadgroup(
          'GROUP',
          EDGE_EVENTS_GROUP,
          this.consumerName,
          'COUNT',
          20,
          'BLOCK',
          1000,
          'STREAMS',
          this.streamName,
          '>',
        )) as StreamReadResult;

        if (!result) continue;

        for (const [, entries] of result) {
          for (const [entryId, rawFields] of entries) {
            const fields = parseStreamFields(rawFields);
            try {
              await this.processEventFields(fields);
              await this.redisService.client.xack(
                this.streamName,
                EDGE_EVENTS_GROUP,
                entryId,
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              this.logger.error(
                `Failed processing stream entry ${entryId} (will remain pending): ${msg}`,
              );
            }
          }
        }
      } catch (err) {
        if (this.stopping) break;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('NOGROUP')) {
          await this.ensureConsumerGroup().catch(() => undefined);
        } else {
          this.logger.warn(`XREADGROUP error: ${msg}`);
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
}
