import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface SessionStartedPayload {
  slug: string;
  sourceId: string;
  ts: Date;
}

export interface SessionEndedPayload {
  slug: string;
  sourceId: string;
  ingestBytes: bigint;
  ts: Date;
}

@Injectable()
export class SessionsService {
  private readonly logger = new Logger(SessionsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async handleSessionStarted(payload: SessionStartedPayload): Promise<void> {
    const channel = await this.prisma.channel.findUnique({
      where: { slug: payload.slug.trim().toLowerCase() },
      select: { id: true },
    });

    if (!channel) {
      this.logger.warn(
        `Ignoring session.started for unknown channel slug=${payload.slug} sourceId=${payload.sourceId}`,
      );
      return;
    }

    // Idempotent upsert keyed by MediaMTX source UUID so redelivered stream entries never create duplicates.
    await this.prisma.streamSession.upsert({
      where: { mediamtxSourceId: payload.sourceId },
      update: {},
      create: {
        channelId: channel.id,
        mediamtxSourceId: payload.sourceId,
        startedAt: payload.ts,
      },
    });
  }

  async handleSessionEnded(payload: SessionEndedPayload): Promise<void> {
    const existing = await this.prisma.streamSession.findUnique({
      where: { mediamtxSourceId: payload.sourceId },
    });

    if (existing) {
      await this.prisma.streamSession.update({
        where: { id: existing.id },
        data: {
          endedAt: existing.endedAt ?? payload.ts,
          ingestBytes:
            payload.ingestBytes > existing.ingestBytes
              ? payload.ingestBytes
              : existing.ingestBytes,
        },
      });
      return;
    }

    const channel = await this.prisma.channel.findUnique({
      where: { slug: payload.slug.trim().toLowerCase() },
      select: { id: true },
    });
    if (!channel) {
      this.logger.warn(
        `Ignoring session.ended for unknown channel slug=${payload.slug} sourceId=${payload.sourceId}`,
      );
      return;
    }

    await this.prisma.streamSession.upsert({
      where: { mediamtxSourceId: payload.sourceId },
      update: {
        endedAt: payload.ts,
        ingestBytes: payload.ingestBytes,
      },
      create: {
        channelId: channel.id,
        mediamtxSourceId: payload.sourceId,
        startedAt: payload.ts,
        endedAt: payload.ts,
        ingestBytes: payload.ingestBytes,
      },
    });
  }

  async listByChannel(channelId: string) {
    const rows = await this.prisma.streamSession.findMany({
      where: { channelId },
      orderBy: { startedAt: 'desc' },
      take: 50,
    });

    return rows.map((s) => ({
      id: s.id,
      channelId: s.channelId,
      mediamtxSourceId: s.mediamtxSourceId,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      peakViewers: s.peakViewers,
      ingestBytes: Number(s.ingestBytes),
      egressBytes: Number(s.egressBytes),
      estCostCdnUsd: Number(s.estCostCdnUsd),
      estCostSelfhostUsd: Number(s.estCostSelfhostUsd),
    }));
  }
}
