import { Body, Controller, Get, Param, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { UpdateChannelDto } from './channels.dto';
import { ChannelsService } from './channels.service';

@ApiTags('channels')
@Controller('channels')
export class ChannelsController {
  constructor(private readonly channelsService: ChannelsService) {}

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get the authenticated user channel' })
  getMe(@CurrentUser() user: AuthenticatedUser) {
    return this.channelsService.getMyChannel(user.userId);
  }

  @Patch('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update channel title' })
  updateMe(@CurrentUser() user: AuthenticatedUser, @Body() dto: UpdateChannelDto) {
    return this.channelsService.updateMyChannel(user.userId, dto);
  }

  @Get(':slug')
  @ApiOperation({ summary: 'Get public channel info by slug' })
  getPublic(@Param('slug') slug: string) {
    return this.channelsService.getPublicBySlug(slug);
  }
}
