import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import { config, isProd } from './config';

export interface LockHandle {
  key: string;
  owner: string;
  ttlMs: number;
  /** Wall-clock time the lock was acquired (ms since epoch). */
  acquiredAt: number;
}

export interface LockHealth {
  held: boolean;
  remainingMs: number;
  owner: string;
  key: string;
}

const RELEASE_SCRIPT = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  else
    return 0
  end
`;

const EXTEND_SCRIPT = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('PEXPIRE', KEYS[1], ARGV[2])
  else
    return 0
  end
`;

/**
 * Distributed lock service backed by Redis.
 *
 * ============================ TTL INVARIANT ============================
 * The lock TTL MUST exceed the worst-case repair duration:
 *
 *   ttlMs > (sandboxConnectRetries * backoffMs)
 *         + initialValidateMs
 *         + repairHardMaxAttempts * (budgetCheckMs + collectFilesMs
 *                                    + llmCallMs + applyMs + validateMs)
 *         + postRollbackValidateMs
 *
 * With current defaults (repairLockTtlMs = 600_000, repairHardMaxAttempts = 5)
 * this holds comfortably. If you lower repairLockTtlMs, raise
 * repairHardMaxAttempts, use a slower model, or grow repo size, you MUST
 * re-verify this invariant. The `assertHeld()` guard below catches the common
 * case (lock expired before commit) but cannot prevent a slow write that races
 * past expiry mid-update.
 *
 * ============================ KEY SCOPING ==============================
 * `sessionMutateKey(sessionId, tenantId)` is tenant-scoped so that a caller
 * with a leaked session UUID (from a log, error message, etc.) cannot
 * contend the legitimate tenant's lock: their key would be different, they
 * would acquire their own lock, then 404 downstream in the session lookup,
 * and the legitimate tenant's lock is untouched. Without tenant scoping, a
 * malicious authenticated tenant could DoS another tenant's repairs by
 * repeatedly acquiring the shared session lock and failing authorization.
 * =======================================================================
 */
@Injectable()
export class LockService implements OnApplicationShutdown {
  private readonly logger = new Logger(LockService.name);
  private readonly redis?: Redis;

  /** Local fallback store used only when no Redis URL is configured in non-production. */
  readonly memory = new Map<string, { owner: string; expiresAt: number }>();

  constructor() {
    if (config.redisUrl) {
      this.redis = new Redis(config.redisUrl, {
        maxRetriesPerRequest: 2,
        enableOfflineQueue: false,
        lazyConnect: true,
      });
      this.redis.on('error', (err) => {
        this.logger.warn(`redis error: ${err.message}`);
      });
    } else if (isProd) {
      throw new Error('REDIS_URL is required in production');
    }
  }

  /**
   * Acquires a lock. Returns a handle on success, null when contended
   * or when Redis is unreachable. Callers should treat null as 409.
   *
   * Fail-closed on Redis errors — a null return must NOT be interpreted
   * as "proceed without lock".
   */
  async acquire(key: string, ttlMs: number): Promise<LockHandle | null> {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error(`LockService.acquire: invalid ttlMs=${ttlMs}`);
    }

    const owner = randomUUID();
    const acquiredAt = Date.now();

    if (this.redis) {
      try {
        const result = await this.redis.set(key, owner, 'PX', ttlMs, 'NX');
        if (result === 'OK') {
          return { key, owner, ttlMs, acquiredAt };
        }
        return null;
      } catch (err) {
        this.logger.warn({
          event: 'lock_redis_error',
          key,
          error: (err as Error).message,
        });
        return null;
      }
    }

