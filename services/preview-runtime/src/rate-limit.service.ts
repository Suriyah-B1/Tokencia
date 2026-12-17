import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import Redis from 'ioredis';
import { config } from './config';
import type { RateLimitDecision } from './rate-limit.types';

const REDIS_QUIT_TIMEOUT_MS = 3_000;
const MEMORY_CLEANUP_INTERVAL_MS = 60_000;

@Injectable()
export class RateLimitService implements OnApplicationShutdown {
  private readonly logger = new Logger(RateLimitService.name);
  private redis: Redis | null = null;
  private memory = new Map<string, { count: number; resetAt: number }>();
  private cleanupTimer?: NodeJS.Timeout;
  private closing = false;

  constructor() {
    if (config.redisUrl) {
      this.redis = new Redis(config.redisUrl, {
        maxRetriesPerRequest: 2,
        enableReadyCheck: true,
      });
      this.redis.on('error', (err) =>
        this.logger.warn(`rate-limit redis error: ${err?.message || err}`),
      );
    } else {
      this.cleanupTimer = setInterval(() => this.pruneMemory(), MEMORY_CLEANUP_INTERVAL_MS);
      this.cleanupTimer.unref?.();
    }
  }

  async consume(
    bucket: string,
    tenantId: string,
    limit: number,
    windowSec: number,
  ): Promise<RateLimitDecision> {
    const now = Math.floor(Date.now() / 1000);
    const windowStart = Math.floor(now / windowSec) * windowSec;
    const resetAt = windowStart + windowSec;
    const key = `rl:${tenantId}:${bucket}:${windowStart}`;

    if (this.redis) {
      try {
        const results = await this.redis
          .multi()
          .incr(key)
          .expire(key, windowSec + 5)
          .exec();
        const count = (results?.[0]?.[1] as number) ?? 0;
        return {
          allowed: count <= limit,
          bucket,
          limit,
          remaining: Math.max(0, limit - count),
          resetAt,
        };
      } catch (e: any) {
        // Fail-open: better to allow than to block legitimate traffic when Redis is down.
        this.logger.warn(`rate-limit redis error (fail-open): ${e?.message || e}`);
        return { allowed: true, bucket, limit, remaining: limit, resetAt };
      }
    }

    // Memory fallback (dev only)
    const existing = this.memory.get(key);
    let count: number;
    if (!existing || existing.resetAt <= now) {
      count = 1;
      this.memory.set(key, { count, resetAt });
    } else {
      count = existing.count + 1;
      existing.count = count;
    }
    return {
      allowed: count <= limit,
      bucket,
      limit,
      remaining: Math.max(0, limit - count),
      resetAt,
    };
  }

  private pruneMemory(): void {
    const now = Math.floor(Date.now() / 1000);
    for (const [key, entry] of this.memory) {
      if (entry.resetAt <= now) this.memory.delete(key);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    if (this.redis) {
      try {
        const quitPromise = this.redis.quit().catch((e: any) => {
          this.logger.warn(`redis.quit failed: ${e?.message || e}`);
        });
        let timer: NodeJS.Timeout | undefined;
        const timeoutPromise = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, REDIS_QUIT_TIMEOUT_MS);
        });
        try {
          await Promise.race([quitPromise, timeoutPromise]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        try { this.redis.disconnect(); } catch { /* ignore */ }
      } catch (e: any) {
        this.logger.warn(`close error: ${e?.message || e}`);
      }
    }
    this.memory.clear();
  }
}