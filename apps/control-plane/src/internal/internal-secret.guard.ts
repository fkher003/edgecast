import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'node:crypto';
import { Request } from 'express';

export const INTERNAL_SECRET_HEADER = 'x-internal-secret';

export function constantTimeEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

@Injectable()
export class InternalSecretGuard implements CanActivate {
  private readonly secret: string;

  constructor(configService: ConfigService) {
    this.secret =
      configService.get<string>('internalApiSecret') ??
      'dev_internal_shared_secret_change_me';
  }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const rawHeader = req.headers[INTERNAL_SECRET_HEADER];
    const provided = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

    if (!provided || !constantTimeEquals(provided, this.secret)) {
      throw new UnauthorizedException('Invalid internal secret');
    }

    return true;
  }
}
