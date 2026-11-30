import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { StreamKeysService } from './stream-keys.service';

@ApiTags('stream-keys')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('channels/me/stream-keys')
export class StreamKeysController {
  constructor(private readonly streamKeysService: StreamKeysService) {}

  @Post()
  @ApiOperation({ summary: 'Create a new stream key (plaintext returned once)' })
  create(@CurrentUser() user: AuthenticatedUser) {
    return this.streamKeysService.create(user.channelId, user.slug);
  }

  @Get()
  @ApiOperation({ summary: 'List stream keys for the channel (prefix only, never plaintext)' })
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.streamKeysService.list(user.channelId);
  }

  @Post('rotate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Revoke active keys, issue a new key, sync Redis, and publish key.revoked',
  })
  rotate(@CurrentUser() user: AuthenticatedUser) {
    return this.streamKeysService.rotate(user.channelId, user.slug);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Revoke a specific stream key and remove it from Redis' })
  revoke(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.streamKeysService.revoke(user.channelId, user.slug, id);
  }
}
