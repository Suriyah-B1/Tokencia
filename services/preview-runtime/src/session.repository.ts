import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from './database.service';
import { config } from './config';
import type { SessionRecord, SessionStatus } from './session.store';

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// Type alias (not interface) so it satisfies pg's QueryResultRow index-signature constraint.
type SessionRow = {
  session_id: string;
  tenant_id: string;
  status: string;
  sandbox_id: string | null;
  preview_url: string | null;
  exp_url: string | null;
  error: string | null;
  idempotency_key: string | null;
  last_validation: unknown;
  last_repair: unknown;
  created_at: Date | string;
  updated_at: Date | string;
  expires_at: Date | string;
};

function rowToRecord(row: SessionRow): SessionRecord {
  return {
    sessionId: row.session_id,
    tenantId: row.tenant_id,
    previewUrl: row.preview_url ?? '',
    status: row.status as SessionStatus,
    createdAt: new Date(row.created_at).getTime(),
    sandboxId: row.sandbox_id ?? undefined,
    expUrl: row.exp_url ?? undefined,
    error: row.error ?? undefined,
    idempotencyKey: row.idempotency_key ?? undefined,
    lastValidation: (row.last_validation as SessionRecord['lastValidation']) ?? undefined,
    lastRepair: (row.last_repair as SessionRecord['lastRepair']) ?? undefined,
  };
}

function expiresAtFromNow(): Date {
  return new Date(Date.now() + config.sessionTtlSeconds * 1000);
}

@Injectable()
export class SessionRepository {
  private readonly logger = new Logger(SessionRepository.name);

  constructor(private readonly db: DatabaseService) {}

  get isEnabled(): boolean {
    return this.db.isEnabled;
  }

  async upsert(s: SessionRecord): Promise<void> {
    if (!this.db.isEnabled) {
      throw new Error('Postgres is not configured — cannot persist session');
    }
    const expiresAt = expiresAtFromNow();
    await this.db.query(
      `INSERT INTO sessions
         (session_id, tenant_id, status, sandbox_id, preview_url, exp_url, error, idempotency_key,
          last_validation, last_repair, created_at, updated_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, to_timestamp($11 / 1000.0), NOW(), $12)
       ON CONFLICT (session_id) DO UPDATE SET
         status = EXCLUDED.status,
         sandbox_id = EXCLUDED.sandbox_id,
         preview_url = EXCLUDED.preview_url,
         exp_url = EXCLUDED.exp_url,
         error = EXCLUDED.error,
         idempotency_key = EXCLUDED.idempotency_key,
         last_validation = EXCLUDED.last_validation,
         last_repair = EXCLUDED.last_repair,
         updated_at = NOW(),
         expires_at = EXCLUDED.expires_at`,
      [
        s.sessionId,
        s.tenantId,
        s.status,
        s.sandboxId ?? null,
        s.previewUrl ?? '',
        s.expUrl ?? null,
        s.error ?? null,
        s.idempotencyKey ?? null,
        s.lastValidation ? JSON.stringify(s.lastValidation) : null,
        s.lastRepair ? JSON.stringify(s.lastRepair) : null,
        s.createdAt,
        expiresAt,
      ],
    );
  }

  async findById(id: string): Promise<SessionRecord | null> {
    if (!this.db.isEnabled || !UUID_RE.test(id)) return null;
    const res = await this.db.query<SessionRow>(
      `SELECT * FROM sessions WHERE session_id = $1 AND expires_at > NOW()`,
      [id],
    );
    const row = res.rows[0];
    return row ? rowToRecord(row) : null;
  }

  async update(id: string, patch: Partial<SessionRecord>): Promise<SessionRecord | null> {
    if (!this.db.isEnabled || !UUID_RE.test(id)) return null;
    return this.db.withTransaction(async (client) => {
      const res = await client.query<SessionRow>(
        `SELECT * FROM sessions WHERE session_id = $1 AND expires_at > NOW() FOR UPDATE`,
        [id],
      );
      const row = res.rows[0];
      if (!row) return null;

      const current = rowToRecord(row);
      const next: SessionRecord = {
        ...current,
        ...patch,
        sessionId: current.sessionId,
        tenantId: current.tenantId,
      };
      const expiresAt = expiresAtFromNow();
      await client.query(
        `UPDATE sessions SET
           status = $2,
           sandbox_id = $3,
           preview_url = $4,
           exp_url = $5,
           error = $6,
           idempotency_key = $7,
           last_validation = $8,
           last_repair = $9,
           updated_at = NOW(),
           expires_at = $10
         WHERE session_id = $1`,
        [
          id,
          next.status,
          next.sandboxId ?? null,
          next.previewUrl ?? '',
          next.expUrl ?? null,
          next.error ?? null,
          next.idempotencyKey ?? null,
          next.lastValidation ? JSON.stringify(next.lastValidation) : null,
          next.lastRepair ? JSON.stringify(next.lastRepair) : null,
          expiresAt,
        ],
      );
      return next;
    });
  }

  async deleteById(id: string): Promise<boolean> {
    if (!this.db.isEnabled || !UUID_RE.test(id)) return false;
    const res = await this.db.query(`DELETE FROM sessions WHERE session_id = $1`, [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async deleteExpired(): Promise<number> {
    if (!this.db.isEnabled) return 0;
    const res = await this.db.query(`DELETE FROM sessions WHERE expires_at < NOW()`);
    return res.rowCount ?? 0;
  }

  async countActiveByTenant(tenantId: string): Promise<number> {
    if (!this.db.isEnabled) return 0;
    const res = await this.db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM sessions
       WHERE tenant_id = $1 AND expires_at > NOW() AND status <> 'stopped'`,
      [tenantId],
    );
    return Number(res.rows[0]?.count ?? 0);
  }

  async findByIdempotency(tenantId: string, key: string): Promise<string | null> {
    if (!this.db.isEnabled) return null;
    const res = await this.db.query<{ session_id: string }>(
      `SELECT session_id FROM sessions
       WHERE tenant_id = $1 AND idempotency_key = $2 AND expires_at > NOW()
       LIMIT 1`,
      [tenantId, key],
    );
    return res.rows[0]?.session_id ?? null;
  }
}