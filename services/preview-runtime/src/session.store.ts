import Redis from 'ioredis';
import { OnApplicationShutdown } from '@nestjs/common';
import { config, isProd } from './config';
import type { ValidationSummary } from './validation.types';
import type { RepairSummary } from './repair.types';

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

export class SessionStore implements OnApplicationShutdown {
  private redis: Redis | null = null;
  private memory = new Map<string, SessionRecord>();
  private memSandboxes = new Map<string, string>();
  private closing = false;

  constructor() {
    if (config.redisUrl) {
      this.redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2, enableReadyCheck: true });
    } else if (isProd) {
      throw new Error('REDIS_URL is required in production');
    } else {
      console.warn('[SessionStore] REDIS_URL missing - using memory store (dev only)');
    }
  }

  /**
   * Called by Nest during app.close(), AFTER Fastify has drained in-flight requests.
   * Closes the Redis connection gracefully (QUIT) with a timeout, then forces
   * disconnect. Idempotent — safe to call multiple times.
   */
  async onApplicationShutdown(signal?: string): Promise<void> {
    console.log(`[SessionStore] closing${signal ? ` (${signal})` : ''}`);
    await this.close();
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;

    if (this.redis) {
      try {
        const quitPromise = this.redis.quit().catch((e: any) => {
          console.warn(`[SessionStore] redis.quit() failed: ${e?.message || e}`);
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
        console.warn(`[SessionStore] close error: ${e?.message || e}`);
      }
    }

    this.memory.clear();
    this.memSandboxes.clear();
  }

  async set(s: SessionRecord) {
    if (this.redis) {
      await this.redis.set(`session:${s.sessionId}`, JSON.stringify(s), 'EX', config.sessionTtlSeconds);
      await this.redis.sadd('sessions:active', s.sessionId);
    } else this.memory.set(s.sessionId, s);
  }

  async update(id: string, patch: Partial<SessionRecord>): Promise<SessionRecord | null> {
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
      const raw = await this.redis.get(`session:${id}`);
      return raw ? (JSON.parse(raw) as SessionRecord) : null;
    }
    return this.memory.get(id) ?? null;
  }

  async delete(id: string) {
    if (this.redis) {
      const res = await this.redis.multi().del(`session:${id}`).srem('sessions:active', id).exec();
      return (res?.[0]?.[1] as number) > 0;
    }
    this.memSandboxes.delete(id);
    return this.memory.delete(id);
  }

  async addTenantSession(tenantId: string, id: string) {
    if (this.redis) await this.redis.sadd(`tenant:${tenantId}:sessions`, id);
  }

  async countTenantSessions(tenantId: string) {
    if (this.redis) return this.redis.scard(`tenant:${tenantId}:sessions`);
    return [...this.memory.values()].filter((s) => s.tenantId === tenantId && s.status !== 'stopped').length;
  }

  async removeTenantSession(tenantId: string, id: string) {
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
    if (this.redis) await this.redis.set(`idem:${tenantId}:${key}`, sessionId, 'EX', 3600);
  }

  async getIdempotency(tenantId: string, key: string) {
    if (this.redis) return this.redis.get(`idem:${tenantId}:${key}`);
    return null;
  }

  async ping() {
    if (this.redis) return (await this.redis.ping()) === 'PONG';
    return true;
  }
}