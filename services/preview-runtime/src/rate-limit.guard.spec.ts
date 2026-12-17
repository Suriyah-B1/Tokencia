jest.mock('./config', () => ({
  config: {
    redisUrl: '',
    maxSessionsPerHourPerTenant: 2,
    maxRepairsPerHourPerTenant: 1,
    maxRequestsPerMinutePerTenant: 100,
  },
  isProd: false,
}));

import { RateLimitGuard } from './rate-limit.guard';

const mkCtx = (tenantId: string | undefined, handler: Function = () => {}, cls: Function = class {}): any => ({
  switchToHttp: () => ({
    getRequest: () => ({ tenantId }),
    getResponse: () => ({ header: jest.fn(), setHeader: jest.fn() }),
  }),
  getHandler: () => handler,
  getClass: () => cls,
});

describe('RateLimitGuard', () => {
  let rateLimit: { consume: jest.Mock };
  let reflector: { getAllAndOverride: jest.Mock };
  let guard: RateLimitGuard;

  beforeEach(() => {
    rateLimit = { consume: jest.fn().mockResolvedValue({ allowed: true, bucket: 'api_request', limit: 100, remaining: 99, resetAt: 0 }) };
    reflector = { getAllAndOverride: jest.fn().mockReturnValue(undefined) };
    guard = new RateLimitGuard(rateLimit as any, reflector as any);
  });

  it('passes through when no tenantId', async () => {
    expect(await guard.canActivate(mkCtx(undefined))).toBe(true);
    expect(rateLimit.consume).not.toHaveBeenCalled();
  });

  it('uses default api_request bucket when no decorator', async () => {
    await guard.canActivate(mkCtx('t1'));
    expect(rateLimit.consume).toHaveBeenCalledWith('api_request', 't1', 100, 60);
  });

  it('uses custom bucket from decorator metadata', async () => {
    reflector.getAllAndOverride.mockReturnValueOnce('session_create');
    await guard.canActivate(mkCtx('t1'));
    expect(rateLimit.consume).toHaveBeenCalledWith('session_create', 't1', 2, 3600);
  });

  it('sets X-RateLimit headers', async () => {
    const res = { header: jest.fn(), setHeader: jest.fn() };
    const ctx: any = {
      switchToHttp: () => ({ getRequest: () => ({ tenantId: 't1' }), getResponse: () => res }),
      getHandler: () => () => {},
      getClass: () => class {},
    };
    await guard.canActivate(ctx);
    const calls = res.header.mock.calls;
    expect(calls.find((c: any) => c[0] === 'X-RateLimit-Limit')).toBeDefined();
    expect(calls.find((c: any) => c[0] === 'X-RateLimit-Remaining')).toBeDefined();
    expect(calls.find((c: any) => c[0] === 'X-RateLimit-Reset')).toBeDefined();
  });

  it('throws RATE_LIMITED 429 when not allowed', async () => {
    rateLimit.consume.mockResolvedValueOnce({
      allowed: false, bucket: 'api_request', limit: 100, remaining: 0,
      resetAt: Math.floor(Date.now() / 1000) + 30,
    });
    await expect(guard.canActivate(mkCtx('t1'))).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
    });
  });
});