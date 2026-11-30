import { Module } from '@nestjs/common';
import { StreamKeysModule } from '../stream-keys/stream-keys.module';
import { InternalController } from './internal.controller';
import { InternalSecretGuard } from './internal-secret.guard';

@Module({
  imports: [StreamKeysModule],
  controllers: [InternalController],
  providers: [InternalSecretGuard],
})
export class InternalModule {}
