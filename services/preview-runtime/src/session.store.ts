import Redis from 'ioredis';
import { Injectable, Logger, OnApplicationShutdown, Optional } from '@nestjs/common';
import { config, isProd } from './config';
import type { ValidationSummary } from './validation.types';
import type { RepairSummary } from './repair.types';
import { SessionRepository } from './session.repository';

export type SessionStatus = 'starting' | 'ready' | 'failed' | 'stopped';

export interface SessionRecord {
  sessionId: string;
  tenantId: string;
  previewUrl: string;
  status: SessionStatus;
  createdAt: number;
  sandboxId?: string;
  expUrl?: string;
  error?: string;
  idempotencyKey?: string;
  lastValidation?: ValidationSummary;
  lastRepair?: RepairSummary;
}

const REDIS_QUIT_TIMEOUT_MS = 3_000;
const IDEMPOTENCY_TTL_SECONDS = 3600;

@Injectable()
export class SessionStore implements OnApplicationShutdown {
  private readonly logger = new Logger(SessionStore.name);
  private redis: Redis | null = null;
  private memory = new Map<string, SessionRecord>();
  private memSandboxes = new Map<string, string>();
  private closing = false;

  constructor(@Optional() private readonly repo?: SessionRepository) {
    if (config.redisUrl) {
      this.redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2, enableReadyCheck: true });
      this.redis.on('error', (err) => this.logger.warn(`redis error: ${err?.message || err}`));
    } else if (isProd) {
      throw new Error('REDIS_URL is required in production');
    } else {
      this.logger.warn('REDIS_URL missing - using memory store (dev only)');
    }
  }

  private get repoEnabled(): boolean {
    return Boolean(this.repo?.isEnabled);
  }

  /**
   * Called by Nest during app.close(), AFTER Fastify has drained in-flight requests.
   */
  async onApplicationShutdown(signal?: string): Promise<void> {
    this.logger.log(`closing${signal ? ` (${signal})` : ''}`);
    await this.close();
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;

    if (this.redis) {
      try {
        const quitPromise = this.redis.quit().catch((e: any) => {
          this.logger.warn(`redis.quit() failed: ${e?.message || e}`);
        });
        let timer: NodeJS.Timeout | undefined;
        const timeoutPromise = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, REDIS_QUIT_TIMEOUT_MS);
        });
        try {
          await Promise.race([quitPromise, timeoutPromise]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        try {
          this.redis.disconnect();
        } catch {
          // already closed — ignore
        }
      } catch (e: any) {
        this.logger.warn(`close error: ${e?.message || e}`);
      }
    }

    this.memory.clear();
    this.memSandboxes.clear();
  }

  async set(s: SessionRecord) {
    if (this.repoEnabled) {
      // Postgres is the source of truth.
      await this.repo!.upsert(s);
      if (this.redis) {
        try {
          await this.redis.set(`session:${s.sessionId}`, JSON.stringify(s), 'EX', config.sessionTtlSeconds);
          await this.redis.sadd('sessions:active', s.sessionId);
        } catch (e: any) {
          this.logger.warn(`redis cache write failed on set: ${e?.message || e}`);
        }
      }
      return;
    }
    if (this.redis) {
      await this.redis.set(`session:${s.sessionId}`, JSON.stringify(s), 'EX', config.sessionTtlSeconds);
      await this.redis.sadd('sessions:active', s.sessionId);
    } else this.memory.set(s.sessionId, s);
  }

  async update(id: string, patch: Partial<SessionRecord>): Promise<SessionRecord | null> {
    if (this.repoEnabled) {
      const updated = await this.repo!.update(id, patch);
      if (updated && this.redis) {
        try {
          await this.redis.set(`session:${id}`, JSON.stringify(updated), 'EX', config.sessionTtlSeconds);
        } catch (e: any) {
          this.logger.warn(`redis cache write failed on update: ${e?.message || e}`);
          // Invalidate stale cache if possible — next get() re-hydrates from Postgres.
          try {
            await this.redis.del(`session:${id}`);
          } catch {
            // ignore
          }
        }
      }
      return updated;
    }

    if (this.redis) {
      const key = `session:${id}`;
      for (let attempt = 0; attempt < 2; attempt++) {
        await this.redis.watch(key);
        try {
          const raw = await this.redis.get(key);
          if (!raw) {
            await this.redis.unwatch().catch(() => {});
            return null;
          }
          const current = JSON.parse(raw) as SessionRecord;
          const next: SessionRecord = {
            ...current,
            ...patch,
            sessionId: current.sessionId,
            tenantId: current.tenantId,
          };
          const tx = this.redis.multi();
          tx.set(key, JSON.stringify(next), 'EX', config.sessionTtlSeconds);
          const res = await tx.exec();
          if (res) return next;
        } catch (e) {
          await this.redis.unwatch().catch(() => {});
          throw e;
        }
      }
      return null;
    }

    const current = this.memory.get(id);
    if (!current) return null;
    const next: SessionRecord = {
      ...current,
      ...patch,
      sessionId: current.sessionId,
      tenantId: current.tenantId,
    };
    this.memory.set(id, next);
    return next;
  }

  async get(id: string) {
    if (this.redis) {
      try {
        const raw = await this.redis.get(`session:${id}`);
        if (raw) return JSON.parse(raw) as SessionRecord;
      } catch (e: any) {
        if (!this.repoEnabled) throw e;
        this.logger.warn(`redis read failed on get; falling back to Postgres: ${e?.message || e}`);
      }
    }
    if (this.repoEnabled) {
      const rec = await this.repo!.findById(id);
      if (rec && this.redis) {
        try {
          await this.redis.set(`session:${id}`, JSON.stringify(rec), 'EX', config.sessionTtlSeconds);
        } catch {
          // cache write best-effort
        }
      }
      return rec;
    }
    return this.memory.get(id) ?? null;
  }

  async delete(id: string) {
    let existed = false;

    if (this.repoEnabled) {
      try {
        if (await this.repo!.deleteById(id)) existed = true;
      } catch (e: any) {
        this.logger.warn(`postgres delete failed: ${e?.message || e}`);
      }
    }

    if (this.redis) {
      try {
        const res = await this.redis.multi().del(`session:${id}`).srem('sessions:active', id).exec();
        if (((res?.[0]?.[1] as number) ?? 0) > 0) existed = true;
      } catch (e: any) {
        if (!this.repoEnabled) throw e;
        this.logger.warn(`redis delete failed: ${e?.message || e}`);
      }
    }

    this.memSandboxes.delete(id);
    if (this.memory.delete(id)) existed = true;
    return existed;
  }

  async addTenantSession(tenantId: string, id: string) {
    if (this.repoEnabled) return; // tenant counting uses Postgres when enabled
    if (this.redis) await this.redis.sadd(`tenant:${tenantId}:sessions`, id);
  }

  async countTenantSessions(tenantId: string) {
    if (this.repoEnabled) return this.repo!.countActiveByTenant(tenantId);
    if (this.redis) return this.redis.scard(`tenant:${tenantId}:sessions`);
    return [...this.memory.values()].filter((s) => s.tenantId === tenantId && s.status !== 'stopped').length;
  }

  async removeTenantSession(tenantId: string, id: string) {
    if (this.repoEnabled) return;
    if (this.redis) await this.redis.srem(`tenant:${tenantId}:sessions`, id);
  }

  async activeSessionIds(): Promise<string[]> {
    if (this.redis) return this.redis.smembers('sessions:active');
    return [...this.memory.keys()];
  }

  async trackSandbox(sessionId: string, sandboxId: string) {
    if (this.redis) {
      await this.redis.hset('sandboxes:active', sessionId, sandboxId);
      await this.redis.expire('sandboxes:active', config.sessionTtlSeconds + 3600);
    } else {
      this.memSandboxes.set(sessionId, sandboxId);
    }
  }

  async untrackSandbox(sessionId: string) {
    if (this.redis) await this.redis.hdel('sandboxes:active', sessionId);
    else this.memSandboxes.delete(sessionId);
  }

  async listTrackedSandboxes(): Promise<Record<string, string>> {
    if (this.redis) return this.redis.hgetall('sandboxes:active');
    return Object.fromEntries(this.memSandboxes.entries());
  }

  async saveIdempotency(tenantId: string, key: string, sessionId: string) {
    if (this.redis) await this.redis.set(`idem:${tenantId}:${key}`, sessionId, 'EX', IDEMPOTENCY_TTL_SECONDS);
  }

  async getIdempotency(tenantId: string, key: string) {
    if (this.redis) {
      try {
        const cached = await this.redis.get(`idem:${tenantId}:${key}`);
        if (cached) return cached;
      } catch (e: any) {
        if (!this.repoEnabled) throw e;
        this.logger.warn(`redis read failed on getIdempotency: ${e?.message || e}`);
      }
    }
    if (this.repoEnabled) {
      const sessionId = await this.repo!.findByIdempotency(tenantId, key);
      if (sessionId && this.redis) {
        try {
          await this.redis.set(`idem:${tenantId}:${key}`, sessionId, 'EX', IDEMPOTENCY_TTL_SECONDS);
        } catch {
          // ignore
        }
      }
      return sessionId;
    }
    return null;
  }

  async purgeExpired(): Promise<number> {
    if (!this.repoEnabled) return 0;
    return this.repo!.deleteExpired();
  }

  async ping() {
    if (this.redis) return (await this.redis.ping()) === 'PONG';
    return true;
  }
}