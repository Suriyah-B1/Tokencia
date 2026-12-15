export interface Migration {
  version: string;
  sql: string;
}

export const migration001: Migration = {
  version: '001_initial',
  sql: `
    -- Per-tenant API keys (authentication) — populated in commit 1b
    CREATE TABLE IF NOT EXISTS api_keys (
      id UUID PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ,
      created_by TEXT,
      notes TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_prefix_active
      ON api_keys(key_prefix) WHERE revoked_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_api_keys_tenant_active
      ON api_keys(tenant_id) WHERE revoked_at IS NULL;

    -- Durable session state — populated in commit 1c
    CREATE TABLE IF NOT EXISTS sessions (
      session_id UUID PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      status TEXT NOT NULL,
      sandbox_id TEXT,
      preview_url TEXT,
      exp_url TEXT,
      error TEXT,
      idempotency_key TEXT,
      last_validation JSONB,
      last_repair JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_tenant_status
      ON sessions(tenant_id, status);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_active
      ON sessions(expires_at) WHERE status IN ('starting', 'ready');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_idempotency
      ON sessions(tenant_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;

    -- Append-only audit trail of session lifecycle events
    CREATE TABLE IF NOT EXISTS session_events (
      id BIGSERIAL PRIMARY KEY,
      session_id UUID NOT NULL,
      tenant_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_session_events_session
      ON session_events(session_id, created_at DESC);
  `,
};