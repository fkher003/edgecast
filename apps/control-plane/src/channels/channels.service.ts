import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateChannelDto } from './channels.dto';

@Injectable()
export class ChannelsService {
  constructor(private readonly prisma: PrismaService) {}

  async getMyChannel(ownerId: string) {
    const channel = await this.prisma.channel.findUnique({
      where: { ownerId },
      select: {
        id: true,
        slug: true,
        title: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!channel) {
      throw new NotFoundException('Channel not found');
    }
    return channel;
  }

  async updateMyChannel(ownerId: string, dto: UpdateChannelDto) {
    const channel = await this.prisma.channel.findUnique({
      where: { ownerId },
    });
    if (!channel) {
      throw new NotFoundException('Channel not found');
    }
    return this.prisma.channel.update({
      where: { id: channel.id },
      data: { title: dto.title.trim() },
      select: {
        id: true,
        slug: true,
        title: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async getPublicBySlug(slug: string) {
    const channel = await this.prisma.channel.findUnique({
      where: { slug: slug.trim().toLowerCase() },
      select: {
        id: true,
        slug: true,
        title: true,
        createdAt: true,
        owner: {
          select: { displayName: true },
        },
      },
    });
    if (!channel) {
      throw new NotFoundException('Channel not found');
    }
    return {
      id: channel.id,
      slug: channel.slug,
      title: channel.title,
      ownerDisplayName: channel.owner.displayName,
      createdAt: channel.createdAt,
    };
  }
}
