import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { SessionsService } from './sessions.service';

@ApiTags('sessions')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class SessionsController {
  constructor(private readonly sessionsService: SessionsService) {}

  @Get('channels/me/sessions')
  @ApiOperation({ summary: 'List recent live stream sessions for the authenticated user channel' })
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.sessionsService.listByChannel(user.channelId);
  }

  @Get('sessions/:id/metrics')
  @ApiOperation({
    summary: 'Get per-minute bandwidth & viewer metrics for a session owned by the user',
  })
  getMetrics(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.sessionsService.getSessionMetrics(id, user.channelId);
  }
}
