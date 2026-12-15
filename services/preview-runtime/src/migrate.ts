import 'dotenv/config';
import { Pool } from 'pg';
import { runMigrations } from './migration-runner';
import { config } from './config';

async function main() {
  if (!config.databaseUrl) {
    console.error('[migrate] DATABASE_URL is not configured');
    process.exit(1);
  }

  const pool = new Pool({ connectionString: config.databaseUrl, max: 2 });
  try {
    await runMigrations(pool);
    console.log('[migrate] complete');
  } catch (e: any) {
    console.error(`[migrate] failed: ${e?.message || e}`);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});