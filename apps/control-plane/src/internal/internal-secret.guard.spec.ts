import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  constantTimeEquals,
  INTERNAL_SECRET_HEADER,
  InternalSecretGuard,
} from './internal-secret.guard';

function mockContext(headers: Record<string, string | undefined>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers }),
    }),
  } as unknown as ExecutionContext;
}

describe('InternalSecretGuard', () => {
  const secret = 'super-secret-value';
  const configService = {
    get: jest.fn().mockReturnValue(secret),
  } as unknown as ConfigService;
  const guard = new InternalSecretGuard(configService);

  it('compares strings in constant time', () => {
    expect(constantTimeEquals('abc', 'abc')).toBe(true);
    expect(constantTimeEquals('abc', 'abd')).toBe(false);
    expect(constantTimeEquals('abc', 'abcd')).toBe(false);
  });

  it('allows requests with matching x-internal-secret header', () => {
    expect(guard.canActivate(mockContext({ [INTERNAL_SECRET_HEADER]: secret }))).toBe(true);
  });

  it('rejects requests with missing secret header', () => {
    expect(() => guard.canActivate(mockContext({}))).toThrow(UnauthorizedException);
  });

  it('rejects requests with wrong secret header', () => {
    expect(() =>
      guard.canActivate(mockContext({ [INTERNAL_SECRET_HEADER]: 'wrong-secret' })),
    ).toThrow(UnauthorizedException);
  });
});
