import { Module } from '@nestjs/common';
import { EdgeEventsConsumer } from './edge-events.consumer';
import { SessionsController } from './sessions.controller';
import { SessionsService } from './sessions.service';

@Module({
  controllers: [SessionsController],
  providers: [SessionsService, EdgeEventsConsumer],
  exports: [SessionsService],
})
export class SessionsModule {}
