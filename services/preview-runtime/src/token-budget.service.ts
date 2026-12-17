import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from './database.service';
import { config } from './config';

export interface BudgetCheck {
  allowed: boolean;
  used: number;
  limit: number;
  remaining: number;
}

@Injectable()
export class TokenBudgetService {
  private readonly logger = new Logger(TokenBudgetService.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Check whether the tenant has enough budget for `estimatedTokens` more today.
   * Fail-closed: on DB errors, returns allowed=false to prevent unrecorded LLM spend.
   */
  async checkAllowed(tenantId: string, estimatedTokens: number): Promise<BudgetCheck> {
    const limit = config.maxTokensPerDayPerTenant;
    if (!this.db.isEnabled) {
      return { allowed: true, used: 0, limit, remaining: limit };
    }
    try {
      const res = await this.db.query<{ total: string | number }>(
        `SELECT COALESCE(total_tokens, 0) AS total
         FROM tenant_token_usage
         WHERE tenant_id = $1
           AND usage_date = (NOW() AT TIME ZONE 'UTC')::date`,
        [tenantId],
      );
      const used = Number(res.rows[0]?.total ?? 0);
      const remaining = Math.max(0, limit - used);
      return { allowed: remaining >= estimatedTokens, used, limit, remaining };
    } catch (e: any) {
      this.logger.error(`token budget check failed (fail-closed): ${e?.message || e}`);
      return { allowed: false, used: 0, limit, remaining: 0 };
    }
  }

  /** Atomically add `tokens` to today's total. Returns the new total. No-op when DB disabled. */
  async recordUsage(tenantId: string, tokens: number): Promise<number> {
    if (!this.db.isEnabled || tokens <= 0) return 0;
    const res = await this.db.query<{ total_tokens: string | number }>(
      `INSERT INTO tenant_token_usage (tenant_id, usage_date, total_tokens, updated_at)
       VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date, $2, NOW())
       ON CONFLICT (tenant_id, usage_date) DO UPDATE SET
         total_tokens = tenant_token_usage.total_tokens + EXCLUDED.total_tokens,
         updated_at = NOW()
       RETURNING total_tokens`,
      [tenantId, tokens],
    );
    return Number(res.rows[0]?.total_tokens ?? 0);
  }

  async getToday(tenantId: string): Promise<number> {
    if (!this.db.isEnabled) return 0;
    const res = await this.db.query<{ total: string | number }>(
      `SELECT COALESCE(total_tokens, 0) AS total
       FROM tenant_token_usage
       WHERE tenant_id = $1
         AND usage_date = (NOW() AT TIME ZONE 'UTC')::date`,
      [tenantId],
    );
    return Number(res.rows[0]?.total ?? 0);
  }
}