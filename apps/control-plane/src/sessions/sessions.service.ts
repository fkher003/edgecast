import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface SessionStartedPayload {
  slug: string;
  sourceId: string;
  ts: Date;
}

export interface MetricsMinutePayload {
  slug: string;
  sourceId: string;
  minute: Date;
  ingestBytes: bigint;
  egressBytes: bigint;
  viewers: number;
}

export interface SessionEndedPayload {
  slug: string;
  sourceId: string;
  ingestBytes: bigint;
  egressBytes: bigint;
  peakViewers: number;
  estCostCdnUsd: number;
  estCostSelfhostUsd: number;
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

  async handleMetricsMinute(payload: MetricsMinutePayload): Promise<void> {
    let session = await this.prisma.streamSession.findUnique({
      where: { mediamtxSourceId: payload.sourceId },
      select: { id: true, peakViewers: true },
    });

    if (!session) {
      const channel = await this.prisma.channel.findUnique({
        where: { slug: payload.slug.trim().toLowerCase() },
        select: { id: true },
      });
      if (!channel) {
        this.logger.warn(
          `Ignoring metrics.minute for unknown channel slug=${payload.slug} sourceId=${payload.sourceId}`,
        );
        return;
      }
      session = await this.prisma.streamSession.upsert({
        where: { mediamtxSourceId: payload.sourceId },
        update: {},
        create: {
          channelId: channel.id,
          mediamtxSourceId: payload.sourceId,
          startedAt: payload.minute,
          peakViewers: payload.viewers,
        },
        select: { id: true, peakViewers: true },
      });
    }

    // Idempotent upsert keyed by composite PK (sessionId, minute)
    await this.prisma.sessionMetric.upsert({
      where: {
        sessionId_minute: {
          sessionId: session.id,
          minute: payload.minute,
        },
      },
      update: {
        ingestBytes: payload.ingestBytes,
        egressBytes: payload.egressBytes,
        viewers: payload.viewers,
      },
      create: {
        sessionId: session.id,
        minute: payload.minute,
        ingestBytes: payload.ingestBytes,
        egressBytes: payload.egressBytes,
        viewers: payload.viewers,
      },
    });

    if (payload.viewers > session.peakViewers) {
      await this.prisma.streamSession.update({
        where: { id: session.id },
        data: { peakViewers: payload.viewers },
      });
    }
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
          egressBytes:
            payload.egressBytes > existing.egressBytes
              ? payload.egressBytes
              : existing.egressBytes,
          peakViewers: Math.max(existing.peakViewers, payload.peakViewers),
          estCostCdnUsd: payload.estCostCdnUsd.toFixed(6),
          estCostSelfhostUsd: payload.estCostSelfhostUsd.toFixed(6),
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
        egressBytes: payload.egressBytes,
        peakViewers: payload.peakViewers,
        estCostCdnUsd: payload.estCostCdnUsd.toFixed(6),
        estCostSelfhostUsd: payload.estCostSelfhostUsd.toFixed(6),
      },
      create: {
        channelId: channel.id,
        mediamtxSourceId: payload.sourceId,
        startedAt: payload.ts,
        endedAt: payload.ts,
        ingestBytes: payload.ingestBytes,
        egressBytes: payload.egressBytes,
        peakViewers: payload.peakViewers,
        estCostCdnUsd: payload.estCostCdnUsd.toFixed(6),
        estCostSelfhostUsd: payload.estCostSelfhostUsd.toFixed(6),
      },
    });
  }

  async listByChannel(channelId: string) {
    const rows = await this.prisma.streamSession.findMany({
      where: { channelId },
      orderBy: { startedAt: 'desc' },
      take: 50,
    });

    return rows.map(serializeSession);
  }

  async getSessionMetrics(sessionId: string, requesterChannelId: string) {
    const session = await this.prisma.streamSession.findUnique({
      where: { id: sessionId },
      include: {
        metrics: {
          orderBy: { minute: 'asc' },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Stream session not found');
    }

    if (session.channelId !== requesterChannelId) {
      throw new ForbiddenException('You do not own this stream session');
    }

    return {
      session: serializeSession(session),
      metrics: session.metrics.map((m) => ({
        minute: m.minute,
        ingestBytes: Number(m.ingestBytes),
        egressBytes: Number(m.egressBytes),
        viewers: m.viewers,
      })),
    };
  }
}

function serializeSession(s: {
  id: string;
  channelId: string;
  mediamtxSourceId: string | null;
  startedAt: Date;
  endedAt: Date | null;
  peakViewers: number;
  ingestBytes: bigint;
  egressBytes: bigint;
  estCostCdnUsd: { toString(): string };
  estCostSelfhostUsd: { toString(): string };
}) {
  return {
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
  };
}
