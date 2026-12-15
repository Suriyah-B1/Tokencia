import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { config } from './config';

const PING_TIMEOUT_MS = 5_000;

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseService.name);
  private pool: Pool | null = null;

  constructor() {
    if (config.databaseUrl) {
      this.pool = new Pool({
        connectionString: config.databaseUrl,
        max: config.dbPoolMax,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
      });
      this.pool.on('error', (err) => {
        this.logger.error(`Postgres pool error: ${err?.message || err}`);
      });
    } else {
      this.logger.log('DATABASE_URL not configured — Postgres disabled (dev only)');
    }
  }

  get isEnabled(): boolean {
    return this.pool !== null;
  }

  getPool(): Pool {
    if (!this.pool) {
      throw new Error('Postgres is not configured (DATABASE_URL missing)');
    }
    return this.pool;
  }

  async query<T extends QueryResultRow = any>(
    sql: string,
    params?: any[],
  ): Promise<QueryResult<T>> {
    return this.getPool().query<T>(sql, params);
  }

  async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<boolean> {
    if (!this.pool) return false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const queryPromise = this.pool
        .query('SELECT 1')
        .then(() => true)
        .catch(() => false);
      const timeoutPromise = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), PING_TIMEOUT_MS);
      });
      return await Promise.race([queryPromise, timeoutPromise]);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    if (!this.pool) return;
    this.logger.log(`closing Postgres pool${signal ? ` (${signal})` : ''}`);
    let timer: NodeJS.Timeout | undefined;
    try {
      const endPromise = this.pool.end().catch((e: any) => {
        this.logger.warn(`pool.end() error: ${e?.message || e}`);
      });
      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3_000);
      });
      await Promise.race([endPromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}