import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import * as argon2 from 'argon2';
import { PrismaService } from '../prisma/prisma.service';
import {
  generateRefreshToken,
  hashRefreshToken,
} from '../stream-keys/stream-key.crypto';
import { LoginDto, RegisterDto } from './auth.dto';
import { AuthenticatedUser, JwtPayload } from './auth.types';

export interface AuthResult {
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
  user: {
    id: string;
    email: string;
    displayName: string;
  };
  channel: {
    id: string;
    slug: string;
    title: string;
  };
}

export function deriveSlugFromDisplayName(displayName: string, email: string): string {
  const base = (displayName || email.split('@')[0] || 'channel')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const safe = base.length >= 3 ? base : `ch-${base || 'live'}`;
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${safe}-${suffix}`.slice(0, 32).replace(/-+$/, '');
}

@Injectable()
export class AuthService {
  private readonly accessTtlSec: number;
  private readonly refreshTtlDays: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    configService: ConfigService,
  ) {
    this.accessTtlSec = configService.get<number>('jwtAccessTtlSec') ?? 900;
    this.refreshTtlDays = configService.get<number>('refreshTokenTtlDays') ?? 7;
  }

  async register(dto: RegisterDto): Promise<AuthResult> {
    const email = dto.email.trim().toLowerCase();
    const displayName = dto.displayName.trim();
    const slug = (dto.slug?.trim().toLowerCase()) ?? deriveSlugFromDisplayName(displayName, email);

    const passwordHash = await argon2.hash(dto.password, {
      type: argon2.argon2id,
    });

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email,
            passwordHash,
            displayName,
            channel: {
              create: {
                slug,
                title: `${displayName}'s Stream`,
              },
            },
          },
          include: { channel: true },
        });
        return user;
      });

      if (!created.channel) {
        throw new Error('Channel was not created during registration');
      }

      return this.issueTokens(created, created.channel);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target ?? '');
        if (target.includes('slug')) {
          throw new ConflictException('Channel slug is already taken');
        }
        throw new ConflictException('Email is already registered');
      }
      throw err;
    }
  }

  async login(dto: LoginDto): Promise<AuthResult> {
    const email = dto.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email },
      include: { channel: true },
    });

    if (!user || !user.channel) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const valid = await argon2.verify(user.passwordHash, dto.password);
    if (!valid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    return this.issueTokens(user, user.channel);
  }

  async refresh(rawRefreshToken: string | undefined): Promise<AuthResult> {
    if (!rawRefreshToken) {
      throw new UnauthorizedException('Missing refresh token');
    }

    const tokenHash = hashRefreshToken(rawRefreshToken);
    const existing = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: { include: { channel: true } } },
    });

    const now = new Date();
    if (!existing || existing.revokedAt !== null || existing.expiresAt <= now) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    if (!existing.user.channel) {
      throw new UnauthorizedException('User channel not found');
    }

    // Basic rotation: revoke the consumed token and mint a fresh pair.
    await this.prisma.refreshToken.update({
      where: { id: existing.id },
      data: { revokedAt: now },
    });

    return this.issueTokens(existing.user, existing.user.channel);
  }

  async logout(rawRefreshToken: string | undefined): Promise<void> {
    if (!rawRefreshToken) return;
    const tokenHash = hashRefreshToken(rawRefreshToken);
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async getMe(currentUser: AuthenticatedUser) {
    const user = await this.prisma.user.findUnique({
      where: { id: currentUser.userId },
      select: {
        id: true,
        email: true,
        displayName: true,
        createdAt: true,
        channel: {
          select: { id: true, slug: true, title: true, createdAt: true },
        },
      },
    });
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    return user;
  }

  private async issueTokens(
    user: { id: string; email: string; displayName: string },
    channel: { id: string; slug: string; title: string },
  ): Promise<AuthResult> {
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      displayName: user.displayName,
      channelId: channel.id,
      slug: channel.slug,
    };

    const accessToken = await this.jwtService.signAsync(payload, {
      expiresIn: this.accessTtlSec,
    });

    const { token: refreshToken, tokenHash } = generateRefreshToken();
    const expiresAt = new Date(Date.now() + this.refreshTtlDays * 24 * 60 * 60 * 1000);

    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt,
      },
    });

    return {
      accessToken,
      expiresIn: this.accessTtlSec,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
      },
      channel: {
        id: channel.id,
        slug: channel.slug,
        title: channel.title,
      },
    };
  }
}
