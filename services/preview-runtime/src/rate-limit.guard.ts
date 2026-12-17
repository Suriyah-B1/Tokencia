import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError } from './errors';
import { config } from './config';
import { RateLimitService } from './rate-limit.service';
import { RATE_LIMIT_KEY } from './rate-limit.decorator';
import type { RateLimitDecision } from './rate-limit.types';

const BUCKETS: Record<string, { limit: number; windowSec: number }> = {
  session_create: { limit: config.maxSessionsPerHourPerTenant, windowSec: 3600 },
  repair: { limit: config.maxRepairsPerHourPerTenant, windowSec: 3600 },
  api_request: { limit: config.maxRequestsPerMinutePerTenant, windowSec: 60 },
};

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly rateLimit: RateLimitService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const res = ctx.switchToHttp().getResponse();
    const tenantId: string | undefined = req.tenantId;
    if (!tenantId) {
      // AuthGuard should have set this. If not, let downstream handle it.
      return true;
    }

    const bucket =
      this.reflector.getAllAndOverride<string>(RATE_LIMIT_KEY, [
        ctx.getHandler(),
        ctx.getClass(),
      ]) || 'api_request';

    const cfg = BUCKETS[bucket];
    if (!cfg) return true;

    const decision = await this.rateLimit.consume(bucket, tenantId, cfg.limit, cfg.windowSec);
    this.setHeaders(res, decision);

    if (!decision.allowed) {
      const retryAfter = Math.max(1, decision.resetAt - Math.floor(Date.now() / 1000));
      this.setHeader(res, 'Retry-After', String(retryAfter));
      throw new AppError(
        'RATE_LIMITED',
        429,
        `Rate limit exceeded for ${bucket}; retry after ${retryAfter}s`,
        true,
        { bucket, limit: decision.limit, resetAt: decision.resetAt },
      );
    }
    return true;
  }

  private setHeaders(res: any, d: RateLimitDecision): void {
    this.setHeader(res, 'X-RateLimit-Limit', String(d.limit));
    this.setHeader(res, 'X-RateLimit-Remaining', String(d.remaining));
    this.setHeader(res, 'X-RateLimit-Reset', String(d.resetAt));
  }

  private setHeader(res: any, key: string, value: string): void {
    try {
      if (typeof res.header === 'function') res.header(key, value);
      else if (typeof res.setHeader === 'function') res.setHeader(key, value);
    } catch {
      // ignore header-set failures
    }
  }
}