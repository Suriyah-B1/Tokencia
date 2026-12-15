import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { SessionStore } from './session.store';
import { config } from './config';

const PING_TIMEOUT_MS = 5_000;

@Injectable()
export class StartupChecksService implements OnApplicationBootstrap {
  private readonly logger = new Logger(StartupChecksService.name);

  constructor(private readonly store: SessionStore) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.checkRedis();
  }

  private async checkRedis(): Promise<void> {
    if (!config.redisUrl) {
      // Dev: memory fallback is intentional — nothing to check.
      this.logger.log('Redis not configured (dev memory store)');
      return;
    }

    const start = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), PING_TIMEOUT_MS);
    });

    try {
      const ok = await Promise.race([this.store.ping(), timeoutPromise]);
      if (ok) {
        this.logger.log(`Redis reachable (${Date.now() - start}ms)`);
        return;
      }
      throw new Error(`Redis ping timed out after ${PING_TIMEOUT_MS}ms`);
    } catch (e: any) {
      const msg = String(e?.message || e);
      if (process.env.NODE_ENV === 'production') {
        this.logger.error(`Redis unreachable in production: ${msg}`);
        throw new Error(`Startup check failed: Redis unreachable — ${msg}`);
      }
      this.logger.warn(`Redis unreachable (non-fatal in dev): ${msg}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}