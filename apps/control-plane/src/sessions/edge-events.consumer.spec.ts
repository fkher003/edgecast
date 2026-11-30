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

  it('dispatches session.started and session.ended to SessionsService', async () => {
    const sessionsService = {
      handleSessionStarted: jest.fn().mockResolvedValue(undefined),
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
      type: 'session.ended',
      slug: 'demo',
      sourceId: 'src-1',
      ingestBytes: '1234567',
      ts: '2026-11-30T12:05:00.000Z',
    });

    expect(sessionsService.handleSessionEnded).toHaveBeenCalledWith({
      slug: 'demo',
      sourceId: 'src-1',
      ingestBytes: 1234567n,
      ts: new Date('2026-11-30T12:05:00.000Z'),
    });
  });
});
