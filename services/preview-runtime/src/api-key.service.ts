import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DatabaseService } from './database.service';
import { ApiKeyRow } from './api-key.types';
import { generateApiKey, parseApiKey, hashApiKey, safeEqualHex } from './api-key.util';
import { AppError } from './errors';

const MAX_NAME_LENGTH = 200;
const MAX_NOTES_LENGTH = 2000;
const TENANT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface AuthenticatedKey {
  id: string;
  tenantId: string;
  keyPrefix: string;
}

@Injectable()
export class ApiKeyService {
  private readonly logger = new Logger(ApiKeyService.name);

  constructor(private readonly db: DatabaseService) {}

  async authenticate(rawKey: string): Promise<AuthenticatedKey | null> {
    if (!this.db.isEnabled) {
      throw new AppError(
        'AUTH_BACKEND_UNAVAILABLE',
        503,
        'authentication backend (Postgres) is not configured',
        true,
      );
    }

    const parsed = parseApiKey(rawKey);
    if (!parsed) return null;

    let result: { rows: Array<{ id: string; tenant_id: string; key_hash: string; key_prefix: string }> };
    try {
      result = await this.db.query(
        `SELECT id, tenant_id, key_hash, key_prefix
         FROM api_keys
         WHERE key_prefix = $1 AND revoked_at IS NULL
         LIMIT 1`,
        [parsed.prefix],
      );
    } catch (e: any) {
      this.logger.warn(`authenticate query failed: ${e?.message || e}`);
      throw new AppError('AUTH_BACKEND_UNAVAILABLE', 503, 'authentication backend unavailable', true);
    }

    const row = result.rows[0];
    if (!row) return null;

    const presentedHash = hashApiKey(rawKey.trim());
    if (!safeEqualHex(row.key_hash, presentedHash)) return null;

    this.db
      .query('UPDATE api_keys SET last_used_at = NOW() WHERE id = $1', [row.id])
      .catch((e) => this.logger.warn(`last_used_at update failed: ${e?.message}`));

    return { id: row.id, tenantId: row.tenant_id, keyPrefix: row.key_prefix };
  }

  async createKey(input: {
    tenantId: string;
    name: string;
    createdBy?: string;
    notes?: string;
  }): Promise<{ id: string; fullKey: string; prefix: string }> {
    if (!this.db.isEnabled) {
      throw new Error('Postgres is not configured — cannot create API keys');
    }
    if (!TENANT_ID_RE.test(input.tenantId)) {
      throw new Error(`Invalid tenantId: must match ${TENANT_ID_RE}`);
    }
    const name = input.name.trim();
    if (!name || name.length > MAX_NAME_LENGTH) {
      throw new Error(`name must be 1-${MAX_NAME_LENGTH} chars`);
    }
    if (input.notes && input.notes.length > MAX_NOTES_LENGTH) {
      throw new Error(`notes too long (max ${MAX_NOTES_LENGTH})`);
    }

    const { fullKey, prefix, hash } = generateApiKey();
    const id = randomUUID();

    await this.db.query(
      `INSERT INTO api_keys (id, tenant_id, name, key_prefix, key_hash, created_by, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, input.tenantId, name, prefix, hash, input.createdBy ?? null, input.notes ?? null],
    );

    return { id, fullKey, prefix };
  }

  async listKeys(tenantId?: string): Promise<ApiKeyRow[]> {
    if (!this.db.isEnabled) return [];
    const sql = tenantId
      ? `SELECT id, tenant_id, name, key_prefix, created_at, last_used_at, revoked_at, created_by, notes
         FROM api_keys WHERE tenant_id = $1 ORDER BY created_at DESC`
      : `SELECT id, tenant_id, name, key_prefix, created_at, last_used_at, revoked_at, created_by, notes
         FROM api_keys ORDER BY created_at DESC`;
    const result = await this.db.query<ApiKeyRow>(sql, tenantId ? [tenantId] : []);
    return result.rows;
  }

  async revokeKey(input: { id?: string; prefix?: string }): Promise<boolean> {
    if (!this.db.isEnabled) return false;
    if (!input.id && !input.prefix) {
      throw new Error('revokeKey requires id or prefix');
    }
    const sql = input.id
      ? `UPDATE api_keys SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`
      : `UPDATE api_keys SET revoked_at = NOW() WHERE key_prefix = $1 AND revoked_at IS NULL`;
    const value = input.id ?? input.prefix;
    const result = await this.db.query(sql, [value]);
    return (result.rowCount ?? 0) > 0;
  }
}