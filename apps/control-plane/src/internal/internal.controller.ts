import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { StreamKeysService } from '../stream-keys/stream-keys.service';
import { VerifyStreamKeyDto } from './internal.dto';
import {
  INTERNAL_SECRET_HEADER,
  InternalSecretGuard,
} from './internal-secret.guard';

@ApiTags('internal')
@ApiHeader({
  name: INTERNAL_SECRET_HEADER,
  description: 'Shared secret between Rust edge engine and Control Plane',
  required: true,
})
@SkipThrottle()
@UseGuards(InternalSecretGuard)
@Controller('internal')
export class InternalController {
  constructor(private readonly streamKeysService: StreamKeysService) {}

  @Post('stream-keys/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Verify a stream key SHA-256 hash on Redis cache miss (internal only)',
  })
  verifyStreamKey(@Body() dto: VerifyStreamKeyDto) {
    return this.streamKeysService.verifyByHash(dto.keyHash, dto.slug);
  }
}
