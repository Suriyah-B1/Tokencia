import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { SessionStore } from './session.store';
import { DatabaseService } from './database.service';
import { checkMigrationsUpToDate } from './migration-runner';
import { config } from './config';

const PING_TIMEOUT_MS = 5_000;

@Injectable()
export class StartupChecksService implements OnApplicationBootstrap {
  private readonly logger = new Logger(StartupChecksService.name);

  constructor(
    private readonly store: SessionStore,
    private readonly database: DatabaseService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.checkRedis();
    await this.checkPostgres();
  }

  private async checkRedis(): Promise<void> {
    if (!config.redisUrl) {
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

  private async checkPostgres(): Promise<void> {
    if (!this.database.isEnabled) {
      this.logger.log('Postgres not configured (dev only)');
      return;
    }

    const ok = await this.database.ping();
    if (!ok) {
      const msg = 'Postgres ping failed';
      if (process.env.NODE_ENV === 'production') {
        throw new Error(`Startup check failed: ${msg}`);
      }
      this.logger.warn(`${msg} (non-fatal in dev)`);
      return;
    }
    this.logger.log('Postgres reachable');

    try {
      const status = await checkMigrationsUpToDate(this.database.getPool());
      if (!status.ok) {
        const msg = `Database schema is not up to date (applied=${status.current || 'none'}, expected=${status.expected}) — run 'pnpm migrate'`;
        if (process.env.NODE_ENV === 'production') {
          throw new Error(msg);
        }
        this.logger.warn(msg);
      } else {
        this.logger.log(`Postgres schema up to date (${status.current})`);
      }
    } catch (e: any) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error(`Startup check failed: schema verification — ${e?.message || e}`);
      }
      this.logger.warn(`Schema check failed (non-fatal in dev): ${e?.message || e}`);
    }
  }
}