    return this.acquireMemory(key, owner, ttlMs, acquiredAt);
  }

  /**
   * Safe release. No-ops if the lock was lost (owner mismatch or expired).
   * Always call this in a finally block around the locked section.
   */
  async release(handle: LockHandle): Promise<void> {
    if (this.redis) {
      try {
        await this.redis.eval(RELEASE_SCRIPT, 1, handle.key, handle.owner);
      } catch (err) {
        this.logger.warn({
          event: 'lock_release_redis_error',
          key: handle.key,
          error: (err as Error).message,
        });
      }
      return;
    }

    this.releaseMemory(handle);
  }

  /**
   * Returns lock health. `held` is true only if we are still the owner.
   * Use `assertHeld()` immediately before any commit write.
   *
   * Uses MULTI (GET + PTTL) so there's no race between reading the owner
   * and reading the TTL — the two are consistent.
   */
  async check(handle: LockHandle): Promise<LockHealth> {
    if (this.redis) {
      try {
        const [value, pttl] = await this.redis
          .multi()
          .get(handle.key)
          .pttl(handle.key)
          .exec()
          .then((res) => {
            if (!res) throw new Error('redis multi returned null');
            const [getErr, getVal] = res[0];
            const [pttlErr, pttlVal] = res[1];
            if (getErr) throw getErr;
            if (pttlErr) throw pttlErr;
            return [getVal as string | null, pttlVal as number];
          });

        const held = value === handle.owner;
        const remainingMs = held ? Math.max(Number(pttl), 0) : 0;
        return { held, remainingMs, owner: handle.owner, key: handle.key };
      } catch (err) {
        this.logger.warn({
          event: 'lock_check_redis_error',
          key: handle.key,
          error: (err as Error).message,
        });
        // Fail-closed: unknown state is treated as not held.
        return {
          held: false,
          remainingMs: 0,
          owner: handle.owner,
          key: handle.key,
        };
      }
    }

    const existing = this.memory.get(handle.key);
    const now = Date.now();
    const held =
      !!existing &&
      existing.owner === handle.owner &&
      existing.expiresAt > now;
    const remainingMs = held ? Math.max(existing.expiresAt - now, 0) : 0;
    return { held, remainingMs, owner: handle.owner, key: handle.key };
  }

  /**
   * Throws if the lock is no longer held by this handle.
   *
   * Call this immediately before any mutating commit (e.g. store.update).
   * It catches the common case: lock expired while work was running.
   * It does NOT prevent a race where expiry happens during the commit itself —
   * that requires fencing tokens coordinated with the store.
   */
  async assertHeld(handle: LockHandle): Promise<void> {
    const health = await this.check(handle);
    if (!health.held) {
      const ageMs = Date.now() - handle.acquiredAt;
      this.logger.error({
        event: 'lock_lost_before_commit',
        key: handle.key,
        owner: handle.owner,
        ttlMs: handle.ttlMs,
        ageMs,
      });
      throw new Error(
        `Lock lost for key=${handle.key} owner=${handle.owner} (age=${ageMs}ms)`,
      );
    }
  }

  /**
   * Extends the lock TTL if still held. Returns true on success.
   * Optional: use in a heartbeat if you want to exceed the static TTL
   * invariant. Kept here so callers don't need a second Redis client.
   */
  async extend(handle: LockHandle, ttlMs: number): Promise<boolean> {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error(`LockService.extend: invalid ttlMs=${ttlMs}`);
    }

    if (this.redis) {
      try {
        const result = await this.redis.eval(
          EXTEND_SCRIPT,
          1,
          handle.key,
          handle.owner,
          String(ttlMs),
        );
        if (result === 1) {
          handle.ttlMs = ttlMs;
          return true;
        }
        return false;
      } catch (err) {
        this.logger.warn({
          event: 'lock_extend_redis_error',
          key: handle.key,
          error: (err as Error).message,
        });
        return false;
      }
    }

    const existing = this.memory.get(handle.key);
    const now = Date.now();
    if (
      !existing ||
      existing.owner !== handle.owner ||
      existing.expiresAt <= now
    ) {
      return false;
    }
    existing.expiresAt = now + ttlMs;
    handle.ttlMs = ttlMs;
    return true;
  }

  /**
   * Remaining TTL in ms for a lock key, without needing a handle.
   *
   * Redis PTTL semantics:
   *   >= 0 -> key exists, this many ms until expiry
   *   -1   -> key exists with no TTL (should not happen with PX usage)
   *   -2   -> key does not exist
   *
   * On Redis error returns -1 so callers fall back to a default retry hint
   * rather than presenting a bogus value.
   */
  async pttl(key: string): Promise<number> {
    if (this.redis) {
      try {
        return await this.redis.pttl(key);
      } catch (err) {
        this.logger.warn({
          event: 'lock_pttl_redis_error',
          key,
          error: (err as Error).message,
        });
        return -1;
      }
    }

    const existing = this.memory.get(key);
    if (!existing) return -2;
    const remaining = existing.expiresAt - Date.now();
    if (remaining <= 0) {
      this.memory.delete(key);
      return -2;
    }
    return remaining;
  }

  private acquireMemory(
    key: string,
    owner: string,
    ttlMs: number,
    acquiredAt: number,
  ): LockHandle | null {
    const now = Date.now();
    const existing = this.memory.get(key);
    if (existing && existing.expiresAt > now) {
      return null;
    }
    this.memory.set(key, { owner, expiresAt: now + ttlMs });
    return { key, owner, ttlMs, acquiredAt };
  }

  private releaseMemory(handle: LockHandle): void {
    const existing = this.memory.get(handle.key);
    if (existing && existing.owner === handle.owner) {
      this.memory.delete(handle.key);
    }
  }

  /**
   * Tenant-scoped mutex key.
   */
  static sessionMutateKey(sessionId: string, tenantId: string): string {
    return `session:${tenantId}:${sessionId}:mutate`;
  }

  async onApplicationShutdown(): Promise<void> {
    this.memory.clear();
    if (this.redis) {
      await this.redis.quit().catch(() => {
        this.redis?.disconnect();
      });
    }
  }
}
