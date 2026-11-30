import { ConfigService } from '@nestjs/config';
import { RedisService } from '../redis/redis.service';
import {
  EdgeEventsConsumer,
  parseStreamFields,
} from './edge-events.consumer';
import { SessionsService } from './sessions.service';

describe('EdgeEventsConsumer', () => {
  it('parses flat Redis stream field arrays into key/value objects', () => {
    const parsed = parseStreamFields([
      'type',
      'session.started',
      'slug',
      'demo',
      'sourceId',
      'src-123',
      'ts',
      '2026-11-30T12:00:00Z',
    ]);

    expect(parsed).toEqual({
      type: 'session.started',
      slug: 'demo',
      sourceId: 'src-123',
      ts: '2026-11-30T12:00:00Z',
    });
  });

  it('dispatches session.started, metrics.minute, and session.ended to SessionsService', async () => {
    const sessionsService = {
      handleSessionStarted: jest.fn().mockResolvedValue(undefined),
      handleMetricsMinute: jest.fn().mockResolvedValue(undefined),
      handleSessionEnded: jest.fn().mockResolvedValue(undefined),
    } as unknown as SessionsService;

    const consumer = new EdgeEventsConsumer(
      {} as RedisService,
      sessionsService,
      { get: jest.fn() } as unknown as ConfigService,
    );

    await consumer.processEventFields({
      type: 'session.started',
      slug: 'demo',
      sourceId: 'src-1',
      ts: '2026-11-30T12:00:00.000Z',
    });

    expect(sessionsService.handleSessionStarted).toHaveBeenCalledWith({
      slug: 'demo',
      sourceId: 'src-1',
      ts: new Date('2026-11-30T12:00:00.000Z'),
    });

    await consumer.processEventFields({
      type: 'metrics.minute',
      slug: 'demo',
      sourceId: 'src-1',
      minute: '2026-11-30T12:01:00.000Z',
      ingestBytes: '18750000',
      egressBytes: '56250000',
      viewers: '3',
    });

    expect(sessionsService.handleMetricsMinute).toHaveBeenCalledWith({
      slug: 'demo',
      sourceId: 'src-1',
      minute: new Date('2026-11-30T12:01:00.000Z'),
      ingestBytes: 18750000n,
      egressBytes: 56250000n,
      viewers: 3,
    });

    await consumer.processEventFields({
      type: 'session.ended',
      slug: 'demo',
      sourceId: 'src-1',
      ingestBytes: '1234567',
      egressBytes: '3703701',
      peakViewers: '5',
      estCostCdnUsd: '0.000315',
      estCostSelfhostUsd: '0.000228',
      ts: '2026-11-30T12:05:00.000Z',
    });

    expect(sessionsService.handleSessionEnded).toHaveBeenCalledWith({
      slug: 'demo',
      sourceId: 'src-1',
      ingestBytes: 1234567n,
      egressBytes: 3703701n,
      peakViewers: 5,
      estCostCdnUsd: 0.000315,
      estCostSelfhostUsd: 0.000228,
      ts: new Date('2026-11-30T12:05:00.000Z'),
    });
  });
});
