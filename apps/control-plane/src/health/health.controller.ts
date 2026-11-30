import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

@ApiTags('health')
@SkipThrottle()
@Controller('healthz')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Health check verifying PostgreSQL and Redis connectivity' })
  async check() {
    await this.prisma.$queryRaw`SELECT 1`;
    const pong = await this.redis.ping();
    return {
      status: 'ok',
      postgres: 'ok',
      redis: pong === 'PONG' ? 'ok' : pong,
    };
  }
}
