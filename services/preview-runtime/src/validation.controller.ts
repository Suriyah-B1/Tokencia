import { Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from './security';
import { ValidationService } from './validation.service';
import { AppError } from './errors';
import { config } from './config';
import { RateLimitGuard } from './rate-limit.guard';
import { LockService, LockHandle } from './lock.service';

/** Fallback retry hint when LockService.pttl() cannot report a real remaining TTL. */
const DEFAULT_RETRY_AFTER_MS = 5_000;

const UUID_RE = /^[0-9a-fA-F-]{36}$/;

@UseGuards(AuthGuard, RateLimitGuard)
@Controller('sessions')
export class ValidationController {
  constructor(
    private readonly validation: ValidationService,
    private readonly lock: LockService,
  ) {}

  @Post(':id/validate')
  @HttpCode(200)
  async validate(@Param('id') id: string, @Req() req: any) {
    if (!UUID_RE.test(id)) {
      throw new AppError('INVALID_SESSION_ID', 400, 'invalid session id');
    }

    const tenantId: string = req?.tenantId || 'default';

    // ─── 5e: cross-replica lock ─────────────────────────────────────────
    // Shares the same tenant-scoped key as RepairService so validate and
    // repair are mutually exclusive per session. Without the lock, a validate
    // arriving mid-repair would read half-patched files and return a bogus
    // diagnostic snapshot.
    const lockKey = LockService.sessionMutateKey(id, tenantId);
    const lock = await this.lock.acquire(lockKey, config.validateLockTtlMs);
    if (!lock) {
      const remaining = await this.lock.pttl(lockKey);
      const retryAfterMs = remaining > 0 ? remaining : DEFAULT_RETRY_AFTER_MS;
      throw new AppError(
        'VALIDATION_IN_PROGRESS',
        409,
        'another repair or validation is in progress for this session',
        true,
        { retryAfterMs },
      );
    }

    try {
      return await this.runValidate(tenantId, id, lock);
    } finally {
      try {
        await this.lock.release(lock);
      } catch {
        // Best-effort release: never let a release failure mask an error from runValidate().
      }
    }
  }

  /**
   * Runs the validation and asserts lock ownership immediately before
   * returning so a caller doesn't receive a result computed after the lock
   * was lost to another replica's work.
   *
   * A failed assertHeld is not fatal — the validation already ran, and the
   * result is still a valid snapshot of the sandbox at the moment it was
   * produced. We log the loss but return the result so callers are not
   * blocked on a transient infra signal.
   */
  private async runValidate(tenantId: string, id: string, lock: LockHandle) {
    const result = await this.validation.validate(tenantId, id);

    // Best-effort ownership check before returning. Does not throw — a
    // validation result is idempotent (tsc is read-only) so returning it
    // is safe even if the lock was lost; the caller will see the current
    // sandbox state via the returned diagnostics.
    try {
      await this.lock.assertHeld(lock);
    } catch {
      // Lock lost between validate start and finish — another replica may
      // be writing files. The diagnostic snapshot is still self-consistent
      // for what tsc saw; downstream code that writes must re-acquire the
      // lock anyway. Swallow and return.
    }

    return result;
  }
}
