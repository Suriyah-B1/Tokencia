import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { migrations, LATEST_VERSION } from './migrations';

const logger = new Logger('MigrationRunner');
const LOCK_KEY = 'tokencia_preview_runtime_migrations';

export async function runMigrations(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    // Advisory lock — prevents concurrent migrations from racing on multi-replica boot
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [LOCK_KEY]);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      const applied = new Set<string>(
        (await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version),
      );

      for (const m of migrations) {
        if (applied.has(m.version)) continue;
        logger.log(`Applying migration ${m.version}`);
        try {
          await client.query('BEGIN');
          await client.query(m.sql);
          await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [m.version]);
          await client.query('COMMIT');
          logger.log(`Applied ${m.version}`);
        } catch (e: any) {
          await client.query('ROLLBACK').catch(() => {});
          throw new Error(`Migration ${m.version} failed: ${e?.message || e}`);
        }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

export async function checkMigrationsUpToDate(pool: Pool): Promise<{
  ok: boolean;
  current: string | null;
  expected: string;
}> {
  try {
    const result = await pool.query('SELECT MAX(version) AS v FROM schema_migrations');
    const current = (result.rows[0]?.v as string | null) || null;
    return { ok: current === LATEST_VERSION, current, expected: LATEST_VERSION };
  } catch {
    return { ok: false, current: null, expected: LATEST_VERSION };
  }
}