import type { Migration } from './001_initial';

export const migration002: Migration = {
  version: '002_token_usage',
  sql: `
    CREATE TABLE IF NOT EXISTS tenant_token_usage (
      tenant_id TEXT NOT NULL,
      usage_date DATE NOT NULL,
      total_tokens BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (tenant_id, usage_date)
    );
    CREATE INDEX IF NOT EXISTS idx_token_usage_date
      ON tenant_token_usage(usage_date);
  `,
};